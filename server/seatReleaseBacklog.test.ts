/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connectClient, type Socket } from 'socket.io-client';
import { afterEach, expect, it, vi } from 'vitest';
import { registerSocketHandlers } from './socketHandlers';
import { deleteRoom, rooms } from './rooms';
import { acceptSeat, sendSeatJoin, giveUpSeat, flushSeatReleases, resumeSeatReleases, resetSeatReleaseForTests } from '../src/store/seatRelease';
import { ONLINE_PROTOCOL_VERSION, type ServerIngressEvents, type ServerToClientEvents } from '../src/utils/onlineProtocol';
import type { OnlineClientSocket } from '../src/store/socketRef';

vi.mock('./database', () => ({
  updateDeviceStats: vi.fn(), updateGlobalStats: vi.fn(), getDeviceStats: vi.fn().mockResolvedValue(null),
}));

const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    key: (idx: number) => [...data.keys()][idx] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
};
const connected = (s: Socket) => new Promise<void>(resolve => s.once('connect', () => resolve()));
const until = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('ordinary test observation did not settle');
};
afterEach(() => { resetSeatReleaseForTests(); vi.unstubAllGlobals(); });

it.each(['background only', 'owner retries'] as const)('clears the connected seat on Leave with a full history batch (%s)', async source => {
  const http = createServer();
  const server = new Server<ServerIngressEvents, ServerToClientEvents>(http);
  registerSocketHandlers(server);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const localStorage = memoryStorage();
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: { origin: url }, localStorage, sessionStorage: memoryStorage() });
  const options = { auth: { protocolVersion: ONLINE_PROTOCOL_VERSION }, forceNew: true, reconnection: false, transports: ['websocket'] };
  const host = connectClient(url, options);
  const owner = connectClient(url, options);
  const roomId = 'HEALTHY-LEAVE';
  const deviceId = 'healthy-leave-owner';
  try {
    await Promise.all([connected(host), connected(owner)]);
    expect((await host.emitWithAck('joinRoom', {
      roomId, deviceId: 'healthy-leave-peer', name: 'Peer', initialConfig: { reconnectTimeout: 0 },
    })).success).toBe(true);
    const currentSocket = owner as OnlineClientSocket;
    await new Promise<void>((resolve, reject) => {
      sendSeatJoin(currentSocket, { roomId, deviceId, name: 'Owner' }, (result, attempt) => {
        if (!result.success) { reject(new Error('healthy join refused')); return; }
        acceptSeat(currentSocket, roomId, deviceId, result, attempt);
        resolve();
      });
    });
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer', 'Owner']);
    const history = Array.from({ length: 8 }, (_, i) => ({ roomId: 'PRIOR-' + i, deviceId, seatToken: randomUUID() }));
    for (const prior of history) {
      // Model previous acknowledged rooms already shut down or timed out
      // while this device's copy of their leave receipts was offline.
      const key = 'tutto_seat_release:' + JSON.stringify(deviceId) + ':' + JSON.stringify([prior.roomId, prior.seatToken]);
      localStorage.setItem(key, JSON.stringify(prior));
    }
    if (source === 'owner retries') {
      // Two joins can flush the same outstanding batch on the playing
      // socket before either batch is acknowledged. Historical work stays
      // bounded, but that must not strand the player's current live seat.
      flushSeatReleases(currentSocket, deviceId);
      flushSeatReleases(currentSocket, deviceId);
      expect(await owner.emitWithAck('releaseSeat', history[0])).toBe(false);
    }
    const packets: Array<{ owner: boolean; roomId: string }> = [];
    const observe = (s: (typeof server.sockets.sockets extends Map<string, infer V> ? V : never)) => {
      s.onAny((event, r) => { if (event === 'releaseSeat') packets.push({ owner: s.id === owner.id, roomId: r.roomId }); });
    };
    observe(server.sockets.sockets.get(owner.id!)!);
    server.on('connection', observe);

    // Startup has already seen this device's queue. Reconcile remains
    // asynchronous: the player can still use Leave before the pending
    // background rpcs complete.
    resumeSeatReleases(deviceId);
    giveUpSeat(currentSocket, roomId, deviceId, true);
    await until(() => packets.some(p => p.owner && p.roomId === roomId));
    // Stale records actually settle; the user's new leave still needs to
    // go through its healthy owner connection, not another client.
    await until(() => localStorage.length <= 1);
    expect(packets.filter(p => p.owner).map(p => p.roomId)).toEqual([roomId]);
    expect(owner.connected).toBe(true);
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);
  } finally {
    resetSeatReleaseForTests();
    owner.disconnect();
    host.disconnect();
    if (rooms[roomId]) deleteRoom(roomId);
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 8000);
