/** @vitest-environment node */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { JOIN_STATS_WAIT_MS, registerRoomHandlers } from './socketRoomHandlers';
import { makeFakeSocket, type Handler } from './socketTestHarness';
import { rooms, deleteRoom, roomChannel } from './rooms';
import * as admissionModule from './roomJoinAdmission';
import { scaledTimerMs } from './turnTimers';
import type { ConnectionSession, OnlineServer } from './socketContext';
import { normalizeRoomId } from '../src/utils/configValidation';
import { JOIN_ADMISSION_WINDOW_MS, ONLINE_PROTOCOL_VERSION } from '../src/utils/onlineProtocol';
import { applyOnlineGameAction } from './gameActionAuthority';

vi.mock('./database', () => ({
  getDeviceStats: vi.fn(),
}));
import { getDeviceStats } from './database';

const makeFakeIo = (knownSockets: Record<string, { leave: ReturnType<typeof vi.fn> }> = {}) => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const io = {
    to,
    sockets: { sockets: { get: (id: string) => knownSockets[id] } },
  } as unknown as OnlineServer;
  return { io, emit };
};

describe('scoped room release ownership', () => {
  const roomId = 'SCOPED-LEAVE';
  const deviceId = 'scoped-device';
  const request = { roomId, deviceId, name: 'Owner' };
  const former = '9317de3a-0241-4e15-b1e1-e207430b4457';
  const current = '880e9ea5-02a3-4ed3-922a-5d7b541c0bfa';
  const clients: Record<string, { leave: ReturnType<typeof vi.fn> }> = {};
  const { io } = makeFakeIo(clients);
  const client = (id: string, protocolVersion: number = ONLINE_PROTOCOL_VERSION) => {
    const { socket, handlers } = makeFakeSocket(id);
    socket.handshake.auth.protocolVersion = protocolVersion;
    clients[id] = socket as unknown as { leave: ReturnType<typeof vi.fn> };
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
    return handlers;
  };

  beforeEach(() => {
    for (const id of Object.keys(rooms)) deleteRoom(id);
    for (const id of Object.keys(clients)) delete clients[id];
    vi.mocked(getDeviceStats).mockReset().mockResolvedValue(null);
  });
  afterEach(() => { for (const id of Object.keys(rooms)) deleteRoom(id); });

  const ownerId = 'receipt-owner';
  const joinWithReceipt = async () => {
    const owner = client(ownerId);
    const accepted = vi.fn();
    await owner.joinRoom({ ...request, seatToken: current, originSocketId: ownerId }, accepted);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true, seatToken: current }));
    return owner;
  };
  const receipt = { roomId, deviceId, seatToken: current };

  it('refuses an incomplete receipt and does not remove the current seat', async () => {
    const owner = await joinWithReceipt();
    const ack = vi.fn();
    owner.releaseSeat({ roomId, deviceId }, ack);
    expect(ack).toHaveBeenCalledExactlyOnceWith(false);
    expect(rooms[roomId].state.players.map(p => p.socketId)).toEqual([ownerId]);
  });

  it('refuses an older protocol even for a disconnected, otherwise releasable seat', async () => {
    const owner = await joinWithReceipt();
    await client('peer').joinRoom({ roomId, deviceId: 'peer-device', name: 'Peer' }, vi.fn());
    owner.disconnect();
    const ack = vi.fn();
    client('outdated', ONLINE_PROTOCOL_VERSION - 1).releaseSeat(receipt, ack);
    expect(ack).toHaveBeenCalledExactlyOnceWith(false);
    expect(rooms[roomId].state.players.find(p => p.deviceId === deviceId)).toMatchObject({ disconnected: true });
    client('updated').releaseSeat(receipt, ack);
    expect(ack.mock.calls).toEqual([[false], [true]]);
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);
  });

  it('releases the seat for a receipt that spells the room id the way the player typed it', async () => {
    const owner = await joinWithReceipt();
    const ack = vi.fn();
    owner.releaseSeat({ ...receipt, roomId: ` ${roomId.toLowerCase()} ` }, ack);
    expect(ack).toHaveBeenCalledExactlyOnceWith(true);
    expect(rooms[roomId]).toBeUndefined();
  });

  it('refuses a matching receipt from a second connection while the owner is live', async () => {
    const owner = await joinWithReceipt();
    const ack = vi.fn();
    client('cleanup').releaseSeat(receipt, ack);
    expect(ack).toHaveBeenCalledExactlyOnceWith(false);
    expect(rooms[roomId].state.players.map(p => p.socketId)).toEqual([ownerId]);
    owner.releaseSeat(receipt, ack);
    expect(ack.mock.calls).toEqual([[false], [true]]);
    expect(rooms[roomId]).toBeUndefined();
  });

  it('rotates a re-offered current token: only the replacement can release the new seat', async () => {
    const owner = await joinWithReceipt();
    const accepted = vi.fn();
    await owner.joinRoom({ ...request, seatToken: current, originSocketId: ownerId }, accepted);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true, seatToken: expect.any(String) }));
    const replacement: string = accepted.mock.calls[0][0].seatToken;
    expect(replacement).not.toBe(current);
    const released = vi.fn();
    owner.releaseSeat(receipt, released);
    expect(released).toHaveBeenCalledExactlyOnceWith(true); // obsolete, not a removal
    expect(rooms[roomId].state.players.map(p => p.socketId)).toEqual([ownerId]);
    owner.releaseSeat({ ...receipt, seatToken: replacement }, released);
    expect(released.mock.calls).toEqual([[true], [true]]);
    expect(rooms[roomId]).toBeUndefined();
  });

  it('clears the prior receipt when a join takes the seat without proposing a token', async () => {
    const owner = await joinWithReceipt();
    const accepted = vi.fn();
    await owner.joinRoom(request, accepted);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true }));
    expect(accepted.mock.calls[0][0]).not.toHaveProperty('seatToken');
    const released = vi.fn();
    owner.releaseSeat(receipt, released);
    expect(released).toHaveBeenCalledExactlyOnceWith(true); // settled, but no longer current
    expect(rooms[roomId].state.players.map(p => p.socketId)).toEqual([ownerId]);
    owner.leaveRoom();
    expect(rooms[roomId]).toBeUndefined();
  });

  it.each([false, true])('cancels its own pending join, not an over-budget detached release (prior seat=%s)', async priorSeat => {
    if (priorSeat) {
      const original = await joinWithReceipt();
      await client('peer').joinRoom({ roomId, deviceId: 'peer-device', name: 'Peer' }, vi.fn());
      original.disconnect();
    }
    const id = 'joining-owner';
    const owner = client(id);
    const oldReceipt = { ...receipt, roomId: 'FORMER-ROOM', seatToken: former };
    const history = vi.fn();
    // Two ordinary history batches (up to eight each) in the same window.
    for (let batch = 0; batch < 2; batch++) {
      for (let item = 0; item < 8; item++) owner.releaseSeat(oldReceipt, history);
    }
    expect(history).toHaveBeenLastCalledWith(false);

    let finishStats!: () => void;
    vi.mocked(getDeviceStats).mockReturnValue(new Promise<null>(resolve => { finishStats = () => resolve(null); }));
    const joined = vi.fn();
    const pending = owner.joinRoom({ ...request, seatToken: current, originSocketId: id }, joined);
    const released = vi.fn();
    owner.releaseSeat({ ...receipt, originSocketId: id }, released);
    finishStats();
    await pending;
    expect(joined).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: false }));
    expect(released).toHaveBeenCalledExactlyOnceWith(!priorSeat);
    if (priorSeat) {
      expect(rooms[roomId].state.players.find(p => p.deviceId === deviceId)).toMatchObject({ disconnected: true });
    } else {
      expect(rooms[roomId]).toBeUndefined();
    }
    owner.releaseSeat(oldReceipt, history);
    expect(history).toHaveBeenLastCalledWith(false);
  });

  it('uses an already-known receipt when the owner gives up a rejoin before its ack reaches the client', async () => {
    const first = client('old-connection');
    await first.joinRoom({ ...request, initialConfig: { reconnectTimeout: 0 } }, vi.fn());
    await client('peer').joinRoom({ roomId, deviceId: 'scoped-peer', name: 'Peer' }, vi.fn());
    first.disconnect();
    const rejoin = client('rejoin-connection');
    const accepted = vi.fn();
    await rejoin.joinRoom({ ...request, isReconnect: true, seatToken: current, originSocketId: 'rejoin-connection' }, accepted);
    expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ success: true, seatToken: current }));
    const released = vi.fn();
    rejoin.releaseSeat({ roomId, deviceId, seatToken: current, originSocketId: 'rejoin-connection' }, released);
    expect(released).toHaveBeenCalledExactlyOnceWith(true);
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);
  });

  it('cancels only its own still-pending rejoin before the metadata wait settles', async () => {
    const first = client('old-connection');
    await first.joinRoom({ ...request, initialConfig: { reconnectTimeout: 0 }, seatToken: former, originSocketId: 'old-connection' }, vi.fn());
    await client('peer').joinRoom({ roomId, deviceId: 'scoped-peer', name: 'Peer' }, vi.fn());
    first.disconnect();
    const rejoin = client('rejoin-connection');
    let releaseStats!: () => void;
    vi.mocked(getDeviceStats).mockReturnValue(new Promise<null>(resolve => { releaseStats = () => resolve(null); }));
    const ack = vi.fn();
    const joining = rejoin.joinRoom({ ...request, isReconnect: true, seatToken: current, originSocketId: 'rejoin-connection' }, ack);
    const cleanup = client('cleanup');
    const releaseAck = vi.fn();

    // The last confirmed seat is held during a legitimate reconnect. Its
    // previous token is not enough to cancel that reconnect from another tab.
    cleanup.releaseSeat({ roomId, deviceId, seatToken: former }, releaseAck);
    expect(releaseAck).toHaveBeenLastCalledWith(false);
    rejoin.releaseSeat({ roomId, deviceId, seatToken: current, originSocketId: 'rejoin-connection' }, releaseAck);
    expect(releaseAck).toHaveBeenLastCalledWith(true);
    releaseStats();
    await joining;
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false }));

    cleanup.releaseSeat({ roomId, deviceId, seatToken: former }, releaseAck);
    expect(releaseAck).toHaveBeenLastCalledWith(true);
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Peer']);
  });

  it('refuses an old-connection replay without superseding the fresh rejoin in flight', async () => {
    const original = client('original');
    await original.joinRoom({ ...request, initialConfig: { reconnectTimeout: 0 } }, vi.fn());
    await client('peer').joinRoom({ roomId, deviceId: 'scoped-peer', name: 'Peer' }, vi.fn());
    original.disconnect();
    const replacement = client('replacement');
    let unblockStats!: () => void;
    vi.mocked(getDeviceStats).mockReturnValue(new Promise<null>(resolve => { unblockStats = () => resolve(null); }));

    const freshAck = vi.fn();
    const fresh = replacement.joinRoom({ ...request, isReconnect: true,
      seatToken: current, originSocketId: 'replacement',
    }, freshAck);
    const staleAck = vi.fn();
    const stale = replacement.joinRoom({ ...request, isReconnect: true,
      seatToken: former, originSocketId: 'original',
    }, staleAck);
    unblockStats();
    await Promise.all([fresh, stale]);

    expect(staleAck).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: false, code: 'disconnected' }));
    expect(freshAck).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ success: true }));
    expect(rooms[roomId].state.players.find(p => p.deviceId === deviceId)).toMatchObject({
      socketId: 'replacement', disconnected: false,
    });
  });

  it('treats an old receipt as obsolete even if the newer owner later disconnects', async () => {
    const first = client('old-connection');
    const oldJoin = vi.fn();
    await first.joinRoom({ ...request, initialConfig: { reconnectTimeout: 0 }, seatToken: former, originSocketId: 'old-connection' }, oldJoin);
    expect(oldJoin).toHaveBeenCalledWith(expect.objectContaining({ success: true, seatToken: former }));
    await client('peer').joinRoom({ roomId, deviceId: 'scoped-peer', name: 'Peer' }, vi.fn());
    first.disconnect();
    const newer = client('new-connection');
    await newer.joinRoom({ ...request, isReconnect: true, seatToken: current, originSocketId: 'new-connection' }, vi.fn());
    newer.disconnect();
    const released = vi.fn();
    client('cleanup').releaseSeat({ roomId, deviceId, seatToken: former }, released);
    expect(released).toHaveBeenCalledExactlyOnceWith(true);
    expect(rooms[roomId].state.players.find(p => p.deviceId === deviceId)).toMatchObject({ socketId: 'new-connection', disconnected: true });
  });
});

