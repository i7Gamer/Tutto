import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { Server, Socket, type DisconnectReason } from 'socket.io';
import { isProxyTrusted } from './startupGuards';
import type { ServerIngressEvents, ServerToClientEvents } from '../src/utils/onlineProtocol';

export type OnlineServer = Server<ServerIngressEvents, ServerToClientEvents>;
export type OnlineServerSocket = Socket<ServerIngressEvents, ServerToClientEvents>;

type SafeSocketEvents = ServerIngressEvents & {
  disconnect: (reason: DisconnectReason, description?: unknown) => void;
};

type SafeSocketEvent = keyof SafeSocketEvents;
type SafeSocketEventArgs<E extends SafeSocketEvent> = Parameters<SafeSocketEvents[E]>;

/**
 * What a connection remembers about itself between events.
 *
 * Mutable, and shared by every handler registered for that connection: joining
 * writes it, leaving and disconnecting clear it, and the handlers that act on
 * "the room this socket is actually seated in" (sendReaction, kickPlayer,
 * endGameStats) read it rather than trusting a client-supplied roomId. It used
 * to be two `let`s in the connection closure, which is why every handler had to
 * live in that closure too.
 */
export interface ConnectionSession {
  roomId: string | null;
  username: string | null;
}

/** Everything a group of handlers needs to register itself for one connection. */
export interface SocketContext {
  io: OnlineServer;
  socket: OnlineServerSocket;
  session: ConnectionSession;
}

/**
 * Registers a listener that cannot take the process down.
 *
 * Every listener is registered through this instead of socket.on. A handler
 * that throws — or, for the async ones, returns a rejecting promise — must
 * never escape into the runtime: socket.io dispatches listeners from a bare
 * process.nextTick, so a synchronous throw is an uncaught exception with no
 * caller to catch it, and index.ts deliberately turns an unhandled rejection
 * into process.exit(1). Either route ends the process — every room, every
 * player — over one malformed event from one client (see the reorderPlayers
 * entry check for a case that really did). Containment is per-event: log it,
 * drop that event, keep serving. The two timer callbacks (advanceTurnOnTimeout,
 * the reconnect timeout in the room handlers) carry their own try/catch for the
 * same reason — they run off setTimeout, not socket.io.
 */
export const safeOn = <E extends SafeSocketEvent>(
  socket: OnlineServerSocket,
  event: E,
  handler: (...args: SafeSocketEventArgs<E>) => unknown,
): void => {
  const on = socket.on as (this: OnlineServerSocket, ev: E, listener: (...args: unknown[]) => unknown) => OnlineServerSocket;
  on.call(socket, event, (...args: unknown[]) => {
    try {
      const result = handler(...(args as SafeSocketEventArgs<E>));
      if (result instanceof Promise) {
        return result.catch((err: unknown) => console.error(`[socket:${event}] handler rejected:`, err));
      }
    } catch (err) {
      console.error(`[socket:${event}] handler threw:`, err);
    }
  });
};

const IPV4_FAMILY = 4;
const IPV6_FAMILY = 6;
const IPV4_OCTET_BITS = 8;
const IPV4_OCTET_MASK = 0xff;
const MAX_TCP_PORT = 65_535;

// One representation per peer in both the handshake and the event budgets.
// IPv4-mapped IPv6 sockets and their IPv4 spelling must share a bucket.
const normalizedIp = (value: string | undefined): string | null => {
  if (!value) return null;
  const ip = value.split('%', 1)[0];
  if (isIP(value) === IPV4_FAMILY) return value;
  if (isIP(ip) !== IPV6_FAMILY) return null;
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = canonical.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/);
  if (!mapped) return canonical;
  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> IPV4_OCTET_BITS, high & IPV4_OCTET_MASK, low >> IPV4_OCTET_BITS, low & IPV4_OCTET_MASK].join('.');
};

// Some proxies append the source TCP port. The port is not the identity.
// Bare IPv6 is always an address; IPv6 with a port must be bracketed.
const forwardedIp = (value: string): string | null => {
  if (value.includes('%')) return null;
  const bare = normalizedIp(value);
  if (bare) return bare;
  const endpoint = /^(?:\[(?<ipv6>[^\]]+)\]|(?<ipv4>[^:]+)):(?<port>\d+)$/.exec(value)?.groups;
  if (!endpoint || Number(endpoint.port) > MAX_TCP_PORT) return null;
  const host = endpoint.ipv6 ?? endpoint.ipv4;
  const family = endpoint.ipv6 ? IPV6_FAMILY : IPV4_FAMILY;
  return isIP(host) === family ? normalizedIp(host) : null;
};

// Identity at either layer mirrors Express's trust proxy: 1. Only the
// deployment's explicitly trusted last hop can supply the rightmost address.
// Do not allocate a bucket for an unusable forwarded address.
export const resolveSocketClientAddress = (
  headers: IncomingHttpHeaders,
  peer: string | undefined,
): string => {
  if (isProxyTrusted()) {
    const xff = headers['x-forwarded-for'];
    const flat = Array.isArray(xff) ? xff.at(-1) : xff;
    const forwarded = flat && forwardedIp(flat.slice(flat.lastIndexOf(',') + 1).trim());
    if (forwarded) return forwarded;
  }
  return normalizedIp(peer) ?? 'unknown';
};

export const getClientAddress = (socket: OnlineServerSocket): string =>
  resolveSocketClientAddress(socket.handshake.headers, socket.handshake.address);
