/** @vitest-environment node */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connectClient, type Socket } from 'socket.io-client';
import { afterEach, expect, it, vi } from 'vitest';
import { registerSocketHandlers } from './socketHandlers';
import { deleteRoom, rooms } from './rooms';
import { sendSeatJoin, giveUpSeat, resetSeatReleaseForTests } from '../src/store/seatRelease';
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

it('does not replay a join the player left during the heartbeat disconnect', async () => {
  const http = createServer();
  const server = new Server<ServerIngressEvents, ServerToClientEvents>(http);
  registerSocketHandlers(server);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const localStorage = memoryStorage();
  const sessionStorage = memoryStorage();
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), location: { origin: url }, localStorage, sessionStorage });

  const options = { auth: { protocolVersion: ONLINE_PROTOCOL_VERSION }, forceNew: true, reconnection: false, transports: ['websocket'] };
  const host = connectClient(url, options);
  const owner = connectClient(url, options);
  const roomId = 'HEARTBEAT-REVIEW';
  const deviceId = 'heartbeat-review-device';
  try {
    await Promise.all([connected(host), connected(owner)]);
    const hostAck = await host.emitWithAck('joinRoom', { roomId, deviceId: 'heartbeat-peer', name: 'Peer', initialConfig: { reconnectTimeout: 0 } });
    expect(hostAck.success).toBe(true);

    const originalId = owner.id!;
    const elapsed = (owner.io.engine as unknown as { _pingTimeoutTime: number })._pingTimeoutTime + 1;
    expect(owner.connected).toBe(true);
    expect(elapsed).toBeGreaterThan(Date.now());
    const disconnected = new Promise<string>(resolve => owner.once('disconnect', resolve));
    let replayAck: boolean | undefined;
    // Model elapsed wall time on this client before its queued close callback
    // runs, as when a tab wakes from suspension. Use real emit and heartbeat code.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(elapsed);
    try {
      sendSeatJoin(owner as OnlineClientSocket, { roomId, deviceId, name: 'Owner' }, res => { replayAck = res.success; });
    } finally { clock.mockRestore(); }

    expect(owner.sendBuffer.map(p => p.data[0])).toEqual(['joinRoom']);
    expect(await disconnected).toBe('ping timeout');
    expect(owner.connected).toBe(false);
    await until(() => !server.sockets.sockets.has(originalId));
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);

    // Player leaves after the transport went down. Their normal socket has
    // not reconnected yet; the app's separate cleanup socket can go first.
    giveUpSeat(owner as OnlineClientSocket, roomId, deviceId, true);
    expect(localStorage.length).toBe(1);
    await until(() => localStorage.length === 0);

    const reconnected = connected(owner);
    owner.connect();
    await reconnected;
    expect(owner.id).not.toBe(originalId);
    await until(() => replayAck !== undefined);
    expect(replayAck).toBe(false);
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);
  } finally {
    resetSeatReleaseForTests();
    owner.disconnect();
    host.disconnect();
    if (rooms[roomId]) deleteRoom(roomId);
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 8000);