describe('joinRoom vs a disconnect during its stats await', () => {
  beforeEach(() => {
    for (const id of Object.keys(rooms)) deleteRoom(id);
    vi.mocked(getDeviceStats).mockReset();
  });

  it('does not seat a socket that disconnected while the stats fetch was in flight', async () => {
    // The stats fetch is the handler's only await — the one window in which
    // the socket's 'disconnect' can interleave. A fresh join has no
    // session.roomId yet, so that disconnect cleans up nothing; without the
    // connected re-check the resumed handler would create a room around a
    // dead socket, marked connected forever, that no event can ever remove.
    const releases: Array<() => void> = [];
    vi.mocked(getDeviceStats).mockImplementation(() =>
      new Promise(resolve => { releases.push(() => resolve(null)); }));

    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('dead-socket');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    const callback = vi.fn();
    handlers['joinRoom']({ roomId: 'GHOST-ROOM', name: 'Alice', deviceId: 'dev-ghost' }, callback);

    // The disconnect lands while the handler is parked on the await…
    (socket as unknown as { connected: boolean }).connected = false;
    handlers['disconnect']();
    releases.forEach(release => release());

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    // …and no ghost room exists afterwards.
    expect(rooms['GHOST-ROOM']).toBeUndefined();
  });

  it('does not seat a join canceled by an explicit leave', async () => {
    const releases: Array<() => void> = [];
    vi.mocked(getDeviceStats).mockImplementation(() =>
      new Promise(resolve => { releases.push(() => resolve(null)); }));

    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('leave-while-joining');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    const callback = vi.fn();
    handlers['joinRoom']({ roomId: 'CANCELED-JOIN-ROOM', name: 'Alice', deviceId: 'dev-canceled' }, callback);
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    handlers['leaveRoom']();
    releases.forEach(release => release());

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(callback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
    expect(rooms['CANCELED-JOIN-ROOM']).toBeUndefined();
    expect(session).toEqual({ roomId: null, username: null });
  });

  it('lets the newest join win when it resolves before the older join', async () => {
    const releases: Array<() => void> = [];
    vi.mocked(getDeviceStats).mockImplementation(() =>
      new Promise(resolve => { releases.push(() => resolve(null)); }));

    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('overlapping-joins');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    const firstCallback = vi.fn();
    const secondCallback = vi.fn();
    handlers['joinRoom']({ roomId: 'OVERLAP-FIRST', name: 'Alice', deviceId: 'dev-first' }, firstCallback);
    handlers['joinRoom']({ roomId: 'OVERLAP-SECOND', name: 'Bob', deviceId: 'dev-second' }, secondCallback);
    await vi.waitFor(() => expect(releases).toHaveLength(4));

    // Resolve the newer join first; the older continuation must then be stale
    // regardless of which order its own reads eventually complete in.
    releases[2]();
    releases[3]();
    await vi.waitFor(() => expect(secondCallback).toHaveBeenCalled());
    releases[0]();
    releases[1]();
    await vi.waitFor(() => expect(firstCallback).toHaveBeenCalled());

    expect(secondCallback).toHaveBeenCalledWith(expect.objectContaining({ success: true, roomId: 'OVERLAP-SECOND' }));
    expect(firstCallback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
    expect(rooms['OVERLAP-FIRST']).toBeUndefined();
    expect(rooms['OVERLAP-SECOND']?.state.players.map(player => player.name)).toEqual(['Bob']);
    expect(session).toMatchObject({ roomId: 'OVERLAP-SECOND', username: 'Bob' });
  });

  it('rejects an older join that resolves while the newer join is still pending', async () => {
    const releases: Array<() => void> = [];
    vi.mocked(getDeviceStats).mockImplementation(() =>
      new Promise(resolve => { releases.push(() => resolve(null)); }));
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('older-resolves-first');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });
    const firstCallback = vi.fn();
    const secondCallback = vi.fn();
    handlers['joinRoom']({ roomId: 'PENDING-FIRST', name: 'Alice', deviceId: 'dev-first' }, firstCallback);
    const olderReads = releases.splice(0);
    handlers['joinRoom']({ roomId: 'PENDING-SECOND', name: 'Bob', deviceId: 'dev-second' }, secondCallback);

    olderReads.forEach(release => release());
    await vi.waitFor(() => expect(firstCallback).toHaveBeenCalled());
    expect(firstCallback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
    expect(secondCallback).not.toHaveBeenCalled();
    expect(Object.keys(rooms)).toEqual([]);
    expect(socket.join).not.toHaveBeenCalled();
    expect(session).toEqual({ roomId: null, username: null });

    releases.forEach(release => release());
    await vi.waitFor(() => expect(secondCallback).toHaveBeenCalled());
    expect(secondCallback).toHaveBeenCalledWith(expect.objectContaining({ success: true, roomId: 'PENDING-SECOND' }));
    expect(rooms['PENDING-SECOND'].state.players.map(player => player.name)).toEqual(['Bob']);
    expect(rooms['PENDING-FIRST']).toBeUndefined();
    expect(session).toMatchObject({ roomId: 'PENDING-SECOND', username: 'Bob' });
  });

  it.each([
    { label: 'invalid', payload: { roomId: '', name: 'Bob', deviceId: 'dev-newer' }, code: 'invalid_room' },
    { label: 'refused after its reads', payload: { roomId: 'GONE-NEWER', name: 'Bob', deviceId: 'dev-newer', isReconnect: true }, code: 'room-gone' },
  ])('a $label newer join still invalidates the pending older join', async ({ payload, code }) => {
    const releases: Array<() => void> = [];
    vi.mocked(getDeviceStats).mockImplementation(() =>
      new Promise(resolve => { releases.push(() => resolve(null)); }));
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('newer-join-refused');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });
    const olderCallback = vi.fn();
    handlers['joinRoom']({ roomId: 'STALE-OLDER', name: 'Alice', deviceId: 'dev-older' }, olderCallback);

    vi.mocked(getDeviceStats).mockResolvedValue(null);
    const newerCallback = await joinAndWait(handlers, payload);
    expect(newerCallback).toHaveBeenCalledWith(expect.objectContaining({ success: false, code }));
    expect(olderCallback).not.toHaveBeenCalled();
    releases.forEach(release => release());
    await vi.waitFor(() => expect(olderCallback).toHaveBeenCalled());

    expect(olderCallback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
    expect(Object.keys(rooms)).toEqual([]);
    expect(socket.join).not.toHaveBeenCalled();
    expect(session).toEqual({ roomId: null, username: null });
  });

  it('a canceled rejoin preserves the disconnected seat and its removal timer', async () => {
    vi.mocked(getDeviceStats).mockResolvedValue(null);
    const roomId = 'CANCELED-REJOIN';
    const deviceId = 'dev-disconnected';
    const { io } = makeFakeIo();
    const original = makeFakeSocket('original-disconnected');
    registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
    await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
    const peer = makeFakeSocket('connected-peer');
    registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
    await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-peer' });
    (original.socket as unknown as { connected: boolean }).connected = false;
    original.handlers['disconnect']();
    const room = rooms[roomId];
    const removalTimer = room.disconnectTimers[deviceId];
    expect(removalTimer).toBeDefined();

    try {
      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const replacement = makeFakeSocket('canceled-replacement');
      const session: ConnectionSession = { roomId: null, username: null };
      registerRoomHandlers({ io, socket: replacement.socket, session });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, callback);
      replacement.handlers['leaveRoom']();
      releases.forEach(release => release());
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());

      expect(callback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
      expect(room.state.players.map(player => [player.socketId, player.disconnected])).toEqual([
        [original.socket.id, true], [peer.socket.id, false],
      ]);
      expect(room.disconnectTimers[deviceId]).toBe(removalTimer);
      expect(replacement.socket.join).not.toHaveBeenCalled();
      expect(session).toEqual({ roomId: null, username: null });
    } finally {
      deleteRoom(roomId);
    }
  });

  it('keeps a rejoin that arrived before expiry while its optional streak reads are pending', async () => {
    vi.useFakeTimers();
    const roomId = 'RESERVED-REJOIN';
    const deviceId = 'dev-reserved';
    const reconnectTimeoutSeconds = 1;
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const original = makeFakeSocket('reserved-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
      const bob = makeFakeSocket('reserved-bob');
      registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
      await joinAndWait(bob.handlers, { roomId, name: 'Bob', deviceId: 'dev-reserved-bob' });
      const carol = makeFakeSocket('reserved-carol');
      registerRoomHandlers({ io, socket: carol.socket, session: { roomId: null, username: null } });
      await joinAndWait(carol.handlers, { roomId, name: 'Carol', deviceId: 'dev-reserved-carol' });

      const room = rooms[roomId];
      room.state.status = 'playing';
      room.state.reconnectTimeout = reconnectTimeoutSeconds;
      const originalSeat = room.state.players.find(player => player.deviceId === deviceId);
      expect(originalSeat).toBeDefined();
      original.handlers['disconnect']();

      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const replacement = makeFakeSocket('reserved-replacement');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, callback);
      expect(releases).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(scaledTimerMs(reconnectTimeoutSeconds) + 1);
      expect(room.state.players.find(player => player.deviceId === deviceId)).toBe(originalSeat);
      expect(room.state.players.find(player => player.deviceId === deviceId)?.disconnected).toBe(true);

      releases.forEach(release => release());
      await vi.waitFor(() => expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: true })));
      expect(room.state.players.find(player => player.deviceId === deviceId)).toBe(originalSeat);
      expect(originalSeat?.socketId).toBe('reserved-replacement');
      expect(originalSeat?.disconnected).toBe(false);
      expect(room.disconnectTimers[deviceId]).toBeUndefined();
    } finally {
      vi.useRealTimers();
      deleteRoom(roomId);
    }
  });

  it.each([false, true])('reclaims a cloned seat after a canonical commit with deadline elapsed=%s', async deadlineElapsed => {
    vi.useFakeTimers();
    const roomId = 'RESERVATION-COMMIT';
    const deviceId = 'dev-commit-returning';
    const reconnectTimeoutSeconds = 1;
    const committedScore = 200;
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const host = makeFakeSocket('commit-host');
      registerRoomHandlers({ io, socket: host.socket, session: { roomId: null, username: null } });
      await joinAndWait(host.handlers, { roomId, name: 'Alice', deviceId: 'dev-commit-host' });
      const original = makeFakeSocket('commit-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Bob', deviceId });
      const room = rooms[roomId];
      room.state.randomOrder = false;
      room.state.reconnectTimeout = reconnectTimeoutSeconds;
      expect(applyOnlineGameAction(room, { type: 'start' }, host.socket.id)).toBe(true);
      room.state.currentCard = '200';
      original.handlers['disconnect']();
      const originalSeat = room.state.players.find(player => player.deviceId === deviceId);

      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const replacement = makeFakeSocket('commit-replacement');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Bob', deviceId, isReconnect: true }, callback);

      expect(applyOnlineGameAction(room, { type: 'commit', score: committedScore, success: true }, host.socket.id)).toBe(true);
      const currentSeat = room.state.players.find(player => player.deviceId === deviceId);
      expect(currentSeat).not.toBe(originalSeat);
      if (deadlineElapsed) await vi.advanceTimersByTimeAsync(scaledTimerMs(reconnectTimeoutSeconds));
      releases.forEach(release => release());
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());

      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(room.state.players.find(player => player.deviceId === deviceId)).toBe(currentSeat);
      expect(currentSeat).toMatchObject({ socketId: replacement.socket.id, disconnected: false });
      expect(room.state.players.find(player => player.socketId === host.socket.id)?.score).toBe(committedScore);
      expect(room.disconnectTimers[deviceId]).toBeUndefined();
    } finally {
      deleteRoom(roomId);
      vi.useRealTimers();
    }
  });

  it('does not reclaim a reservation after an earlier connected-seat takeover completes', async () => {
    const roomId = 'RESERVATION-TAKEN-OVER';
    const deviceId = 'dev-reservation-taken';
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);
    const original = makeFakeSocket('taken-original');
    registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
    await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
    const peer = makeFakeSocket('taken-peer');
    registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
    await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-taken-peer' });

    try {
      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const takeover = makeFakeSocket('taken-new-owner');
      registerRoomHandlers({ io, socket: takeover.socket, session: { roomId: null, username: null } });
      const takeoverAck = vi.fn();
      takeover.handlers['joinRoom']({ roomId, name: 'Alice', deviceId }, takeoverAck);
      const takeoverReads = releases.splice(0);
      original.handlers['disconnect']();

      const replacement = makeFakeSocket('taken-reservation');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, callback);
      takeoverReads.forEach(release => release());
      await vi.waitFor(() => expect(takeoverAck).toHaveBeenCalledWith(expect.objectContaining({ success: true })));
      releases.forEach(release => release());
      await vi.waitFor(() => expect(callback).toHaveBeenCalled());

      expect(callback).toHaveBeenCalledWith({ success: false, error: 'Join attempt superseded' });
      expect(rooms[roomId].state.players.find(player => player.deviceId === deviceId))
        .toMatchObject({ socketId: takeover.socket.id, disconnected: false });
      expect(replacement.socket.join).not.toHaveBeenCalled();
    } finally {
      deleteRoom(roomId);
    }
  });

  it('gives the first replacement socket the pending rejoin reservation', async () => {
    const roomId = 'FIRST-RESERVATION-WINS';
    const deviceId = 'dev-first-wins';
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const original = makeFakeSocket('first-wins-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
      const peer = makeFakeSocket('first-wins-peer');
      registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
      await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-first-wins-peer' });
      original.handlers['disconnect']();

      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const first = makeFakeSocket('first-wins-replacement');
      registerRoomHandlers({ io, socket: first.socket, session: { roomId: null, username: null } });
      first.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, vi.fn());
      expect(releases).toHaveLength(2);

      const second = makeFakeSocket('second-wins-replacement');
      registerRoomHandlers({ io, socket: second.socket, session: { roomId: null, username: null } });
      const secondCallback = vi.fn();
      second.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, secondCallback);
      expect(secondCallback).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'rejoin_pending' }));
      expect(releases).toHaveLength(2);
    } finally {
      deleteRoom(roomId);
    }
  });

  it('does not recreate a reserved room that disappeared during its stats read', async () => {
    const roomId = 'RESERVATION-ROOM-GONE';
    const deviceId = 'dev-reservation-gone';
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const original = makeFakeSocket('gone-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
      const peer = makeFakeSocket('gone-peer');
      registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
      await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-gone-peer' });
      original.handlers['disconnect']();

      const releases: Array<() => void> = [];
      vi.mocked(getDeviceStats).mockImplementation(() =>
        new Promise(resolve => { releases.push(() => resolve(null)); }));
      const replacement = makeFakeSocket('gone-replacement');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, callback);

      deleteRoom(roomId);
      releases.forEach(release => release());

      await vi.waitFor(() => expect(callback).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        code: 'room-gone',
      })));
      expect(rooms[roomId]).toBeUndefined();
    } finally {
      deleteRoom(roomId);
    }
  });

  it('uses unavailable streaks after the bounded wait and still completes the reservation', async () => {
    vi.useFakeTimers();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const roomId = 'RESERVATION-STATS-TIMEOUT';
    const deviceId = 'dev-reservation-timeout';
    const reconnectTimeoutSeconds = 1;
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const original = makeFakeSocket('timeout-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
      const peer = makeFakeSocket('timeout-peer');
      registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
      await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-timeout-peer' });
      const room = rooms[roomId];
      room.state.status = 'playing';
      room.state.reconnectTimeout = reconnectTimeoutSeconds;
      original.handlers['disconnect']();

      vi.mocked(getDeviceStats).mockImplementation(() => new Promise(() => {}));
      const replacement = makeFakeSocket('timeout-replacement');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      const callback = vi.fn();
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, callback);

      await vi.advanceTimersByTimeAsync(JOIN_STATS_WAIT_MS);
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(room.state.players.find(player => player.deviceId === deviceId)?.socketId).toBe('timeout-replacement');
      expect(room.disconnectTimers[deviceId]).toBeUndefined();
      expect(consoleError).toHaveBeenCalledWith('[joinRoom] getDeviceStats timed out');
    } finally {
      consoleError.mockRestore();
      vi.useRealTimers();
      deleteRoom(roomId);
    }
  });

  it('removes a reserved seat immediately when its replacement disconnects after the original deadline', async () => {
    vi.useFakeTimers();
    const roomId = 'RESERVATION-RELEASE-EXPIRED';
    const deviceId = 'dev-reservation-release';
    const reconnectTimeoutSeconds = 1;
    const { io } = makeFakeIo();
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    try {
      const original = makeFakeSocket('release-original');
      registerRoomHandlers({ io, socket: original.socket, session: { roomId: null, username: null } });
      await joinAndWait(original.handlers, { roomId, name: 'Alice', deviceId });
      const peer = makeFakeSocket('release-peer');
      registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
      await joinAndWait(peer.handlers, { roomId, name: 'Bob', deviceId: 'dev-release-peer' });
      const room = rooms[roomId];
      room.state.status = 'playing';
      room.state.reconnectTimeout = reconnectTimeoutSeconds;
      original.handlers['disconnect']();

      vi.mocked(getDeviceStats).mockImplementation(() => new Promise(() => {}));
      const replacement = makeFakeSocket('release-replacement');
      registerRoomHandlers({ io, socket: replacement.socket, session: { roomId: null, username: null } });
      replacement.handlers['joinRoom']({ roomId, name: 'Alice', deviceId, isReconnect: true }, vi.fn());

      await vi.advanceTimersByTimeAsync(scaledTimerMs(reconnectTimeoutSeconds) + 1);
      expect(room.state.players.some(player => player.deviceId === deviceId)).toBe(true);
      (replacement.socket as unknown as { connected: boolean }).connected = false;
      replacement.handlers['disconnect']();
      expect(room.state.players.some(player => player.deviceId === deviceId)).toBe(false);
      expect(room.disconnectTimers[deviceId]).toBeUndefined();
    } finally {
      vi.useRealTimers();
      deleteRoom(roomId);
    }
  });

  it('completes a successful room switch after internally leaving the old room', async () => {
    vi.mocked(getDeviceStats).mockResolvedValue(null);
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('switching-socket');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });
    const identity = { name: 'Alice', deviceId: 'dev-switching' };
    await joinAndWait(handlers, { roomId: 'SWITCH-OLD', ...identity });

    const callback = await joinAndWait(handlers, { roomId: 'SWITCH-NEW', ...identity });

    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: true, roomId: 'SWITCH-NEW' }));
    expect(rooms['SWITCH-OLD']).toBeUndefined();
    expect(socket.leave).toHaveBeenCalledWith(roomChannel('SWITCH-OLD'));
    expect(rooms['SWITCH-NEW'].state.players.map(player => player.socketId)).toEqual([socket.id]);
    expect(session).toMatchObject({ roomId: 'SWITCH-NEW', username: 'Alice' });
  });

  it('still seats a socket that stayed connected across the await', async () => {
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('alive-socket');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    const callback = vi.fn();
    handlers['joinRoom']({ roomId: 'LIVE-ROOM', name: 'Alice', deviceId: 'dev-live' }, callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalled());
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms['LIVE-ROOM']).toBeDefined();
    expect(rooms['LIVE-ROOM'].state.players).toHaveLength(1);
    expect(rooms['LIVE-ROOM'].state.players[0].disconnected).toBe(false);
  });

  it('a same-device takeover removes the superseded socket from the Socket.IO room', async () => {
    // The old, still-connected tab must stop receiving broadcasts (the same
    // .leave() kickPlayer performs) — otherwise it streams the room forever,
    // and if this roomId is later deleted and reused by strangers it would
    // silently receive THEIR room state too.
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    const oldSocket = { leave: vi.fn() };
    const { io } = makeFakeIo({ 'old-sock': oldSocket });
    const first = makeFakeSocket('old-sock');
    registerRoomHandlers({ io, socket: first.socket, session: { roomId: null, username: null } });
    const cb1 = vi.fn();
    first.handlers['joinRoom']({ roomId: 'TAKEOVER-ROOM', name: 'Alice', deviceId: 'dev-same' }, cb1);
    await vi.waitFor(() => expect(cb1).toHaveBeenCalled());

    const second = makeFakeSocket('new-sock');
    registerRoomHandlers({ io, socket: second.socket, session: { roomId: null, username: null } });
    const cb2 = vi.fn();
    second.handlers['joinRoom']({ roomId: 'TAKEOVER-ROOM', name: 'Alice', deviceId: 'dev-same' }, cb2);
    await vi.waitFor(() => expect(cb2).toHaveBeenCalled());

    expect(cb2).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    // The namespaced channel, never the bare roomId — see roomChannel().
    expect(oldSocket.leave).toHaveBeenCalledWith(roomChannel('TAKEOVER-ROOM'));
    expect(rooms['TAKEOVER-ROOM'].state.players[0].socketId).toBe('new-sock');
  });

  it('tells the superseded socket it lost the seat, instead of dropping it in silence', async () => {
    // Removing it from the channel is only half the job. The orphan keeps its
    // roomId, myName, isHost and a full roster, and its socket stays healthy —
    // so every event it sends now hits a silent early return (isHost ||
    // isActivePlayer, the seat lookups, endGameStats). The user can open the
    // dice panel, roll, and commit turns into a void while the server's turn
    // timer runs out on the seat they think they are playing.
    vi.mocked(getDeviceStats).mockResolvedValue(null);

    const oldSocket = { leave: vi.fn() };
    const { io, emit } = makeFakeIo({ 'old-sock': oldSocket });
    const first = makeFakeSocket('old-sock');
    registerRoomHandlers({ io, socket: first.socket, session: { roomId: null, username: null } });
    const cb1 = vi.fn();
    first.handlers['joinRoom']({ roomId: 'TAKEOVER-NOTIFY', name: 'Alice', deviceId: 'dev-same' }, cb1);
    await vi.waitFor(() => expect(cb1).toHaveBeenCalled());

    const second = makeFakeSocket('new-sock');
    registerRoomHandlers({ io, socket: second.socket, session: { roomId: null, username: null } });
    const cb2 = vi.fn();
    second.handlers['joinRoom']({ roomId: 'TAKEOVER-NOTIFY', name: 'Alice', deviceId: 'dev-same' }, cb2);
    await vi.waitFor(() => expect(cb2).toHaveBeenCalled());

    // Addressed to the superseded socket specifically, and sent before it is
    // removed from the channel — io.to(id) reaches it either way, but the
    // ordering keeps the two halves of "you are out" together.
    expect(io.to).toHaveBeenCalledWith('old-sock');
    expect(emit).toHaveBeenCalledWith('seatTakenOver');
  });
});

