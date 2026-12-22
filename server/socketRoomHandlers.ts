import { v4 as uuidv4, validate as validUuid, version as uuidVersion } from 'uuid';
import { getDeviceStats } from './database';
import {
  DEFAULT_RECONNECT_TIMEOUT, MAX_ROOM_ID_LENGTH, MAX_DEVICE_ID_LENGTH, MAX_PLAYER_NAME_LENGTH,
  normalizeRoomId,
} from '../src/utils/configValidation';
import { zeroedPlayerStats } from '../src/utils/playerStats';
import { applyValidatedConfig } from './roomConfigValidation';
import { startServerTurnTimer, abortGameIfLowPlayers, scaledTimerMs } from './turnTimers';
import type { Room, ServerPlayer } from './roomTypes';
import {
  rooms, createRoom, deleteRoom, handleActivePlayerRemoved, emitRoomState,
  promoteHostAfterLoss, roomChannel, isAbandonedRoom, isAtRoomAddressCap,
  MAX_PLAYERS_PER_ROOM, MAX_ROOMS,
} from './rooms';
import { createSocketEventLimiter } from './rateLimit';
import { safeOn, getClientAddress, type OnlineServer, type SocketContext } from './socketContext';
import { createRoomJoinAdmission, type RoomJoinAdmission } from './roomJoinAdmission';
import { assignPlayerColor } from './playerColor';
import { JOIN_ADMISSION_WINDOW_MS, ONLINE_PROTOCOL_VERSION, isSeatReceipt, type SeatReceipt } from '../src/utils/onlineProtocol';

const JOIN_ROOM_LIMIT = { windowMs: JOIN_ADMISSION_WINDOW_MS, max: 10 };
const JOIN_RECONNECT_HEADROOM = 20;
const ROOM_JOIN_LIMIT_PER_ADDRESS_AND_ROOM = MAX_PLAYERS_PER_ROOM + JOIN_RECONNECT_HEADROOM;
const JOIN_ROOM_WINDOWS_PER_ADDRESS = 2;
const DEFAULT_JOIN_LIMIT_PER_ADDRESS = ROOM_JOIN_LIMIT_PER_ADDRESS_AND_ROOM * JOIN_ROOM_WINDOWS_PER_ADDRESS;
const joinAdmissionByServer = new WeakMap<OnlineServer, RoomJoinAdmission>();

const joinAdmissionFor = (io: OnlineServer): RoomJoinAdmission => {
  const existing = joinAdmissionByServer.get(io);
  if (existing) return existing;
  const admission = createRoomJoinAdmission({
    windowMs: JOIN_ROOM_LIMIT.windowMs,
    // Read after dotenv and startup validation, once per server.
    maxPerAddressRoom: Number(process.env.MAX_ROOM_JOIN_ATTEMPTS_PER_ADDRESS_ROOM || ROOM_JOIN_LIMIT_PER_ADDRESS_AND_ROOM),
    maxPerAddress: Number(process.env.MAX_ROOM_JOIN_ATTEMPTS_PER_ADDRESS || DEFAULT_JOIN_LIMIT_PER_ADDRESS),
  });
  joinAdmissionByServer.set(io, admission);
  return admission;
};
const RELEASE_SEAT_LIMIT = { windowMs: 10_000, max: 10 };
const SEAT_TOKEN_UUID_VERSION = 4;
// Streaks decorate a seat but do not decide whether a player may reclaim it.
// A slow statistics read therefore gets this bounded opportunity to finish
// after it has reserved an eligible disconnected seat.
export const JOIN_STATS_WAIT_MS = 5_000;

interface RejoinReservation {
  room: Room;
  roomId: string;
  deviceId: string;
  socketId: string;
  originalSocketId: string;
  generation: number;
  timer: ReturnType<typeof setTimeout> | null;
  timerNonce: number | null;
  deadlineElapsed: boolean;
}

interface DisconnectTimerMetadata {
  nonce: number;
}

