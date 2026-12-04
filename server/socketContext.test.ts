/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveSocketClientAddress, safeOn, type OnlineServerSocket } from './socketContext';
import { makeFakeIo, makeFakeSocket } from './socketTestHarness';
import type { DisconnectReason } from 'socket.io';
import type { PushStateAck, StatsSubmitAck } from '../src/types';

afterEach(() => vi.restoreAllMocks());

describe('safe socket event containment', () => {
  it('passes event arguments through and contains a synchronous throw', () => {
    const fake = makeFakeSocket('safe');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('sync failure');
    const handler = vi.fn(() => { throw failure; });
    safeOn(fake.socket, 'sendReaction', handler);
    const payload = { emoji: '🎲' };
    expect(() => fake.handlers.sendReaction(payload)).not.toThrow();
    expect(handler).toHaveBeenCalledWith(payload);
    expect(log).toHaveBeenCalledWith('[socket:sendReaction] handler threw:', failure);
  });

  it('returns a settled signal covering every await and catches rejection', async () => {
    const fake = makeFakeSocket('safe');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('async failure');
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    safeOn(fake.socket, 'leaveRoom', async () => {
      await pending;
      await Promise.resolve();
      throw failure;
    });
    const result = fake.handlers.leaveRoom();
    expect(result).toBeInstanceOf(Promise);
    expect(log).not.toHaveBeenCalled();
    release();
    await expect(result).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith('[socket:leaveRoom] handler rejected:', failure);
  });

  it('accepts successful synchronous and asynchronous handlers', async () => {
    const fake = makeFakeSocket('safe');
    safeOn(fake.socket, 'leaveRoom', () => undefined);
    safeOn(fake.socket, 'disconnect', async () => undefined);
    expect(fake.handlers.leaveRoom()).toBeUndefined();
    await expect(fake.handlers.disconnect('transport close')).resolves.toBeUndefined();
  });

  it('registers through the socket receiver so real Socket.IO sockets keep their binding', () => {
    const handlers: Record<string, (...args: unknown[]) => unknown> = {};
    const socket = {
      id: 'receiver-sensitive',
      on(this: { id: string }, event: string, listener: (...args: unknown[]) => unknown) {
        expect(this.id).toBe('receiver-sensitive');
        handlers[event] = listener;
        return this;
      },
    } as unknown as OnlineServerSocket;

    const handler = vi.fn();
    safeOn(socket, 'leaveRoom', handler);

    expect(handlers.leaveRoom()).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });
});

const compileSafeOnProtocol = (): void => {
  const fake = makeFakeSocket('safe-types');

  safeOn(fake.socket, 'disconnect', () => undefined);
  safeOn(fake.socket, 'disconnect', (_reason: DisconnectReason) => undefined);
  safeOn(fake.socket, 'pushState', (
    _data: { roomId?: string; newState?: unknown; base?: unknown; mutationId?: unknown; action?: unknown } | null | undefined,
    _ack?: (result: PushStateAck) => void,
  ) => undefined);
  safeOn(fake.socket, 'endGameStats', (
    _data: { deviceId?: string; stats?: unknown; finishedGameToken?: string } | null | undefined,
    _ack?: (result: StatsSubmitAck) => void,
  ) => undefined);

  // @ts-expect-error server ingress event names are finite.
  safeOn(fake.socket, 'pushSatte', () => undefined);
  // @ts-expect-error pushState handlers receive the raw ingress object plus optional ack.
  safeOn(fake.socket, 'pushState', (_payload: number) => undefined);
  // @ts-expect-error snapshot envelopes are untrusted until the runtime guard narrows them.
  safeOn(fake.socket, 'pushState', (_payload: { newState?: Record<string, unknown> } | null | undefined) => undefined);
  // @ts-expect-error disconnect handlers receive the Socket.IO disconnect reason.
  safeOn(fake.socket, 'disconnect', (_reason: number) => undefined);
  // @ts-expect-error kickPlayer receives untrusted input until its runtime guard narrows it.
  safeOn(fake.socket, 'kickPlayer', (_targetSocketId: string) => undefined);
};

void compileSafeOnProtocol;

const compileServerOutboundProtocol = (): void => {
  const { io } = makeFakeIo();
  const { socket } = makeFakeSocket('safe-outbound');

  io.to('room:ROOM').emit('gameState', { stateVersion: 1, gameplayToken: 'token' });
  io.to('room:ROOM').emit('hostId', 'host-socket');
  io.to('room:ROOM').emit('hostId', null);
  io.to('room:ROOM').emit('playerDisconnected', null);
  socket.emit('gameState', { stateRequestId: 'request-id' });
  socket.emit('hostId', 'host-socket');

  // @ts-expect-error server-to-client event names are finite.
  io.to('room:ROOM').emit('hostID', 'host-socket');
  // @ts-expect-error hostId broadcasts a nullable socket id, not a number.
  io.to('room:ROOM').emit('hostId', 1);
  // @ts-expect-error playerDisconnected broadcasts the nullable player name string.
  socket.emit('playerDisconnected', { name: 'Alice' });
};

void compileServerOutboundProtocol;

describe('trusted rightmost forwarded peer', () => {
  const proxy = '192.0.2.99';
  const ipv4 = '192.0.2.15';
  const ipv6 = '2001:db8::15';
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [ipv4 + ':443', ipv4],
    ['[' + ipv6 + ']:49152', ipv6],
    ['[::ffff:' + ipv4 + ']:80', ipv4],
    [ipv6, ipv6],
    [ipv4 + ':65536', proxy],
    [ipv4 + ':bogus', proxy],
    ['example.invalid:443', proxy],
    ['[2001:db8::15%bad]:443', proxy],
  ])('canonicalizes the last trusted hop %s or falls back to the proxy', (last, expected) => {
    vi.stubEnv('TRUST_PROXY', '1');
    expect(resolveSocketClientAddress({ 'x-forwarded-for': '203.0.113.2, ' + last }, proxy)).toBe(expected);
  });

  it('ignores even a valid forwarded endpoint when proxy trust is off', () => {
    vi.stubEnv('TRUST_PROXY', '0');
    expect(resolveSocketClientAddress({ 'x-forwarded-for': ipv4 + ':443' }, proxy)).toBe(proxy);
  });
});