describe('joinRoom protocol compatibility', () => {
  beforeEach(() => {
    for (const id of Object.keys(rooms)) deleteRoom(id);
    vi.mocked(getDeviceStats).mockReset();
  });

  it('charges the caller but not a room key or the database for a reconnect to a missing table', async () => {
    const claim = vi.fn(() => true);
    const begin = vi.fn(() => claim);
    const factory = vi.spyOn(admissionModule, 'createRoomJoinAdmission').mockReturnValueOnce({ tryBegin: begin });
    try {
      const { io } = makeFakeIo();
      const { socket, handlers } = makeFakeSocket('missing-table');
      registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
      const ack = vi.fn();
      await handlers.joinRoom({ roomId: 'GONE', name: 'Alice', deviceId: 'device', isReconnect: true }, ack);
      expect(begin).toHaveBeenCalledOnce();
      expect(ack).toHaveBeenCalledWith(expect.objectContaining({ code: 'room-gone' }));
      expect(claim).not.toHaveBeenCalled();
      expect(getDeviceStats).not.toHaveBeenCalled();
    } finally {
      factory.mockRestore();
    }
  });

  it('charges a room created during another join’s stats read before seating the waiting client', async () => {
    const roomId = 'JOIN-RACE';
    const denied = vi.fn(() => false);
    const fresh = vi.fn(() => true);
    const begin = vi.fn().mockReturnValueOnce(denied).mockReturnValueOnce(fresh);
    const factory = vi.spyOn(admissionModule, 'createRoomJoinAdmission').mockReturnValueOnce({ tryBegin: begin });
    let finishFirstRead!: (value: null) => void;
    vi.mocked(getDeviceStats).mockResolvedValue(null).mockImplementationOnce(() =>
      new Promise(resolve => { finishFirstRead = resolve; }));
    try {
      const { io } = makeFakeIo();
      const waiting = makeFakeSocket('waiting-client');
      const creator = makeFakeSocket('creating-client');
      for (const { socket } of [waiting, creator]) {
        registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
      }
      const waitingAck = vi.fn();
      const creatorAck = vi.fn();
      const pending = waiting.handlers.joinRoom({ roomId, name: 'Alice', deviceId: 'waiting-device' }, waitingAck);
      expect(getDeviceStats).toHaveBeenCalled();
      await creator.handlers.joinRoom({ roomId, name: 'Bob', deviceId: 'creating-device' }, creatorAck);
      expect(creatorAck).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(fresh).not.toHaveBeenCalled();
      finishFirstRead(null);
      await pending;
      expect(denied).toHaveBeenCalledExactlyOnceWith(roomId);
      expect(waitingAck).toHaveBeenCalledWith(expect.objectContaining({ code: 'rate_limited' }));
      expect(rooms[roomId].state.players.map(player => player.name)).toEqual(['Bob']);
    } finally {
      finishFirstRead?.(null);
      factory.mockRestore();
      if (rooms[roomId]) deleteRoom(roomId);
    }
  });

  it('admits a join when the target appears and its caller window expires during stats', async () => {
    const roomId = 'DELAYED-ROOM';
    const createAdmission = admissionModule.createRoomJoinAdmission;
    let now = 0;
    const factory = vi.spyOn(admissionModule, 'createRoomJoinAdmission')
      .mockImplementationOnce(options => createAdmission({ ...options, now: () => now }));
    let finishRead!: (value: null) => void;
    vi.mocked(getDeviceStats).mockResolvedValue(null).mockImplementationOnce(() =>
      new Promise(resolve => { finishRead = resolve; }));
    try {
      const { io } = makeFakeIo();
      const waiting = makeFakeSocket('delayed-join');
      const creator = makeFakeSocket('room-creator');
      for (const { socket } of [waiting, creator]) {
        registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
      }
      const waitingAck = vi.fn();
      const creatorAck = vi.fn();
      const pending = waiting.handlers.joinRoom({ roomId, name: 'Alice', deviceId: 'alice-device' }, waitingAck);
      expect(finishRead).toBeDefined();
      now += JOIN_ADMISSION_WINDOW_MS;
      await creator.handlers.joinRoom({ roomId, name: 'Bob', deviceId: 'bob-device' }, creatorAck);
      expect(creatorAck).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      finishRead(null);
      await pending;
      expect(waitingAck).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(rooms[roomId].state.players.map(player => player.name)).toEqual(['Bob', 'Alice']);
    } finally {
      finishRead?.(null);
      factory.mockRestore();
      if (rooms[roomId]) deleteRoom(roomId);
    }
  });

  it('uses the two configured join budgets independently when the server is registered', () => {
    const addressAttempts = 8;
    const roomAttempts = 3;
    const factory = vi.spyOn(admissionModule, 'createRoomJoinAdmission');
    try {
      vi.stubEnv('MAX_ROOM_JOIN_ATTEMPTS_PER_ADDRESS', String(addressAttempts));
      vi.stubEnv('MAX_ROOM_JOIN_ATTEMPTS_PER_ADDRESS_ROOM', String(roomAttempts));
      const { io } = makeFakeIo();
      const { socket } = makeFakeSocket('configured-limits');
      registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
      expect(factory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        maxPerAddress: addressAttempts, maxPerAddressRoom: roomAttempts,
      }));
    } finally {
      factory.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('refuses an older client before reading stats or mutating a room', () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('outdated-client');
    (socket as unknown as { handshake: { auth: { protocolVersion: number } } })
      .handshake.auth.protocolVersion = ONLINE_PROTOCOL_VERSION - 1;
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const callback = vi.fn();
    handlers['joinRoom']({ roomId: 'VERSION-ROOM', name: 'Alice', deviceId: 'dev-version' }, callback);

    expect(callback).toHaveBeenCalledWith({
      success: false,
      code: 'client_update_required',
      error: 'A game update is required. Refresh this page and rejoin.',
    });
    expect(getDeviceStats).not.toHaveBeenCalled();
    expect(rooms['VERSION-ROOM']).toBeUndefined();
  });
});