// Reservations and timer metadata are lifecycle bookkeeping, not room state:
// they must never be broadcast or accepted in a client snapshot. Weak ownership
// lets a deleted room and any stale timer closure become collectible together.
const rejoinReservations = new WeakMap<Room, Map<string, RejoinReservation>>();
const disconnectTimerMetadata = new WeakMap<Room, Map<string, DisconnectTimerMetadata>>();
// Socket/protocol bookkeeping only: never send a release receipt in a roster,
// snapshot or gameState broadcast. Entries are bounded by a room's players.
const seatTokens = new WeakMap<Room, Map<string, string>>();
function commitSeatToken(room: Room, deviceId: string, proposed: string | undefined) {
  const tokens = seatTokens.get(room) ?? new Map<string, string>();
  for (const device of tokens.keys()) {
    if (!room.state.players.some(player => player.deviceId === device)) tokens.delete(device);
  }
  // A v2 client that does not offer receipts still takes ownership, making
  // any previous receipt obsolete. An accepted join never reuses its current
  // token, even on the same connection.
  if (!proposed) {
    tokens.delete(deviceId);
    return {};
  }
  const seatToken = tokens.get(deviceId) === proposed ? uuidv4() : proposed;
  tokens.set(deviceId, seatToken);
  seatTokens.set(room, tokens);
  return { seatToken };
}

let nextDisconnectTimerNonce = 0;

const reservationsFor = (room: Room): Map<string, RejoinReservation> => {
  let reservations = rejoinReservations.get(room);
  if (!reservations) {
    reservations = new Map();
    rejoinReservations.set(room, reservations);
  }
  return reservations;
};

const timerMetadataFor = (room: Room): Map<string, DisconnectTimerMetadata> => {
  let metadata = disconnectTimerMetadata.get(room);
  if (!metadata) {
    metadata = new Map();
    disconnectTimerMetadata.set(room, metadata);
  }
  return metadata;
};

/**
 * Why a joinRoom was refused, as a stable identifier rather than prose.
 *
 * The `error` sentences below are written here, in English, and the lobby used
 * to render them straight into its error box — so a German UI was told
 * "Username already exists in this room". These codes are what the client
 * translates (see JOIN_ERROR_KEYS in src/utils/joinErrors.ts, shared by the
 * lobby's error box, the restore-session popup and the auto-reconnect
 * handler); the prose rides along
 * unchanged as the fallback for a client that does not know a given code.
 * Renaming one is a breaking change for every deployed client — add, don't
 * rename.
 *
 * A runtime array with the union derived from it, rather than a bare type: a
 * type alone is erased at build time, so nothing could check that the client's
 * key table still covers every code — a fifteenth refusal added here
 * would ship untranslated in silence. `as const` keeps the union exactly as
 * narrow as the hand-written one was; the equality is asserted in
 * src/locales/translations.test.ts.
 */
export const JOIN_REFUSAL_CODES = [
  'rate_limited',
  'invalid_payload',
  'invalid_room',
  'invalid_device',
  'invalid_name',
  'disconnected',
  'device_in_other_room',
  'already_seated',
  'server_full',
  'name_taken',
  'game_running',
  'room_full',
  'too_many_rooms',
  'room-gone',
  'rejoin_pending',
  'client_update_required',
] as const;

type JoinRefusal = typeof JOIN_REFUSAL_CODES[number];

const refuse = (
  callback: (result: { success: boolean; error?: string; code?: JoinRefusal }) => void,
  code: JoinRefusal,
  error: string,
): void => callback({ success: false, code, error });

/**
 * Taking a seat and giving it up: joining, leaving, dropping off.
 *
 * These three share handlePlayerLeave, which is why they are one module —
 * joining a different room has to vacate the old seat by exactly the same
 * route an explicit leave does.
 */
