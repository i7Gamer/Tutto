import type { IncomingMessage } from 'http';
import {
  createSocketAddressAttemptBudget, socketAttemptDefaults, type SocketAttemptBudgetOptions,
} from './socketAttemptBudget';
import { resolveSocketClientAddress } from './socketContext';

export type SocketCorsOrigin = string | false;
export const PENDING_ADMISSION_TIMEOUT_MS = 5_000;
// One complete 100-seat room behind the same NAT plus reconnect overlap.
// The separate global ceiling still applies when it is lower.
export const DEFAULT_MAX_CONCURRENT_TRANSPORTS_PER_ADDRESS = 128;

const perAddressCapacity = (): number => {
  const value = Number(process.env.MAX_CONCURRENT_TRANSPORTS_PER_ADDRESS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_CONCURRENT_TRANSPORTS_PER_ADDRESS;
};

export const normalizeConfiguredOrigin = (raw: string): string => {
  if (raw !== raw.trim()) throw new Error('Socket origin must not contain surrounding whitespace');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Socket origin must be a complete http(s) origin');
  }
  const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  const isOriginOnly = parsed.username === '' && parsed.password === ''
    && parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
  if (!isHttp || !isOriginOnly) throw new Error('Socket origin must be a complete http(s) origin');
  return parsed.origin;
};

const directRequestOrigin = (req: IncomingMessage): string | null => {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.length === 0) return null;
  const encrypted = Boolean((req.socket as typeof req.socket & { encrypted?: boolean }).encrypted);
  try {
    return normalizeConfiguredOrigin(`${encrypted ? 'https' : 'http'}://${host}`);
  } catch {
    return null;
  }
};

export const isInitialSocketOriginAllowed = (
  req: IncomingMessage,
  allowedOrigin: SocketCorsOrigin,
): boolean => {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) return true;
  if (typeof rawOrigin !== 'string' || rawOrigin === 'null') return false;

  let requestOrigin: string;
  try {
    requestOrigin = normalizeConfiguredOrigin(rawOrigin);
  } catch {
    return false;
  }
  // Startup supplies either a canonical origin or false; never treat a string
  // as a pattern. Origin-less native clients are handled above.
  return requestOrigin === (allowedOrigin === false ? directRequestOrigin(req) : allowedOrigin);
};

type AllowRequestCallback = (error: string | null, success: boolean) => void;

interface EngineTransport {
  request: IncomingMessage;
  readyState: string;
  once(event: 'close', listener: () => void): unknown;
  close(discard?: boolean): unknown;
}

interface EngineEvents {
  on(event: 'connection', listener: (socket: EngineTransport) => void): unknown;
  on(event: 'connection_error', listener: (error: { req?: IncomingMessage }) => void): unknown;
}

interface SocketAdmissionOptions {
  allowedOrigin: SocketCorsOrigin;
  maxConcurrentTransports: number;
  maxConcurrentTransportsPerAddress?: number;
  connectionAttemptLimit?: SocketAttemptBudgetOptions;
  activeClients: () => number;
}

interface PendingAdmission {
  address: string;
  cleanup: () => void;
}

export interface SocketAdmission {
  allowRequest(req: IncomingMessage, callback: AllowRequestCallback): void;
  bindEngine(engine: EngineEvents): void;
  release(req: IncomingMessage): void;
  pendingCount(): number;
}

export const createSocketAdmission = (options: SocketAdmissionOptions): SocketAdmission => {
  const pendingRequests = new WeakMap<IncomingMessage, PendingAdmission>();
  const heldByAddress = new Map<string, number>();
  const maxHeldByAddress = options.maxConcurrentTransportsPerAddress ?? perAddressCapacity();
  const attempts = createSocketAddressAttemptBudget(options.connectionAttemptLimit ?? socketAttemptDefaults());
  let pendingAdmissions = 0;

  const releaseAddress = (address: string): void => {
    const held = heldByAddress.get(address) ?? 0;
    if (held <= 1) heldByAddress.delete(address);
    else heldByAddress.set(address, held - 1);
  };
  const takePending = (req: IncomingMessage): PendingAdmission | undefined => {
    const admission = pendingRequests.get(req);
    if (!admission) return;
    pendingRequests.delete(req);
    admission.cleanup();
    pendingAdmissions -= 1;
    return admission;
  };
  const release = (req: IncomingMessage): void => {
    const admission = takePending(req);
    if (admission) releaseAddress(admission.address);
  };

  return {
    allowRequest(req, callback) {
      if (req.socket.destroyed) {
        callback('Connection is closed', false);
        return;
      }
      if (pendingRequests.has(req)) {
        callback(null, true);
        return;
      }
      if (!isInitialSocketOriginAllowed(req, options.allowedOrigin)) {
        callback('Socket origin is not allowed', false);
        return;
      }
      if (options.activeClients() + pendingAdmissions >= options.maxConcurrentTransports) {
        callback('Server is at transport capacity', false);
        return;
      }
      const address = resolveSocketClientAddress(req.headers, req.socket.remoteAddress);
      const held = heldByAddress.get(address) ?? 0;
      if (held >= maxHeldByAddress) {
        callback('Too many open connections from this address', false);
        return;
      }
      if (!attempts(address)) {
        callback('Too many connections', false);
        return;
      }

      const closed = () => release(req);
      const abort = () => {
        // Destroy first: freeing a still-live handshake could allow it to
        // complete later above the active-plus-pending capacity limit.
        req.socket.destroy();
        release(req);
      };
      const deadline = setTimeout(abort, PENDING_ADMISSION_TIMEOUT_MS);
      deadline.unref();
      pendingRequests.set(req, {
        address,
        cleanup: () => {
          clearTimeout(deadline);
          req.socket.off('close', closed);
          req.socket.off('error', abort);
          req.off('aborted', abort);
        },
      });
      req.socket.once('close', closed);
      req.socket.once('error', abort);
      req.once('aborted', abort);
      heldByAddress.set(address, held + 1);
      pendingAdmissions += 1;
      callback(null, true);
    },
    bindEngine(engine) {
      engine.on('connection', socket => {
        const admission = takePending(socket.request);
        if (!admission) {
          // A late transport may not outlive its admission lease. No other
          // initial transport is enabled without this handshake gate.
          socket.close(true);
          return;
        }
        // The same address slot survives the pending-to-active handoff.
        if (socket.readyState === 'closed') releaseAddress(admission.address);
        else socket.once('close', () => releaseAddress(admission.address));
      });
      engine.on('connection_error', error => {
        if (error.req) release(error.req);
      });
    },
    release,
    pendingCount: () => pendingAdmissions,
  };
};