// Emits a join and resolves once its ack fires — a handler that never acks
// (the failure mode of the prototype-named ids below) fails here rather than
// silently letting the assertions run against a callback nobody called.
const joinAndWait = async (
  handlers: Record<string, Handler>,
  payload: Record<string, unknown>,
) => {
  const callback = vi.fn();
  handlers['joinRoom'](payload, callback);
  await vi.waitFor(() => expect(callback).toHaveBeenCalled());
  return callback;
};

const resetRooms = () => {
  for (const id of Object.keys(rooms)) deleteRoom(id);
  vi.mocked(getDeviceStats).mockReset();
  vi.mocked(getDeviceStats).mockResolvedValue(null);
};

describe('joinRoom: one seat per socket', () => {
  beforeEach(resetRooms);

  it('refuses a second seat in the same room for a socket that already holds one', async () => {
    // The one-room-per-DEVICE rule excludes this room, and the rejoin path
    // matches by deviceId — so a scripted client emitting joinRoom twice for
    // the same room under two deviceIds used to get two seats sharing one
    // socket.id. Host migration and the leave/cleanup bookkeeping both assume
    // one seat per socket, so that room could never be re-hosted or deleted.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('greedy-sock');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    await joinAndWait(handlers, { roomId: 'TWO-SEATS', name: 'Alice', deviceId: 'dev-first' });
    const second = await joinAndWait(handlers, { roomId: 'TWO-SEATS', name: 'Mallory', deviceId: 'dev-second' });

    expect(second).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(rooms['TWO-SEATS'].state.players).toHaveLength(1);
    expect(rooms['TWO-SEATS'].state.players[0].deviceId).toBe('dev-first');
  });

  it('still lets a socket rejoin the seat it already holds', async () => {
    // The idempotent rejoin (a reconnect, or a lobby rename) matches this
    // socket's OWN seat by deviceId — the refusal above must not catch it.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('same-sock');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    await joinAndWait(handlers, { roomId: 'REJOIN-ROOM', name: 'Alice', deviceId: 'dev-same' });
    const second = await joinAndWait(handlers, { roomId: 'REJOIN-ROOM', name: 'Alicia', deviceId: 'dev-same' });

    expect(second).toHaveBeenCalledWith(expect.objectContaining({ success: true, name: 'Alicia' }));
    expect(rooms['REJOIN-ROOM'].state.players).toHaveLength(1);
  });

  it('refuses taking over another seat while this socket still occupies one', async () => {
    // The takeover branch would move this socket onto Bob's seat and leave its
    // own behind, still carrying this socket.id — two seats, one socket, by
    // the other route into the same corruption.
    const { io } = makeFakeIo();
    const bob = makeFakeSocket('bob-sock');
    registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
    await joinAndWait(bob.handlers, { roomId: 'STEAL-ROOM', name: 'Bob', deviceId: 'dev-bob' });

    const alice = makeFakeSocket('alice-sock');
    registerRoomHandlers({ io, socket: alice.socket, session: { roomId: null, username: null } });
    await joinAndWait(alice.handlers, { roomId: 'STEAL-ROOM', name: 'Alice', deviceId: 'dev-alice' });

    const steal = await joinAndWait(alice.handlers, { roomId: 'STEAL-ROOM', name: 'Bob', deviceId: 'dev-bob' });

    expect(steal).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(rooms['STEAL-ROOM'].state.players.map(p => p.socketId)).toEqual(['bob-sock', 'alice-sock']);
  });

  it('releases a disconnected seat reservation when the requester already holds another seat', async () => {
    const roomId = 'REFUSED-RESERVATION';
    const { io } = makeFakeIo();
    const bob = makeFakeSocket('refused-bob');
    registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
    await joinAndWait(bob.handlers, { roomId, name: 'Bob', deviceId: 'dev-refused-bob' });
    const alice = makeFakeSocket('refused-alice');
    registerRoomHandlers({ io, socket: alice.socket, session: { roomId: null, username: null } });
    await joinAndWait(alice.handlers, { roomId, name: 'Alice', deviceId: 'dev-refused-alice' });
    bob.handlers['disconnect']();

    try {
      const refused = await joinAndWait(alice.handlers, { roomId, name: 'Bob', deviceId: 'dev-refused-bob' });
      expect(refused).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'already_seated' }));
      const returning = makeFakeSocket('refused-bob-returning');
      registerRoomHandlers({ io, socket: returning.socket, session: { roomId: null, username: null } });
      const rejoined = await joinAndWait(returning.handlers, { roomId, name: 'Bob', deviceId: 'dev-refused-bob', isReconnect: true });

      expect(rejoined).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(rooms[roomId].state.players.find(player => player.deviceId === 'dev-refused-bob')?.socketId)
        .toBe(returning.socket.id);
    } finally {
      deleteRoom(roomId);
    }
  });

  it('lets a fresh socket take over an existing seat, since it holds none itself', async () => {
    const { io } = makeFakeIo();
    const first = makeFakeSocket('first-sock');
    registerRoomHandlers({ io, socket: first.socket, session: { roomId: null, username: null } });
    await joinAndWait(first.handlers, { roomId: 'HANDOVER-ROOM', name: 'Alice', deviceId: 'dev-handover' });

    const second = makeFakeSocket('second-sock');
    registerRoomHandlers({ io, socket: second.socket, session: { roomId: null, username: null } });
    const ack = await joinAndWait(second.handlers, { roomId: 'HANDOVER-ROOM', name: 'Alice', deviceId: 'dev-handover' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms['HANDOVER-ROOM'].state.players.map(p => p.socketId)).toEqual(['second-sock']);
  });
});

