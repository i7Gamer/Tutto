/**
 * @vitest-environment node
 *
 * In-process unit tests for the roster handlers, driven through makeFakeSocket
 * with no network at all. The spawned socket suites cover the same events end
 * to end; these pin the two gates that have no client able to exercise them —
 * a colour change against a running game, and a kick that leaves the room with
 * nobody connected to hand it to.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerRosterHandlers } from './socketRosterHandlers';
import { makeFakeSocket, makeServerPlayer } from './socketTestHarness';
import { rooms, createRoom, deleteRoom, emitRoomState, emitLobbyRosterState, LOBBY_ROSTER_INTERVAL_MS } from './rooms';
import type { OnlineServer } from './socketContext';

const makeFakeIo = () => {
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const io = {
    to,
    sockets: { sockets: { get: () => undefined } },
  } as unknown as OnlineServer;
  return { io, emit };
};

const seat = (roomId: string, socketId: string, username: string) => {
  const fake = makeFakeSocket(socketId);
  const { io, emit } = makeFakeIo();
  registerRosterHandlers({ io, socket: fake.socket, session: { roomId, username } });
  return { handlers: fake.handlers, emit };
};

const gameStates = (emit: ReturnType<typeof vi.fn>) =>
  emit.mock.calls.filter(([event]) => event === 'gameState');

describe('updatePlayerColor is a lobby control', () => {
  const roomId = 'COLOR-GATE-ROOM';

  beforeEach(() => {
    for (const id of Object.keys(rooms)) deleteRoom(id);
    rooms[roomId] = createRoom('alice-sock');
    rooms[roomId].state.players = [
      makeServerPlayer('Alice', { socketId: 'alice-sock' }),
      makeServerPlayer('Bob', { socketId: 'bob-sock' }),
    ];
  });

  afterEach(() => {
    for (const id of Object.keys(rooms)) deleteRoom(id);
  });

  it('refuses a colour change once the game is running', () => {
    // The only production caller is the lobby colour picker (gameSlice.ts).
    // Ungated, this was a free re-broadcast of the whole room state at the
    // limiter's 20/s from any seat — and it repainted a player's colour under
    // a game whose historyLog entries already carry the old one.
    Object.assign(rooms[roomId].state, { status: 'playing', currentPlayerIndex: 0 });
    const alice = seat(roomId, 'alice-sock', 'Alice');

    alice.handlers['updatePlayerColor']({ roomId, color: '#123456' });

    expect(rooms[roomId].state.players[0].color).toBe('#ff0000');
    expect(gameStates(alice.emit), 'a refused colour change still re-broadcast the room').toHaveLength(0);
  });

  it('still applies it in the lobby, which is the whole point of the event', () => {
    const alice = seat(roomId, 'alice-sock', 'Alice');

    alice.handlers['updatePlayerColor']({ roomId, color: '#123456' });

    expect(rooms[roomId].state.players[0].color).toBe('#123456');
    expect(gameStates(alice.emit)).toHaveLength(1);
  });
});

describe('kickPlayer never leaves the room owned by a disconnected seat', () => {
  const roomId = 'KICK-HOST-ROOM';

  beforeEach(() => {
    vi.useFakeTimers();
    for (const id of Object.keys(rooms)) deleteRoom(id);
    rooms[roomId] = createRoom('alice-sock');
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const id of Object.keys(rooms)) deleteRoom(id);
  });

  it('leaves the room unclaimed rather than handing it to a ghost', () => {
    // Only a modified host client can kick its own socket, but the fallback it
    // reached — `?? room.state.players[0]` — then pinned the room on whichever
    // ghost happened to sit first. That is worse than leaving it unclaimed:
    // the room is unmanageable either way, but the first player to reconnect
    // can only pick it up (joinRoom's repair) while nothing seated is holding
    // it, and here that would have been the wrong ghost.
    const room = rooms[roomId];
    room.state.players = [
      makeServerPlayer('Alice', { socketId: 'alice-sock' }),
      makeServerPlayer('Bob', { socketId: 'bob-sock', disconnected: true }),
      makeServerPlayer('Carol', { socketId: 'carol-sock', disconnected: true }),
    ];
    // Pending windows for both ghosts, so the room is legitimately held open
    // (isAbandonedRoom) instead of being torn down by the kick.
    room.disconnectTimers['dev-Bob'] = setTimeout(() => {}, 600_000);
    room.disconnectTimers['dev-Carol'] = setTimeout(() => {}, 600_000);

    const alice = seat(roomId, 'alice-sock', 'Alice');
    alice.handlers['kickPlayer']('alice-sock');

    expect(rooms[roomId], 'the room was torn down instead of held open').toBeDefined();
    expect(rooms[roomId].state.players.map(p => p.name)).toEqual(['Bob', 'Carol']);
    expect(
      rooms[roomId].state.players.find(p => p.socketId === rooms[roomId].host)?.disconnected,
      'the room was handed to a socket that is not there',
    ).not.toBe(true);
  });

  it('takes the room away from the self-kicking host when nobody can be promoted', () => {
    // The half the inline `?? players[0]` fallback used to cover by accident.
    // promoteHostAfterLoss reports false and leaves room.host ALONE when there
    // is no connected seat to hand it to — and the one socket that is still
    // connected here is the host's own, which has just kicked itself out of
    // the roster. It kept updateConfig, kickPlayer and submitGlobalStats over
    // a room it no longer sits in, and no reconnecting player could take the
    // room back (joinRoom's repair only fires while the host seat is lost).
    const room = rooms[roomId];
    room.state.players = [
      makeServerPlayer('Alice', { socketId: 'alice-sock' }),
      makeServerPlayer('Bob', { socketId: 'bob-sock', disconnected: true }),
      makeServerPlayer('Carol', { socketId: 'carol-sock', disconnected: true }),
    ];
    room.disconnectTimers['dev-Bob'] = setTimeout(() => {}, 600_000);
    room.disconnectTimers['dev-Carol'] = setTimeout(() => {}, 600_000);

    const alice = seat(roomId, 'alice-sock', 'Alice');
    alice.handlers['kickPlayer']('alice-sock');

    expect(rooms[roomId], 'the room was torn down instead of held open').toBeDefined();
    expect(rooms[roomId].host, 'the kicked host kept the room').not.toBe('alice-sock');
  });

  it('still promotes a connected seat when the kick leaves one', () => {
    // The control: without it the assertion above would also hold for a
    // handler that never reassigns the host at all.
    const room = rooms[roomId];
    room.state.players = [
      makeServerPlayer('Alice', { socketId: 'alice-sock' }),
      makeServerPlayer('Bob', { socketId: 'bob-sock', disconnected: true }),
      makeServerPlayer('Carol', { socketId: 'carol-sock' }),
    ];
    room.disconnectTimers['dev-Bob'] = setTimeout(() => {}, 600_000);

    const alice = seat(roomId, 'alice-sock', 'Alice');
    alice.handlers['kickPlayer']('alice-sock');

    expect(rooms[roomId].host).toBe('carol-sock');
  });
});

describe('lobby roster snapshots', () => {
  const roomId = 'ROSTER-SNAPSHOT';
  const overlapMs = Math.floor(LOBBY_ROSTER_INTERVAL_MS / 2);
  const oneTickMs = 1;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    rooms[roomId] = createRoom('alice-sock');
    rooms[roomId].state.players = [
      makeServerPlayer('Alice', { socketId: 'alice-sock' }),
      makeServerPlayer('Bob', { socketId: 'bob-sock' }),
    ];
  });

  afterEach(() => {
    deleteRoom(roomId);
    vi.useRealTimers();
  });

  it('skips repeated choices without changing the room version', () => {
    const playerList = rooms[roomId].state.players;
    rooms[roomId].state.randomOrder = false;
    const alice = seat(roomId, 'alice-sock', 'Alice');
    const version = rooms[roomId].stateVersion;

    alice.handlers['updatePlayerColor']({ roomId, color: playerList[0].color.toUpperCase() });
    alice.handlers['reorderPlayers']({ roomId, newPlayers: [{ name: 'Alice' }, { name: 'Bob' }] });

    expect(rooms[roomId].state.players).toBe(playerList);
    expect(rooms[roomId].stateVersion).toBe(version);
    expect(gameStates(alice.emit)).toHaveLength(0);
  });

  it('still fixes the current order when the host disables random ordering', () => {
    const [alicePlayer, bobPlayer] = rooms[roomId].state.players;
    rooms[roomId].state.randomOrder = true;
    const alice = seat(roomId, 'alice-sock', 'Alice');

    alice.handlers['reorderPlayers']({ roomId, newPlayers: [{ name: 'Alice' }, { name: 'Bob' }] });

    expect(rooms[roomId].state.randomOrder).toBe(false);
    expect(rooms[roomId].state.players[0]).toBe(alicePlayer);
    expect(rooms[roomId].state.players[1]).toBe(bobPlayer);
    expect(gameStates(alice.emit)).toHaveLength(1);
  });

  it('coalesces ordinary overlapping choices to one freshest snapshot for the room', () => {
    const alice = seat(roomId, 'alice-sock', 'Alice');
    const bob = seat(roomId, 'bob-sock', 'Bob');
    const version = rooms[roomId].stateVersion;
    const snapshots = () => [...gameStates(alice.emit), ...gameStates(bob.emit)];

    alice.handlers['updatePlayerColor']({ roomId, color: '#123456' });
    vi.advanceTimersByTime(overlapMs);
    bob.handlers['updatePlayerColor']({ roomId, color: '#234567' });
    alice.handlers['reorderPlayers']({ roomId, newPlayers: [{ name: 'Bob' }, { name: 'Alice' }] });
    alice.handlers['updatePlayerColor']({ roomId, color: '#345678' });
    expect(snapshots()).toHaveLength(1);
    expect(rooms[roomId].stateVersion).toBe(version + 1);
    expect(rooms[roomId].state.players.map(p => [p.name, p.color]))
      .toEqual([['Bob', '#234567'], ['Alice', '#345678']]);

    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS - overlapMs - oneTickMs);
    expect(snapshots()).toHaveLength(1);
    vi.advanceTimersByTime(oneTickMs);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1][1]).toMatchObject({
      players: [{ name: 'Bob', color: '#234567' }, { name: 'Alice', color: '#345678' }],
      randomOrder: false,
    });
    expect(rooms[roomId].stateVersion).toBe(version + 2);
  });

  it.each([
    { reason: 'wrong length', entries: [{ name: 'Bob' }] },
    { reason: 'a non-object entry', entries: [{ name: 'Bob' }, null] },
    { reason: 'an unknown name', entries: [{ name: 'Bob' }, { name: 'Nobody' }] },
  ])('rejects a reorder with $reason without touching the roster', ({ entries }) => {
    const room = rooms[roomId];
    const original = room.state.players;
    const version = room.stateVersion;
    room.state.randomOrder = true;
    const alice = seat(roomId, 'alice-sock', 'Alice');
    // safeOn catches exceptions too: throwing on bad input is not a clean refusal.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      alice.handlers['reorderPlayers']({ roomId, newPlayers: entries });
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }

    expect(room.state.players).toBe(original);
    expect(room.state.players.map(p => p.name)).toEqual(['Alice', 'Bob']);
    expect(room.state.randomOrder).toBe(true);
    expect(room.stateVersion).toBe(version);
    expect(alice.emit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { reason: 'a missing lobby', target: 'MISSING-LOBBY', socketId: 'alice-sock', color: '#123456' },
    { reason: 'a socket not seated in the lobby', target: roomId, socketId: 'not-seated', color: '#123456' },
    { reason: 'an invalid colour for a seated player', target: roomId, socketId: 'alice-sock', color: 'not-a-colour' },
  ])('refuses the colour change: $reason', ({ target, socketId, color }) => {
    const room = rooms[roomId];
    const colours = room.state.players.map(p => p.color);
    const version = room.stateVersion;
    const alice = seat(roomId, socketId, 'Alice');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      alice.handlers['updatePlayerColor']({ roomId: target, color });
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }

    expect(room.state.players.map(p => p.color)).toEqual(colours);
    expect(room.stateVersion).toBe(version);
    expect(alice.emit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Do not go through a lifecycle emit or deleteRoom here: they cancel the
  // timer outright. These tests exercise a previously scheduled callback.
  const queueTrailingSnapshot = () => {
    const room = rooms[roomId];
    const { io, emit } = makeFakeIo();
    emitLobbyRosterState(io, roomId, room);
    emitLobbyRosterState(io, roomId, room);
    expect(gameStates(emit)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    emit.mockClear();
    return { io, emit, room };
  };

  it('drops a trailing snapshot when play starts before the timer fires', () => {
    const { room, emit } = queueTrailingSnapshot();
    const version = room.stateVersion;
    room.state.status = 'playing';

    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS);

    expect(emit).not.toHaveBeenCalled();
    expect(room.stateVersion).toBe(version);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never publishes to a replacement room with the same ID', () => {
    const { room, emit } = queueTrailingSnapshot();
    const version = room.stateVersion;
    const replacement = createRoom('replacement-host');
    const replacementVersion = replacement.stateVersion;
    rooms[roomId] = replacement;

    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS);

    expect(emit).not.toHaveBeenCalled();
    expect(room.stateVersion).toBe(version);
    expect(replacement.stateVersion).toBe(replacementVersion);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('contains a failed trailing emit and accepts the next roster update', () => {
    const { io, room, emit } = queueTrailingSnapshot();
    const failure = new Error('temporarily unavailable');
    emit.mockImplementationOnce(() => { throw failure; });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS)).not.toThrow();
      expect(error).toHaveBeenCalledExactlyOnceWith('[socket:lobbyRosterSnapshot]', failure);
    } finally {
      error.mockRestore();
    }
    expect(vi.getTimerCount()).toBe(0);

    emit.mockClear();
    emitLobbyRosterState(io, roomId, room);
    expect(emit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS);
    expect(gameStates(emit)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a full lifecycle snapshot cancel pending work without resetting the room budget', () => {
    const alice = seat(roomId, 'alice-sock', 'Alice');
    const lifecycle = makeFakeIo();

    alice.handlers['updatePlayerColor']({ roomId, color: '#123456' });
    alice.handlers['updatePlayerColor']({ roomId, color: '#234567' });
    expect(vi.getTimerCount()).toBe(1);
    emitRoomState(lifecycle.io, roomId);
    expect(vi.getTimerCount()).toBe(0);
    expect(gameStates(lifecycle.emit)[0][1]).toMatchObject({ players: [{ color: '#234567' }, {}] });

    alice.handlers['updatePlayerColor']({ roomId, color: '#345678' });
    expect(gameStates(alice.emit)).toHaveLength(1);
    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS);
    expect(gameStates(alice.emit)).toHaveLength(2);
  });

  it('cancels a deferred snapshot when the lobby is removed', () => {
    const alice = seat(roomId, 'alice-sock', 'Alice');

    alice.handlers['updatePlayerColor']({ roomId, color: '#123456' });
    alice.handlers['updatePlayerColor']({ roomId, color: '#234567' });
    expect(vi.getTimerCount()).toBe(1);
    deleteRoom(roomId);
    expect(vi.getTimerCount()).toBe(0);
    rooms[roomId] = createRoom('other-sock');
    vi.advanceTimersByTime(LOBBY_ROSTER_INTERVAL_MS);

    expect(gameStates(alice.emit)).toHaveLength(1);
    expect(rooms[roomId].stateVersion).toBe(0);
  });
});