export const registerRoomHandlers = ({ io, socket, session }: SocketContext): void => {
  const joinRoomLimiter = createSocketEventLimiter(JOIN_ROOM_LIMIT);
  const joinAdmission = joinAdmissionFor(io);
  const clientAddress = getClientAddress(socket);
  // A join waits for the two device-statistics reads below. While it is
  // waiting, the socket may leave, disconnect, or start a newer join. The
  // continuation must then become a no-op rather than seating a ghost or
  // overwriting the newer session.
  let joinGeneration = 0;
  let ownedReservation: RejoinReservation | null = null;
  let joiningSeat: SeatReceipt | null = null;

  const clearDisconnectTimer = (room: Room, deviceId: string): void => {
    const timer = room.disconnectTimers[deviceId];
    if (timer) clearTimeout(timer);
    delete room.disconnectTimers[deviceId];
    timerMetadataFor(room).delete(deviceId);
  };

  const removeDisconnectedSeat = (roomId: string, room: Room, index: number): void => {
    clearDisconnectTimer(room, room.state.players[index].deviceId);
    room.state.players.splice(index, 1);
    handleActivePlayerRemoved(room, index);
    if (room.state.players.length === 0 || isAbandonedRoom(room)) {
      deleteRoom(roomId);
      return;
    }
    promoteHostAfterLoss(room);
    const aborted = abortGameIfLowPlayers(io, room, roomId);
    if (!aborted) startServerTurnTimer(io, roomId);
    emitRoomState(io, roomId);
  };

  const expireDisconnectedSeat = (
    roomId: string,
    room: Room,
    deviceId: string,
    timer: ReturnType<typeof setTimeout>,
    timerNonce: number,
  ): void => {
    if (rooms[roomId] !== room || room.disconnectTimers[deviceId] !== timer ||
        timerMetadataFor(room).get(deviceId)?.nonce !== timerNonce) return;

    const index = room.state.players.findIndex(player => player.deviceId === deviceId);
    if (index === -1) clearDisconnectTimer(room, deviceId);
    else removeDisconnectedSeat(roomId, room, index);
  };

  const releaseReservation = (reservation: RejoinReservation | null): void => {
    if (!reservation) return;
    const reservations = reservationsFor(reservation.room);
    if (reservations.get(reservation.deviceId) !== reservation) return;
    reservations.delete(reservation.deviceId);
    if (ownedReservation === reservation) ownedReservation = null;

    // The original timer already reached its deadline while this request was
    // waiting for optional metadata. Its expiration was deferred solely for
    // this reservation, so releasing it now must complete the ordinary removal
    // rather than grant another reconnect window.
    if (reservation.deadlineElapsed && reservation.timer && reservation.timerNonce !== null) {
      expireDisconnectedSeat(
        reservation.roomId,
        reservation.room,
        reservation.deviceId,
        reservation.timer,
        reservation.timerNonce,
      );
    }
  };

  const reserveDisconnectedSeat = (
    room: Room,
    roomId: string,
    player: ServerPlayer,
    generation: number,
  ): RejoinReservation | null => {
    const reservations = reservationsFor(room);
    if (reservations.has(player.deviceId)) return null;
    const timer = room.disconnectTimers[player.deviceId] ?? null;
    const reservation: RejoinReservation = {
      room,
      roomId,
      deviceId: player.deviceId,
      socketId: socket.id,
      originalSocketId: player.socketId,
      generation,
      timer,
      timerNonce: timer ? timerMetadataFor(room).get(player.deviceId)?.nonce ?? null : null,
      deadlineElapsed: false,
    };
    reservations.set(player.deviceId, reservation);
    ownedReservation = reservation;
    return reservation;
  };

  const reservationIsCurrent = (reservation: RejoinReservation | null): reservation is RejoinReservation =>
    reservation !== null && reservationsFor(reservation.room).get(reservation.deviceId) === reservation &&
    reservation.socketId === socket.id && reservation.generation === joinGeneration;

  const handlePlayerLeave = (isExplicitLeave = false, invalidatePendingJoin = true): void => {
    if (invalidatePendingJoin) {
      joinGeneration++;
      joiningSeat = null;
      releaseReservation(ownedReservation);
    }
    const currentRoom = session.roomId;
    if (!currentRoom || !rooms[currentRoom]) return;
    const room = rooms[currentRoom];
    const playerIndex = room.state.players.findIndex(p => p.socketId === socket.id);

    if (playerIndex === -1) return;
    const player = room.state.players[playerIndex];

    if (isExplicitLeave) {
      room.state.players.splice(playerIndex, 1);
      handleActivePlayerRemoved(room, playerIndex);

      clearDisconnectTimer(room, player.deviceId);

      if (room.state.players.length === 0) {
        deleteRoom(currentRoom);
        return;
      } else if (room.host === socket.id) {
        const nextHost = room.state.players.find(p => !p.disconnected);
        if (!nextHost) {
          // Intended policy: a host who EXPLICITLY leaves while no other
          // player is connected tears the room down immediately — even if
          // disconnected players still have reconnect timers pending. This
          // deliberately differs from a host DISCONNECT (the timeout path
          // below keeps the room alive so the others can reconnect into
          // it): leaving is a conscious act of abandoning the room, not an
          // accident to recover from. The 'kicked' emits are best-effort
          // (the targets are disconnected, so usually no-ops) and
          // deleteRoom cancels the pending timers.
          for (const p of room.state.players) {
            io.to(p.socketId).emit('kicked');
          }
          deleteRoom(currentRoom);
          return;
        }
        room.host = nextHost.socketId;
      } else if (isAbandonedRoom(room)) {
        // All remaining players are disconnected with no reconnect timers
        // (e.g. reconnectTimeout=0). The room would never be cleaned up otherwise.
        deleteRoom(currentRoom);
        return;
      }
      {
        const aborted = abortGameIfLowPlayers(io, room, currentRoom);
        if (!aborted) startServerTurnTimer(io, currentRoom);
      }
      emitRoomState(io, currentRoom);
    } else {
      player.disconnected = true;

      const timeoutSecs = room.state.reconnectTimeout ?? DEFAULT_RECONNECT_TIMEOUT;
      // With the kick timer disabled no timer is armed, so the seat is never
      // freed automatically and the failover the timeout path does below never
      // runs — a host who drops would leave the room owned by a dead socket,
      // with nobody able to change config, kick the ghost, restart or submit
      // the game's stats, and no timer to recover it either. Decided BEFORE
      // the broadcast so clients learn the disconnect and the new owner from
      // one pair of events. Deliberately not done for a non-zero timeout: a
      // host who merely blinked gets their reconnect window first.
      if (timeoutSecs === 0 && !room.state.players.every(p => p.disconnected)) {
        promoteHostAfterLoss(room);
      }

      emitRoomState(io, currentRoom);
      io.to(roomChannel(currentRoom)).emit('playerDisconnected', session.username);

      if (timeoutSecs === 0) {
        if (room.state.players.every(p => p.disconnected)) {
          deleteRoom(currentRoom);
        }
        return;
      }

      const roomIdSnapshot = currentRoom;

      const disconnectMs = scaledTimerMs(timeoutSecs);
      const timerNonce = ++nextDisconnectTimerNonce;
      let timer!: ReturnType<typeof setTimeout>;
      timer = setTimeout(() => {
        // Same backstop advanceTurnOnTimeout carries, for the same reason:
        // this runs off a bare setTimeout with no caller to catch a throw, so
        // an exception here would end the process (every room, every player)
        // rather than just this one seat's cleanup. safeOn covers the socket
        // listeners; a timer callback has to guard itself.
        try {
          const r = rooms[roomIdSnapshot];
          if (!r || r.disconnectTimers[player.deviceId] !== timer ||
              timerMetadataFor(r).get(player.deviceId)?.nonce !== timerNonce) return;
          const reservation = reservationsFor(r).get(player.deviceId);
          if (reservation) {
            // The caller crossed the server boundary before the deadline. Keep
            // the deadline (and its timer identity) but defer removal until the
            // bounded metadata wait either completes or is abandoned.
            reservation.deadlineElapsed = true;
            return;
          }
          expireDisconnectedSeat(roomIdSnapshot, r, player.deviceId, timer, timerNonce);
        } catch (err) {
          console.error(`[disconnectTimer] Failed to remove a timed-out player from room ${roomIdSnapshot}:`, err);
        }
      }, disconnectMs);
      room.disconnectTimers[player.deviceId] = timer;
      timerMetadataFor(room).set(player.deviceId, { nonce: timerNonce });
    }
  };

  safeOn(socket, 'joinRoom', async (
    payload: { roomId?: string; name?: string; deviceId?: string; color?: string; initialConfig?: Record<string, unknown>; isReconnect?: boolean; seatToken?: unknown; originSocketId?: unknown } | null | undefined,
    callback: (result: { success: boolean; isHost?: boolean; socketId?: string; error?: string; code?: JoinRefusal; name?: string; roomId?: string; seatToken?: string }) => void
  ) => {
    // A heartbeat-expired client may replay its locally buffered event on a
    // replacement connection before the app's reconnect callback runs. Reject
    // that old admission before it can supersede a new in-flight join.
    if (typeof callback === 'function' && socket.handshake.auth?.protocolVersion === ONLINE_PROTOCOL_VERSION &&
        payload && typeof payload === 'object' &&
        (payload.seatToken !== undefined || payload.originSocketId !== undefined) &&
        payload.originSocketId !== socket.id) {
      return refuse(callback, 'disconnected', 'Disconnected');
    }
    const generation = ++joinGeneration;
    joiningSeat = null;
    // A newer request from this socket supersedes any rejoin that was holding
    // a disconnected seat while its optional statistics lookup ran.
    releaseReservation(ownedReservation);
    // Reject malformed payloads before any field is used. Without these guards a
    // client that omits the ack callback or sends a non-string name crashes the
    // handler (e.g. name.toLowerCase() throws), which can take down the server.
    if (typeof callback !== 'function') return;
    if (socket.handshake.auth?.protocolVersion !== ONLINE_PROTOCOL_VERSION) {
      return refuse(callback, 'client_update_required', 'A game update is required. Refresh this page and rejoin.');
    }
    if (!joinRoomLimiter()) return refuse(callback, 'rate_limited', 'Too many requests');
    const claimRoomAttempt = joinAdmission.tryBegin(clientAddress);
    if (!claimRoomAttempt) return refuse(callback, 'rate_limited', 'Too many requests');
    if (!payload || typeof payload !== 'object') {
      return refuse(callback, 'invalid_payload', 'Invalid payload');
    }
    const { roomId: rawRoomId, name: rawName, deviceId, color, initialConfig, isReconnect } = payload;
    if (typeof rawRoomId !== 'string') {
      return refuse(callback, 'invalid_room', 'Invalid room');
    }
    // Normalized (trim + upper-case) BEFORE the length check, so a code that
    // only exceeds MAX_ROOM_ID_LENGTH because of padding a copy-paste left
    // behind is still accepted — and so "abc" and "ABC" always resolve to the
    // same room from here on. Every use of `roomId` below is this canonical
    // form; nothing in this handler ever looks up `rooms` by the raw value.
    const roomId = normalizeRoomId(rawRoomId);
    if (roomId.length === 0 || roomId.length > MAX_ROOM_ID_LENGTH) {
      return refuse(callback, 'invalid_room', 'Invalid room');
    }
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > MAX_DEVICE_ID_LENGTH) {
      return refuse(callback, 'invalid_device', 'Invalid device');
    }
    if (typeof rawName !== 'string') {
      return refuse(callback, 'invalid_name', 'Invalid name');
    }
    let name = rawName.trim();
    if (name.length === 0 || name.length > MAX_PLAYER_NAME_LENGTH) {
      return refuse(callback, 'invalid_name', 'Invalid name');
    }

    // A new room is a creation, governed by the caller budget and creation
    // caps. Do not allocate a room counter for a name that may never exist.
    const roomBeforeStats = rooms[roomId];
    // Report a vanished reconnect target before considering seats elsewhere:
    // this recovery cannot succeed, and needs neither a roster scan nor stats.
    if (!roomBeforeStats && isReconnect === true) {
      return refuse(callback, 'room-gone', 'This game no longer exists on the server.');
    }
    if (roomBeforeStats && !claimRoomAttempt(roomId)) return refuse(callback, 'rate_limited', 'Too many requests');
    const otherRoomId = Object.keys(rooms).find(id =>
      id !== roomId && id !== session.roomId &&
      rooms[id].state.players.some(player => player.deviceId === deviceId)
    );
    if (otherRoomId) {
      return refuse(callback, 'device_in_other_room', 'This device is already in another room. Leave it before joining a new one.');
    }

    const disconnectedSeat = roomBeforeStats?.state.players.find(player =>
      player.deviceId === deviceId && player.disconnected
    );
    const reservation = disconnectedSeat && roomBeforeStats
      ? reserveDisconnectedSeat(roomBeforeStats, roomId, disconnectedSeat, generation)
      : null;
    if (disconnectedSeat && !reservation) {
      return refuse(callback, 'rejoin_pending', 'This player is already reconnecting. Please try again shortly.');
    }

    const { seatToken } = payload;
    const proposed = typeof seatToken === 'string' && validUuid(seatToken) && uuidVersion(seatToken) === SEAT_TOKEN_UUID_VERSION
      ? seatToken : undefined;
    if (proposed) joiningSeat = { roomId, deviceId, seatToken: proposed };

    // Streaks are optional display metadata. A matching disconnected seat is
    // reserved above before this await, so a request received inside its grace
    // window cannot be removed merely because SQLite is slow.
    let winStreak = 0;
    let winStreakClassic = 0;
    let statsTimeout: ReturnType<typeof setTimeout> | null = null;
    const statsResult = await Promise.race([
      Promise.all([
        getDeviceStats(deviceId, 'normalized'),
        getDeviceStats(deviceId, 'classic'),
      ]).then(
        ([normalizedStats, classicStats]) => ({ kind: 'stats' as const, normalizedStats, classicStats }),
        (err: unknown) => ({ kind: 'error' as const, err }),
      ),
      new Promise<{ kind: 'timeout' }>(resolve => {
        statsTimeout = setTimeout(() => resolve({ kind: 'timeout' }), JOIN_STATS_WAIT_MS);
      }),
    ]);
    if (statsTimeout !== null) clearTimeout(statsTimeout);
    if (statsResult.kind === 'stats') {
      const { normalizedStats, classicStats } = statsResult;
      winStreak = normalizedStats?.currentWinStreak ?? 0;
      winStreakClassic = classicStats?.currentWinStreak ?? 0;
    } else if (statsResult.kind === 'error') {
      console.error('[joinRoom] getDeviceStats error:', statsResult.err);
    } else {
      console.error('[joinRoom] getDeviceStats timed out');
    }

    // A leave, disconnect, or newer join may have happened while the stats
    // reads were pending. A stale continuation must not mutate membership or
    // session state. The callback still receives a terminal answer so callers
    // awaiting this attempt cannot hang; this path predates any translated
    // refusal code, so keep the message as the fallback.
    if (generation !== joinGeneration) {
      releaseReservation(reservation);
      return callback({ success: false, error: 'Join attempt superseded' });
    }

    joiningSeat = null;

    // The await above is also the one window in which this socket can die
    // mid-handler — and its 'disconnect' event cleans up nothing: a fresh
    // join has no session.roomId yet, and a rejoin's seat still carries the
    // OLD socketId. Everything below would then seat a dead socket marked
    // connected: an undeletable ghost room per scripted join-and-close, or a
    // phantom seat whose pending reconnect timer gets cancelled right here.
    // Nothing after this point awaits, so one re-check closes the window.
    if (!socket.connected) {
      releaseReservation(reservation);
      return refuse(callback, 'disconnected', 'Disconnected');
    }

    if (reservation && !reservationIsCurrent(reservation)) {
      return callback({ success: false, error: 'Join attempt superseded' });
    }

    // A reconnect never creates a room. It may have existed when this request
    // reserved its disconnected seat and then been deleted while the optional
    // stats reads were in flight; an unrelated new room could even reuse the
    // same id. In either case, do not let the delayed continuation seat the
    // player somewhere other than the game it asked to recover.
    if ((reservation && rooms[roomId] !== reservation.room) || (isReconnect === true && !rooms[roomId])) {
      releaseReservation(reservation);
      return refuse(callback, 'room-gone', 'This game no longer exists on the server.');
    }

    // Another caller may have created this table during the stats read.
    // Charge a now-existing room before touching either room's membership.
    if (!roomBeforeStats && rooms[roomId] && !claimRoomAttempt(roomId)) {
      return refuse(callback, 'rate_limited', 'Too many requests');
    }

    // A socket may only be an active member of one room at a time. Without this,
    // joining a second, different room without leaving the first leaves a ghost
    // player entry behind forever (the session's room is just overwritten below) —
    // an unbounded way to accumulate abandoned rooms.
    if (session.roomId && session.roomId !== roomId) {
      socket.leave(roomChannel(session.roomId));
      // handlePlayerLeave reads the room off the session itself
      // (emitRoomState, delete rooms[...], etc.) — clear it only AFTER.
      handlePlayerLeave(true, false);
      session.roomId = null;
      session.username = null;
    }

    // Another socket can seat this device while the optional statistics reads
    // are pending. Recheck the live registry after releasing this socket's old
    // seat and before creating or joining the target room.
    const conflictingRoomId = Object.keys(rooms).find(id =>
      id !== roomId && rooms[id].state.players.some(player => player.deviceId === deviceId)
    );
    if (conflictingRoomId) {
      releaseReservation(reservation);
      return refuse(callback, 'device_in_other_room', 'This device is already in another room. Leave it before joining a new one.');
    }

    if (!rooms[roomId]) {
      // Refuse to CREATE past the cap — joins and reconnects into existing
      // rooms are unaffected (they don't grow the room count). See MAX_ROOMS
      // in rooms.ts for why the count must be bounded.
      if (Object.keys(rooms).length >= MAX_ROOMS) {
        return refuse(callback, 'server_full', 'Server is full. Try again later.');
      }
      // ...and refuse to let ONE address take an unbounded share of that cap.
      // The one-room-per-device rule above cannot do this: deviceId is chosen
      // by the client. See MAX_ROOMS_PER_ADDRESS in rooms.ts for the hold that
      // makes the difference matter.
      if (isAtRoomAddressCap(clientAddress)) {
        return refuse(callback, 'too_many_rooms', 'Too many rooms are already open from your connection. Close one before creating another.');
      }
      rooms[roomId] = createRoom(socket.id, clientAddress);

      if (initialConfig && typeof initialConfig === 'object') {
        applyValidatedConfig(rooms[roomId].state, initialConfig);
      }
    }

    const room = rooms[roomId];

    // Seat identity in this room is the SOCKET, not the device — a separate
    // rule from the one-room-per-device check above (which excludes this room)
    // and from the deviceId lookup below. Without it, one socket emitting
    // joinRoom twice for the same room under two deviceIds takes two seats:
    // handlePlayerLeave and kickPlayer both find a seat by socketId with
    // findIndex, so they only ever free the first, leaving a seat that is
    // marked connected forever — the room can then never empty out (and so
    // never be deleted), and promoteHostAfterLoss can hand it to that dead
    // socket. The seat belonging to THIS deviceId is excluded: replacing its
    // socketId is exactly the reconnect/rejoin path below.
    const seatHeldByThisSocket = room.state.players.find(
      p => p.socketId === socket.id && p.deviceId !== deviceId
    );
    if (seatHeldByThisSocket) {
      releaseReservation(reservation);
      return refuse(callback, 'already_seated', 'This connection already has a seat in this room.');
    }

    const existingPlayer = room.state.players.find(p => p.deviceId === deviceId);
    // Commits and undo clone the roster. Match the reserved connection and
    // deadline, rather than the old player object, while refusing a seat that
    // was removed or taken over during the await.
    if (reservation && (!reservationIsCurrent(reservation) || !existingPlayer?.disconnected ||
        existingPlayer.socketId !== reservation.originalSocketId ||
        (room.disconnectTimers[deviceId] ?? null) !== reservation.timer ||
        (timerMetadataFor(room).get(deviceId)?.nonce ?? null) !== reservation.timerNonce)) {
      releaseReservation(reservation);
      return callback({ success: false, error: 'Join attempt superseded' });
    }
    if (existingPlayer) {
      existingPlayer.winStreak = winStreak;
      existingPlayer.winStreakClassic = winStreakClassic;
      if (room.state.status === 'lobby') {
        // Disconnected players keep their name reserved too (same rule as the
        // fresh-join path below) — otherwise a rejoining device could rename
        // itself to a disconnected player's name, and the room would hold two
        // identical names once that player reconnects. Names are the identity
        // key for pushState merging, so duplicates corrupt scores and stats.
        const nameTakenByOther = room.state.players.some(
          p => p.deviceId !== deviceId && p.name.toLowerCase() === name.toLowerCase()
        );
        if (nameTakenByOther) {
          releaseReservation(reservation);
          return refuse(callback, 'name_taken', 'Username already exists in this room');
        }
        existingPlayer.name = name;
      } else {
        // Renames are only honored in the lobby. Mid-game, other clients'
        // in-flight pushStates still carry the old name (failing the player
        // merge until the next broadcast) and chartNames would go stale — so
        // the rejoin keeps the seat's existing name, returned via the ack so
        // the client adopts it instead of keeping a mismatched myName.
        name = existingPlayer.name;
      }
      // A same-device takeover (second tab, reopened app) supersedes the old
      // socket — remove it from the Socket.IO room like kickPlayer does, or
      // the abandoned tab keeps receiving every broadcast forever; if this
      // roomId is later deleted and reused by strangers, that tab would
      // silently stream THEIR room state too.
      if (existingPlayer.socketId && existingPlayer.socketId !== socket.id) {
        // Tell it first. Leaving the channel silently left the orphan holding
        // roomId, myName, isHost and a full roster on a socket that still
        // looks healthy — so every event it sent hit a silent early return
        // (isHost || isActivePlayer, the seat lookups, endGameStats). The user
        // could open the dice panel, roll and commit turns into a void while
        // the server's turn timer ran out on the seat they thought they were
        // playing. Its own event rather than 'kicked': the teardown is the
        // same, but nobody kicked them.
        io.to(existingPlayer.socketId).emit('seatTakenOver');
        io.sockets.sockets.get(existingPlayer.socketId)?.leave(roomChannel(roomId));
      }
      if (room.host === existingPlayer.socketId) room.host = socket.id;
      existingPlayer.socketId = socket.id;
      existingPlayer.disconnected = false;

      if (reservation) reservationsFor(room).delete(deviceId);
      if (ownedReservation === reservation) ownedReservation = null;
      clearDisconnectTimer(room, deviceId);

      // The other half of the host failover, and the only half that can close
      // its worst case: a draining reconnect timer can find NOBODY connected
      // to promote to, and once every seat is offline no further server event
      // ever revisits the room — so the first client back has to be able to
      // pick it up. The guard is the same one promoteHostAfterLoss applies
      // everywhere else, so an ordinary rejoin under a live host changes
      // nothing, and a host who merely blinked keeps their room. Runs before
      // the ack below, which reports isHost.
      promoteHostAfterLoss(room);

      socket.join(roomChannel(roomId));
      session.roomId = roomId;
      session.username = name;
      callback({ success: true, isHost: room.host === socket.id, socketId: socket.id, name, roomId, ...commitSeatToken(room, deviceId, proposed) });
      emitRoomState(io, roomId);
      return;
    }

    if (room.state.status !== 'lobby') {
      return refuse(callback, 'game_running', 'Game is already running. You cannot join mid-game.');
    }

    if (room.state.players.length >= MAX_PLAYERS_PER_ROOM) {
      return refuse(callback, 'room_full', 'Room is full');
    }

    const nameConflict = room.state.players.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (nameConflict) {
      // The conflicting player is still holding the name so they can reconnect —
      // let the host know in case they'd rather kick the ghost and free it up.
      if (nameConflict.disconnected) {
        io.to(room.host).emit('nameConflictWithDisconnected', nameConflict.name);
      }
      return refuse(callback, 'name_taken', 'Username already exists in this room');
    }

    session.roomId = roomId;
    session.username = name;

    const newPlayer: ServerPlayer = {
      id: uuidv4(),
      name,
      deviceId,
      socketId: socket.id,
      ...zeroedPlayerStats(),
      position: 0,
      color: assignPlayerColor(color, room.state.players.map(p => p.color)),
      disconnected: false,
      winStreak,
      winStreakClassic,
    };
    room.state.players.push(newPlayer);
    // The same repair the rejoin branch above runs, and for the same reason —
    // it used to live there ALONE, which missed the commonest way back into an
    // abandoned room. A room whose host seat drained is still a lobby in the
    // room list, so the next person through the door is usually someone who
    // has never been in it; without this they joined a room owned by a dead
    // socket, unable to change config, kick a ghost or start the game until
    // the last reconnect window ran out. Runs after the push, so this player
    // is a candidate, and before the ack below, which reports isHost.
    promoteHostAfterLoss(room);
    // Joined only now that the player is already in room.state.players — a
    // socket must never be in the Socket.IO room while absent from the
    // roster, or a concurrent broadcast (e.g. another player's pushState)
    // would reach it showing a player list that doesn't include itself.
    socket.join(roomChannel(roomId));

    callback({ success: true, isHost: room.host === socket.id, socketId: socket.id, name, roomId, ...commitSeatToken(room, deviceId, proposed) });
    emitRoomState(io, roomId);
  });

  const releaseLimiter = createSocketEventLimiter(RELEASE_SEAT_LIMIT);
  safeOn(socket, 'releaseSeat', (receipt, ack) => {
    if (typeof ack !== 'function') return;
    if (!isSeatReceipt(receipt) || socket.handshake.auth?.protocolVersion !== ONLINE_PROTOCOL_VERSION) return ack(false);
    // Normalized like every other handler's: a raw id would miss the room and
    // be acknowledged as already released while the seat stays taken.
    const roomId = normalizeRoomId(receipt.roomId);

    const cancelsOwnJoin = joiningSeat?.roomId === roomId && joiningSeat.deviceId === receipt.deviceId &&
      joiningSeat.seatToken === receipt.seatToken;
    if (cancelsOwnJoin) {
      joinGeneration++;
      joiningSeat = null;
      releaseReservation(ownedReservation);
    }
    const room = rooms[roomId];
    const index = room && seatTokens.get(room)?.get(receipt.deviceId) === receipt.seatToken
      ? room.state.players.findIndex(p => p.deviceId === receipt.deviceId) : -1;
    const player = room?.state.players[index];
    if (player && !player.disconnected && player.socketId === socket.id && session.roomId === roomId) {
      // This exact admission can be given up only once. Replays are cleanup;
      // queued historical work must not strand the player's current seat.
      socket.leave(roomChannel(roomId));
      handlePlayerLeave(true, false);
      session.roomId = null;
      session.username = null;
      return ack(true);
    }

    // Canceling this socket's exact pending admission is also one-shot.
    // Removing a disconnected seat, even after cancellation, is still
    // detached cleanup and must spend its normal release budget.
    if (!(cancelsOwnJoin && !player) && !releaseLimiter()) return ack(false);
    if (!room || !player) {
      // Origin and release share Socket.IO ordering on the owning connection.
      // A cleanup connection can arrive before the join it is abandoning:
      // absence is not definitive until the origin cannot deliver it anymore.
      const origin = receipt.originSocketId;
      return ack(!origin || origin === socket.id || !io.sockets.sockets.get(origin)?.connected);
    }
    // Never evict another connection's live seat or preempt a newer rejoin.
    if (!player.disconnected || reservationsFor(room).has(receipt.deviceId)) return ack(false);
    removeDisconnectedSeat(roomId, room, index);
    ack(true);
  });

  safeOn(socket, 'leaveRoom', () => {
    if (session.roomId) socket.leave(roomChannel(session.roomId));
    handlePlayerLeave(true);
    session.roomId = null;
    session.username = null;
  });

  safeOn(socket, 'disconnect', () => {
    handlePlayerLeave(false);
  });
};