describe('joinRoom refusals carry a machine code', () => {
  // The prose is built here, in English, and the lobby used to render it raw —
  // a German UI got an English sentence. The code is the part the client can
  // translate; `error` stays put so anything already reading it keeps working.
  beforeEach(resetRooms);

  it('names the reason a fresh join was refused for a taken name', async () => {
    const { io } = makeFakeIo();
    const alice = makeFakeSocket('code-alice');
    registerRoomHandlers({ io, socket: alice.socket, session: { roomId: null, username: null } });
    await joinAndWait(alice.handlers, { roomId: 'CODE-ROOM', name: 'Alice', deviceId: 'dev-code-a' });

    const bob = makeFakeSocket('code-bob');
    registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
    const ack = await joinAndWait(bob.handlers, { roomId: 'CODE-ROOM', name: 'alice', deviceId: 'dev-code-b' });

    expect(ack).toHaveBeenCalledWith({
      success: false,
      code: 'name_taken',
      error: 'Username already exists in this room',
    });
  });

  it('names the reason a rejoining device was refused a rename', async () => {
    const { io } = makeFakeIo();
    const alice = makeFakeSocket('rename-alice');
    registerRoomHandlers({ io, socket: alice.socket, session: { roomId: null, username: null } });
    await joinAndWait(alice.handlers, { roomId: 'RENAME-CODE-ROOM', name: 'Alice', deviceId: 'dev-rename-a' });

    const bob = makeFakeSocket('rename-bob');
    registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
    await joinAndWait(bob.handlers, { roomId: 'RENAME-CODE-ROOM', name: 'Bob', deviceId: 'dev-rename-b' });

    const ack = await joinAndWait(bob.handlers, { roomId: 'RENAME-CODE-ROOM', name: 'Alice', deviceId: 'dev-rename-b' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'name_taken' }));
  });

  it('names the reason for the payload-level refusals too', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('bad-payload-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const noPayload = await joinAndWait(handlers, undefined as unknown as Record<string, unknown>);
    expect(noPayload).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_payload' }));

    const badRoom = await joinAndWait(handlers, { roomId: '', name: 'Alice', deviceId: 'dev-bad' });
    expect(badRoom).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_room' }));

    const badDevice = await joinAndWait(handlers, { roomId: 'BAD-ROOM', name: 'Alice', deviceId: '' });
    expect(badDevice).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_device' }));

    const badName = await joinAndWait(handlers, { roomId: 'BAD-ROOM', name: 'x'.repeat(31), deviceId: 'dev-bad' });
    expect(badName).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_name' }));

    // The upper caps, not just the empty case. Both ids are stored, echoed
    // and (for roomId) used as a channel name, so an unbounded one is memory
    // a single unauthenticated payload can claim.
    const longRoom = await joinAndWait(handlers, { roomId: 'x'.repeat(101), name: 'Alice', deviceId: 'dev-bad' });
    expect(longRoom).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_room' }));

    const longDevice = await joinAndWait(handlers, { roomId: 'BAD-ROOM', name: 'Alice', deviceId: 'x'.repeat(201) });
    expect(longDevice).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_device' }));

    // The name is trimmed BEFORE it is measured, so whitespace is not a name
    // -- without that, a seat could be taken by a blank label no one can
    // read, refer to or kick.
    const blankName = await joinAndWait(handlers, { roomId: 'BAD-ROOM', name: '   ', deviceId: 'dev-bad' });
    expect(blankName).toHaveBeenCalledWith(expect.objectContaining({ code: 'invalid_name' }));
  });

  it('seats a padded name under its trimmed form', async () => {
    // The other half of the same trim: it must not merely reject, it has to
    // be what gets stored -- the name is the key every later lookup uses
    // (name_taken, kickPlayer, reorderPlayers and history/stat joins).
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('padded-name-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    await joinAndWait(handlers, { roomId: 'PADDED-NAME-ROOM', name: '  Alice  ', deviceId: 'dev-padded' });

    expect(rooms['PADDED-NAME-ROOM'].state.players.map(p => p.name)).toEqual(['Alice']);
    deleteRoom('PADDED-NAME-ROOM');
  });

  it('refuses a fresh seat once the game has started', async () => {
    // A room in progress has a fixed roster: a new seat mid-game would take a
    // turn out of an order every client has already computed, and arrive with
    // no score in a race someone is trying to win. Reconnecting to an
    // EXISTING seat is a different path and still allowed.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('game-running-host');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    await joinAndWait(handlers, { roomId: 'GAME-RUNNING-ROOM', name: 'Alice', deviceId: 'dev-gr-a' });
    rooms['GAME-RUNNING-ROOM'].state.status = 'playing';

    const latecomer = makeFakeSocket('game-running-latecomer');
    registerRoomHandlers({ io, socket: latecomer.socket, session: { roomId: null, username: null } });
    const refused = await joinAndWait(latecomer.handlers, {
      roomId: 'GAME-RUNNING-ROOM', name: 'Bob', deviceId: 'dev-gr-b',
    });

    expect(refused).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'game_running' }));
    expect(rooms['GAME-RUNNING-ROOM'].state.players).toHaveLength(1);
    deleteRoom('GAME-RUNNING-ROOM');
  });

  it('names the reason a second seat in the same room was refused', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('code-greedy-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    await joinAndWait(handlers, { roomId: 'CODE-TWO-SEATS', name: 'Alice', deviceId: 'dev-code-first' });
    const ack = await joinAndWait(handlers, { roomId: 'CODE-TWO-SEATS', name: 'Mallory', deviceId: 'dev-code-second' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'already_seated' }));
  });

  it('names the reason a device already seated elsewhere was refused', async () => {
    const { io } = makeFakeIo();
    const first = makeFakeSocket('other-room-sock');
    registerRoomHandlers({ io, socket: first.socket, session: { roomId: null, username: null } });
    await joinAndWait(first.handlers, { roomId: 'CODE-ROOM-A', name: 'Alice', deviceId: 'dev-two-rooms' });

    // A second socket, so the one-socket-one-room rule above does not vacate
    // the first seat before the per-device rule is reached.
    const second = makeFakeSocket('other-room-sock-2');
    registerRoomHandlers({ io, socket: second.socket, session: { roomId: null, username: null } });
    const ack = await joinAndWait(second.handlers, { roomId: 'CODE-ROOM-B', name: 'Alice', deviceId: 'dev-two-rooms' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'device_in_other_room' }));
  });
});

// A10: a reconnect must never CREATE the room it is trying to rejoin. Rooms
// live only in memory, so a server restart empties `rooms` while clients
// still hold a stale roomId — before this, their automatic rejoin (isReconnect)
// silently created a brand-new, empty lobby under that old code and seated the
// rejoiner as its host, and the next arriving player joined this fresh lobby
// as a normal (non-reconnect) join, which then broadcast a lobby-status
// gameState over their still-"playing" client and fired a false "Host ended
// game early" toast (src/store/socketSlice.ts). Refusing the reconnect
// outright — rather than creating anything — is what starves that false
// toast of the broadcast it needs.
describe('joinRoom: a reconnect must not create the room it targets', () => {
  beforeEach(resetRooms);

  it('refuses a reconnect into a room that no longer exists, and creates nothing', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('reconnect-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, {
      roomId: 'RESTARTED-ROOM', name: 'Alice', deviceId: 'dev-reconnect', isReconnect: true,
    });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'room-gone' }));
    expect(rooms['RESTARTED-ROOM']).toBeUndefined();
  });

  it('returns room-gone before device_in_other_room without disturbing the existing seat', async () => {
    const deviceId = 'seated-device';
    const existingRoom = 'EXISTING-ROOM';
    const missingRoom = 'MISSING-ROOM';
    const { io } = makeFakeIo();
    const original = makeFakeSocket('original-owner');
    const reconnect = makeFakeSocket('reconnecting-owner');
    for (const { socket } of [original, reconnect]) {
      registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });
    }
    const seated = await joinAndWait(original.handlers, { roomId: existingRoom, name: 'Alice', deviceId });
    expect(seated).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    vi.mocked(getDeviceStats).mockClear();
    const ack = await joinAndWait(reconnect.handlers, { roomId: missingRoom, name: 'Alice', deviceId, isReconnect: true });
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'room-gone' }));
    expect(getDeviceStats).not.toHaveBeenCalled();
    expect(rooms[existingRoom].state.players.map(player => player.socketId)).toEqual([original.socket.id]);
    expect(rooms[missingRoom]).toBeUndefined();
  });

  it('still creates the room for a normal (non-reconnect) join into a missing room', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('fresh-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, {
      roomId: 'FRESH-ROOM', name: 'Alice', deviceId: 'dev-fresh',
    });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms['FRESH-ROOM']).toBeDefined();
    expect(rooms['FRESH-ROOM'].state.players).toHaveLength(1);
  });

  it('leaves a reconnect into an EXISTING room unaffected', async () => {
    const { io } = makeFakeIo();
    const host = makeFakeSocket('existing-room-host');
    registerRoomHandlers({ io, socket: host.socket, session: { roomId: null, username: null } });
    await joinAndWait(host.handlers, { roomId: 'STILL-HERE-ROOM', name: 'Alice', deviceId: 'dev-existing' });

    // A new socket standing in for the same device reconnecting (e.g. after a
    // page reload) — the rejoin-by-deviceId path, unaffected by the new guard
    // since the room is still there.
    const rejoin = makeFakeSocket('existing-room-rejoin');
    registerRoomHandlers({ io, socket: rejoin.socket, session: { roomId: null, username: null } });
    const ack = await joinAndWait(rejoin.handlers, {
      roomId: 'STILL-HERE-ROOM', name: 'Alice', deviceId: 'dev-existing', isReconnect: true,
    });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms['STILL-HERE-ROOM'].state.players).toHaveLength(1);
    expect(rooms['STILL-HERE-ROOM'].state.players[0].socketId).toBe('existing-room-rejoin');
  });
});

describe('joinRoom with ids that name Object.prototype members', () => {
  beforeEach(resetRooms);

  it('seats a join whose roomId is one, instead of leaving the ack hanging', async () => {
    // roomId is validated only as a non-empty string within a length bound, so
    // '__proto__' reaches the registry lookup. On a plain object literal
    // `!rooms['__proto__']` is false (Object.prototype is truthy), so no room
    // is created and reading room.state.players off the inherited value throws
    // — safeOn contains the throw, and the caller simply never hears back.
    // (rooms.ts now uses Object.create(null), and normalizeRoomId upper-cases
    // every id before it reaches the registry — '__proto__' becomes the
    // perfectly ordinary key '__PROTO__' — so this specific collision is now
    // guarded twice over. The regression coverage stays: an id shaped like a
    // prototype member must still seat the player rather than hang the ack.)
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('proto-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, { roomId: '__proto__', name: 'Alice', deviceId: 'dev-proto' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms['__PROTO__'].state.players.map(p => p.name)).toEqual(['Alice']);
  });

  it('cancels the pending removal when the player reconnects in time', async () => {
    // Without this clearTimeout the original timer keeps running against a
    // seat that is occupied again, and fires: the player is removed a minute
    // after successfully reconnecting, mid-turn, for no reason they can see.
    // The seat is reused by deviceId, so the timer's key is still live.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('reconnect-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    await joinAndWait(handlers, { roomId: 'RECONNECT-CANCEL-ROOM', name: 'Alice', deviceId: 'dev-rc-a' });
    const peer = makeFakeSocket('peer-rc-sock');
    registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
    await joinAndWait(peer.handlers, { roomId: 'RECONNECT-CANCEL-ROOM', name: 'Bob', deviceId: 'dev-rc-b' });

    handlers['disconnect']();
    expect(Object.keys(rooms['RECONNECT-CANCEL-ROOM'].disconnectTimers)).toEqual(['dev-rc-a']);

    // Same deviceId from a new connection: the reconnect path.
    const again = makeFakeSocket('reconnect-sock-2');
    registerRoomHandlers({ io, socket: again.socket, session: { roomId: null, username: null } });
    await joinAndWait(again.handlers, { roomId: 'RECONNECT-CANCEL-ROOM', name: 'Alice', deviceId: 'dev-rc-a' });

    const room = rooms['RECONNECT-CANCEL-ROOM'];
    expect(Object.keys(room.disconnectTimers), 'the removal timer is still armed against a seat that came back').toEqual([]);
    expect(room.state.players.find(p => p.name === 'Alice')?.disconnected).toBe(false);
    deleteRoom('RECONNECT-CANCEL-ROOM');
  });

  it('arms no timer at all when the kick timer is disabled', async () => {
    // reconnectTimeout: 0 means "never kick automatically". The regression it
    // guards against is a `|| 60` fallback reading 0 as the default minute.
    //
    // Asserted on the armed timer rather than on a player surviving a wait:
    // the e2e version of this waits 70ms (testDelay(350)) for a kick that,
    // with the bug, would fire 12 SECONDS later -- so it passed either way.
    // There is nothing to wait for here; either the timer exists or it does
    // not.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('no-timer-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    await joinAndWait(handlers, { roomId: 'NO-KICK-TIMER-ROOM', name: 'Alice', deviceId: 'dev-nk-a' });
    // A second seat keeps the room alive, so the disconnect takes the
    // arm-a-timer path rather than tearing the room down.
    const peer = makeFakeSocket('peer-nk-sock');
    registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
    await joinAndWait(peer.handlers, { roomId: 'NO-KICK-TIMER-ROOM', name: 'Bob', deviceId: 'dev-nk-b' });

    rooms['NO-KICK-TIMER-ROOM'].state.reconnectTimeout = 0;
    handlers['disconnect']();

    const room = rooms['NO-KICK-TIMER-ROOM'];
    expect(Object.keys(room.disconnectTimers), 'a kick timer was armed for a room that disabled them').toEqual([]);
    expect(room.state.players, 'the seat must be kept, not removed').toHaveLength(2);
    expect(room.state.players.find(p => p.name === 'Alice')?.disconnected).toBe(true);
    deleteRoom('NO-KICK-TIMER-ROOM');
  });

  it('arms a cancellable reconnect timer for a deviceId that is one', async () => {
    // The timer is stored under the deviceId. Assigned to a plain object under
    // '__proto__' it became the object's prototype: invisible to the
    // Object.keys/values that cancel it, so deleteRoom could not stop it and
    // the "no pending timers" cleanup check saw a room with none.
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('proto-dev-sock');
    const session: ConnectionSession = { roomId: null, username: null };
    registerRoomHandlers({ io, socket, session });

    await joinAndWait(handlers, { roomId: 'PROTO-DEVICE-ROOM', name: 'Alice', deviceId: '__proto__' });
    // A second seat keeps the room alive so the disconnect arms a timer rather
    // than tearing everything down.
    const peer = makeFakeSocket('peer-sock');
    registerRoomHandlers({ io, socket: peer.socket, session: { roomId: null, username: null } });
    await joinAndWait(peer.handlers, { roomId: 'PROTO-DEVICE-ROOM', name: 'Bob', deviceId: 'dev-peer' });

    handlers['disconnect']();

    const room = rooms['PROTO-DEVICE-ROOM'];
    expect(Object.keys(room.disconnectTimers)).toEqual(['__proto__']);
    deleteRoom('PROTO-DEVICE-ROOM');
  });
});

/**
 * The other half of the host failover, because promoteHostAfterLoss alone
 * cannot close it: a draining reconnect timer can find NOBODY connected to
 * promote to, and once every seat is offline no further server event will
 * ever revisit the room. The first client back has to be able to pick the
 * room up, and the reconnect path is where it is seated.
 */
describe('joinRoom repairs a room whose host socket is gone', () => {
  beforeEach(resetRooms);

  afterEach(() => {
    vi.useRealTimers();
    for (const id of Object.keys(rooms)) deleteRoom(id);
  });

  // Long enough that only the short window below drains while the others stay
  // pending — the point of the fixture is one seat timing out, not all three.
  const SHORT_RECONNECT_S = 1;
  const LONG_RECONNECT_S = 3600;

  const seatOf = (roomId: string, socketId: string, name: string, deviceId: string, io: OnlineServer) => {
    const fake = makeFakeSocket(socketId);
    registerRoomHandlers({ io, socket: fake.socket, session: { roomId: null, username: null } });
    return { fake, join: () => joinAndWait(fake.handlers, { roomId, name, deviceId }) };
  };

  it('hands the room to a reconnecting player when the host seat timed out with nobody connected', async () => {
    vi.useFakeTimers();
    const roomId = 'HOST-REPAIR-ROOM';
    const { io } = makeFakeIo();

    const alice = seatOf(roomId, 'alice-sock', 'Alice', 'dev-hr-a', io);
    await alice.join();
    const bob = seatOf(roomId, 'bob-sock', 'Bob', 'dev-hr-b', io);
    await bob.join();
    const carol = seatOf(roomId, 'carol-sock', 'Carol', 'dev-hr-c', io);
    await carol.join();
    expect(rooms[roomId].host).toBe('alice-sock');

    // The host drops on a short window; the other two on a long one, so the
    // room is still legitimately being held open when hers runs out.
    rooms[roomId].state.reconnectTimeout = SHORT_RECONNECT_S;
    alice.fake.handlers['disconnect']();
    rooms[roomId].state.reconnectTimeout = LONG_RECONNECT_S;
    bob.fake.handlers['disconnect']();
    carol.fake.handlers['disconnect']();

    vi.advanceTimersByTime(scaledTimerMs(SHORT_RECONNECT_S) + 1);

    const room = rooms[roomId];
    expect(room, 'the room is still held open for the two pending windows').toBeDefined();
    expect(room.state.players.map(p => p.name), 'the host seat drained').toEqual(['Bob', 'Carol']);
    expect(room.state.players.some(p => p.socketId === room.host),
      'nothing seated holds the room, which is the state joinRoom has to repair').toBe(false);

    // Carol comes back — on a NEW socket, and the dead host id is not her own
    // old one, so joinRoom's same-device takeover cannot heal this by itself.
    const carolAgain = seatOf(roomId, 'carol-sock-2', 'Carol', 'dev-hr-c', io);
    const ack = await carolAgain.join();

    expect(rooms[roomId].host, 'the room is still owned by a socket nobody holds').toBe('carol-sock-2');
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true, isHost: true }));
  });

  it('hands the room to a brand-new player, not only to a reconnecting one', async () => {
    // The repair used to live inside the `if (existingPlayer)` rejoin branch
    // only. A room whose host seat drained is a LOBBY that still shows up in
    // the room list, so the next person through the door is often someone who
    // has never been in it — and they could not pick it up: the room stayed
    // owned by a dead socket, with nobody able to change config, kick a ghost
    // or start the game, until the last reconnect window ran out.
    vi.useFakeTimers();
    const roomId = 'HOST-REPAIR-FRESH-ROOM';
    const { io } = makeFakeIo();

    const alice = seatOf(roomId, 'alice-sock', 'Alice', 'dev-hf-a', io);
    await alice.join();
    const bob = seatOf(roomId, 'bob-sock', 'Bob', 'dev-hf-b', io);
    await bob.join();

    rooms[roomId].state.reconnectTimeout = SHORT_RECONNECT_S;
    alice.fake.handlers['disconnect']();
    rooms[roomId].state.reconnectTimeout = LONG_RECONNECT_S;
    bob.fake.handlers['disconnect']();

    vi.advanceTimersByTime(scaledTimerMs(SHORT_RECONNECT_S) + 1);

    const room = rooms[roomId];
    expect(room.state.players.map(p => p.name), 'the host seat drained').toEqual(['Bob']);
    expect(room.state.players.some(p => p.socketId === room.host)).toBe(false);

    // A device this room has never seen, so nothing about the rejoin path can
    // account for the outcome.
    const dave = seatOf(roomId, 'dave-sock', 'Dave', 'dev-hf-d', io);
    const ack = await dave.join();

    expect(rooms[roomId].host, 'the newcomer could not pick up the abandoned room').toBe('dave-sock');
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true, isHost: true }));
  });

  it('leaves the room with a host who is merely mid-reconnect', async () => {
    // The blink case, and the reason the repair is not simply "no connected
    // seat holds it": the host's own reconnect window is still open, and
    // socketRoomHandlers gives them that window on purpose.
    vi.useFakeTimers();
    const roomId = 'HOST-BLINK-ROOM';
    const { io } = makeFakeIo();

    const alice = seatOf(roomId, 'alice-sock', 'Alice', 'dev-hb-a', io);
    await alice.join();
    const bob = seatOf(roomId, 'bob-sock', 'Bob', 'dev-hb-b', io);
    await bob.join();

    rooms[roomId].state.reconnectTimeout = LONG_RECONNECT_S;
    alice.fake.handlers['disconnect']();
    bob.fake.handlers['disconnect']();

    const bobAgain = seatOf(roomId, 'bob-sock-2', 'Bob', 'dev-hb-b', io);
    const ack = await bobAgain.join();

    expect(rooms[roomId].host, 'the room was stolen from a host who merely blinked').toBe('alice-sock');
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true, isHost: false }));
  });
});

// "abc" and "ABC" used to be two different rooms end to end. joinRoom
// normalizes the client-supplied id (trim + upper-case, see
// normalizeRoomId in src/utils/configValidation.ts) before it is ever used
// to look up or create an entry in `rooms`, so every case variant of a code
// now names the same room.
describe('joinRoom normalizes room ids to a single canonical case', () => {
  beforeEach(resetRooms);

  it('seats "abc" and "ABC" in the same room', async () => {
    const alice = makeFakeSocket('case-alice');
    const { io } = makeFakeIo();
    registerRoomHandlers({ io, socket: alice.socket, session: { roomId: null, username: null } });
    await joinAndWait(alice.handlers, { roomId: 'abc', name: 'Alice', deviceId: 'dev-case-a' });

    const bob = makeFakeSocket('case-bob');
    registerRoomHandlers({ io, socket: bob.socket, session: { roomId: null, username: null } });
    const ack = await joinAndWait(bob.handlers, { roomId: 'ABC', name: 'Bob', deviceId: 'dev-case-b' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    // Only the canonical (upper-case) key exists in the registry — a lower-
    // case "abc" is never a room of its own.
    expect(rooms['abc']).toBeUndefined();
    expect(rooms[normalizeRoomId('abc')].state.players.map(p => p.name).sort()).toEqual(['Alice', 'Bob']);
  });

  it('trims surrounding whitespace before it ever reaches the registry', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('padded-room-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, { roomId: '  abc  ', name: 'Alice', deviceId: 'dev-padded-room' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(rooms[normalizeRoomId('abc')]).toBeDefined();
    expect(rooms['  abc  ']).toBeUndefined();
  });

  it('returns the canonical id in the ack, so the client stores that instead of what it typed', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('canonical-ack-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, { roomId: '  abc  ', name: 'Alice', deviceId: 'dev-canonical-ack' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true, roomId: 'ABC' }));
  });

  it('accepts a code that only fits the length limit after trimming', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('trim-length-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    // Over the bound including the padding, but exactly at it once trimmed.
    const paddedToLimit = `  ${'r'.repeat(100)}  `;
    expect(paddedToLimit.length).toBeGreaterThan(100);

    const ack = await joinAndWait(handlers, { roomId: paddedToLimit, name: 'Alice', deviceId: 'dev-trim-length' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true, roomId: 'R'.repeat(100) }));
  });

  it('still refuses a code that is over length even after trimming', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('over-length-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const overLimit = `  ${'r'.repeat(101)}  `;
    const ack = await joinAndWait(handlers, { roomId: overLimit, name: 'Alice', deviceId: 'dev-over-length' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'invalid_room' }));
  });

  it('refuses a code that is only whitespace, as if it were empty', async () => {
    const { io } = makeFakeIo();
    const { socket, handlers } = makeFakeSocket('blank-room-sock');
    registerRoomHandlers({ io, socket, session: { roomId: null, username: null } });

    const ack = await joinAndWait(handlers, { roomId: '   ', name: 'Alice', deviceId: 'dev-blank-room' });

    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'invalid_room' }));
  });
});
