import { randomUUID } from 'node:crypto';
import { buildDeck, getLeaders, noUndoableTurn } from '../src/utils/coreGameEngine';
import { getEffectiveTurnDuration } from '../src/utils/turnDuration';
import { appendRoundChartPoint } from '../src/utils/turnResultPatch';
import {
  DEFAULT_INITIAL_CARDS, DEFAULT_WINNING_SCORE, DEFAULT_TURN_DURATION, DEFAULT_RECONNECT_TIMEOUT,
  DEFAULT_RULESET, MAX_PLAYERS_PER_ROOM,
} from '../src/utils/configValidation';
import { MS_PER_SECOND } from '../src/utils/time';
import { deckComposition } from '../src/utils/onlineDeck';
import { MAX_CHART_POINTS } from '../src/utils/configValidation';
import { envLimitOr } from './envLimits';
import { updateDeviceStats } from './database';
import { pendingDeviceStatsWrite, writeDeviceStatsOnce } from './statsWriteCoordinator';
import { buildDeviceStatsPayload } from '../src/utils/statsPayloads';
import { MAX_CHAIN_CARDS, PUBLIC_GAME_STATE_KEYS, type AssertNever, type CardType, type Player, type SyncedGameStateKey } from '../src/types';
import { statsModeFor, type Room, type RoomState, type ServerPlayer, type TurnTimerState } from './roomTypes';
import type { OnlineServer, OnlineServerSocket } from './socketContext';

// Null-prototype, not `{}`: every key here is a client-supplied roomId, and
// joinRoom validates it only as a non-empty string within a length bound. On a
// plain object literal an id naming an Object.prototype member ('__proto__',
// 'constructor', 'toString', …) reads back as the INHERITED value, so
// `!rooms[roomId]` says the room exists, nothing is created, and the handler
// then works with Object.prototype. Object.create(null) makes every key an own
// property, which is what every `rooms[id]` / `delete rooms[id]` /
// `Object.keys(rooms)` call site already assumes.
export const rooms: Record<string, Room> = Object.create(null) as Record<string, Room>;

// Reorder and drag-to-choose-colour can both publish a full snapshot to the
// same lobby. Cap those publishes together, across all seats, with one trailing
// snapshot of the latest state. Join/leave/gameplay broadcasts stay immediate.
export const LOBBY_ROSTER_INTERVAL_MS = 125;
type LobbyRosterBroadcast = { nextAt: number; timer: ReturnType<typeof setTimeout> | null };
const lobbyRosterBroadcasts = new WeakMap<Room, LobbyRosterBroadcast>();

const cancelLobbyRosterBroadcast = (room: Room): void => {
  const budget = lobbyRosterBroadcasts.get(room);
  if (budget?.timer == null) return;
  clearTimeout(budget.timer);
  budget.timer = null;
};

/**
 * The Socket.IO channel a room broadcasts on — never the bare roomId.
 *
 * socket.io auto-joins every socket to a room named its own id (`this.join
 * (this.id)` in Socket._onconnect), so Socket.IO room names and socket ids are
 * ONE namespace. joinRoom validates roomId only as a 1-100 char string, and
 * sanitizePlayerForBroadcast strips only deviceId — so `players[].socketId`
 * rides every gameState and any co-member can read a victim's id. Broadcasting
 * on the bare id then lets that member join a "room" named after the victim's
 * socket from a second connection and have every io.to(...) send for it
 * delivered straight into the victim's client, which applies a gameState
 * wholesale (GAME_STATE_SYNC_KEYS in src/store/socketSlice.ts): foreign roster,
 * status, currentPlayerIndex, and an isHost flip. The reverse collision is the
 * same bug from the other side — io.to(someSocketId).emit('kicked') would reach
 * every member of a room that happens to be named that id.
 *
 * The prefix cannot occur in a socket id (socket.io ids are base64url — no
 * colon), so one helper on both sides keeps the namespaces disjoint by
 * construction. Only the wire channel is prefixed: the `rooms` map key, every
 * `session.roomId`, and every client-facing payload stay the bare roomId.
 */
export const roomChannel = (roomId: string): string => `room:${roomId}`;

// Re-exported (not redefined) so joinRoom and this file's own tests keep
// importing it from here — the real definition moved to
// src/utils/configValidation.ts, which server/sanitize.ts can import without
// dragging this module's graph into server/api.ts.
export { MAX_PLAYERS_PER_ROOM };

// Upper bound on concurrently existing rooms. joinRoom refuses to CREATE a
// room past this cap (joins and reconnects into existing rooms are
// unaffected). Without it, a scripted client cycling join → hard-disconnect
// leaves ghost rooms alive for up to reconnectTimeout seconds each, growing
// `rooms` — and the O(rooms) one-device-one-room scan every join pays —
// without bound. Far above any realistic concurrent-game count.
export const MAX_ROOMS = 500;

// Upper bound on rooms one client address may hold open at once.
//
// MAX_ROOMS bounds the total but said nothing about how many of those 500 a
// single client could take. The one-room-per-device rule in joinRoom is no
// help: deviceId is chosen by the client, so a scripted one just picks a fresh
// value per room. Create a room with reconnectTimeout at its 3600s maximum
// (joinRoom applies the joiner's initialConfig to the room it has just
// created), hard-disconnect, and the seat's reconnect timer holds the room for
// an hour — isAbandonedRoom refuses to free a room with a pending timer, and
// nothing sweeps. At the connection limiter's ~3/s that is every slot on the
// server in under three minutes, and every real player gets `server_full`
// until the timers drain.
//
// Deliberately generous: a whole office or school behind one NAT may run
// several concurrent games, and a deployment behind a reverse proxy that has
// not declared TRUST_PROXY=1 sees every client as the proxy's address. Env
// tunable for both of those, and for the test suites, whose rooms all arrive
// from 127.0.0.1 (see vite.config.ts test.env and playwright.config.ts).
export const MAX_ROOMS_PER_ADDRESS = 20;

const envMaxRoomsPerAddress = (): number =>
  envLimitOr(process.env.MAX_ROOMS_PER_ADDRESS, MAX_ROOMS_PER_ADDRESS);

/**
 * How many live rooms this address created.
 *
 * Counted off `rooms` on demand, for the same reason the one-room-per-device
 * check is: a separate tally would have to be decremented on every path that
 * removes a room (deleteRoom, the abandonment checks, a draining reconnect
 * timer), and the one that got missed would leak the cap shut. An empty
 * address is "not attributed" — a room seeded directly by a test — and counts
 * for nobody.
 */
export const countRoomsCreatedBy = (address: string): number =>
  address === '' ? 0 : Object.values(rooms).filter(r => r.createdBy === address).length;

export const isAtRoomAddressCap = (address: string): boolean =>
  countRoomsCreatedBy(address) >= envMaxRoomsPerAddress();

/**
 * "No turn seen yet" for the pushState turn-change tracking.
 *
 * The four fields are one answer to "which turn have we already scheduled a
 * deadline for", so they reset together: a leftover lastDeckSize or
 * restartsThisTurn would make the next pushState misjudge a fresh turn. Five
 * sites across three modules reset this, and each used to spell out all four
 * assignments.
 */
export const idleTurnTimerState = (): TurnTimerState => ({
  lastCard: null,
  lastPlayerIndex: null,
  lastDeckSize: null,
  restartsThisTurn: 0,
});

/**
 * Marks the room's CURRENT turn as the one already seen, so the next pushState
 * doesn't read it as new and hand out a fresh deadline. Call after the state
 * fields it reads (currentCard, currentPlayerIndex, cards) are settled.
 */
export const rememberCurrentTurn = (room: Room): void => {
  room.turnTimerState = {
    lastCard: room.state.currentCard,
    lastPlayerIndex: room.state.currentPlayerIndex,
    lastDeckSize: room.state.cards.length,
    restartsThisTurn: 0,
  };
};

// createdBy is the client address that created the room, for the per-address
// cap above. Defaults to '' — "not attributed" — so a room seeded directly by
// a test counts against nobody.
export const createRoom = (hostSocketId: string, createdBy = ''): Room => ({
  host: hostSocketId,
  createdBy,
  // The first broadcast this room makes is version 1 (emitRoomState bumps
  // before it sends), so nothing a client can apply ever carries 0.
  stateVersion: 0,
  gameplayToken: randomUUID(),
  acceptedDraw: null,
  finishedGameToken: null,
  gameActualStartTime: null,
  turnTimerState: null,
  // Null-prototype for the same reason `rooms` is: the keys are client-supplied
  // deviceIds. `timers['__proto__'] = setTimeout(...)` on a plain object hits
  // the prototype setter — the timer becomes the object's prototype, invisible
  // to the Object.keys/values that cancel it, so deleteRoom cannot stop it.
  disconnectTimers: Object.create(null) as Room['disconnectTimers'],
  turnExpireTimer: null,
  statsRecordedForGame: { devices: new Set(), global: false },
  // Matches the default config below. Recomputed the moment a game actually
  // starts, so this only covers a room that somehow submits without one.
  normalizedGame: true,
  ruleset: DEFAULT_RULESET,
  finishedGame: null,
  participantStats: new Map(),
  dealtThisTurn: [],
  dealtLastTurn: [],
  state: {
    players: [],
    status: 'lobby',
    initialCards: { ...DEFAULT_INITIAL_CARDS },
    winningScore: DEFAULT_WINNING_SCORE,
    randomOrder: true,
    turnDuration: DEFAULT_TURN_DURATION,
    reconnectTimeout: DEFAULT_RECONNECT_TIMEOUT,
    currentCard: null,
    cards: [],
    round: 1,
    currentPlayerIndex: null,
    finished: false,
    chartValues: [],
    chartNames: [],
    chartLabels: [],
    gameTimeInSeconds: 0,
    turnStartTime: null,
    ...noUndoableTurn(),
    liveTurnState: null,
    enforcedDiceMode: null,
    ruleset: DEFAULT_RULESET,
    historyLog: [],
  },
});

// Every room-deletion site must go through this, not a bare `delete rooms[id]`.
// A pending disconnect-timeout timer (armed in socketRoomHandlers.handlePlayerLeave)
// captures roomId in its closure and looks the room up fresh, by id, when it
// fires — so if the room was deleted without cancelling it, and a NEW room is
// later created under the same id (e.g. the disconnected player reconnects and
// recreates it), the stale timer fires against that unrelated new room and can
// evict a player from it, or delete it outright.
export const deleteRoom = (roomId: string): void => {
  const room = rooms[roomId];
  if (!room) return;
  if (room.turnExpireTimer) clearTimeout(room.turnExpireTimer);
  Object.values(room.disconnectTimers).forEach(timer => clearTimeout(timer));
  cancelLobbyRosterBroadcast(room);
  lobbyRosterBroadcasts.delete(room);
  delete rooms[roomId];
};

/**
 * A room nothing can ever free again: every remaining seat is disconnected and
 * no reconnect timer is pending to remove any of them (reconnectTimeout=0 arms
 * none). No socket left to disconnect, no timer left to fire, and a host id
 * pointing at a dead socket — it would survive until the process restarts, and
 * spend one of MAX_ROOMS for good.
 *
 * Checked wherever a seat is given up, because a room can ENTER this state on
 * any of those paths: the last connected player leaving, being kicked, or a
 * draining reconnect timer taking the last TIMED seat and leaving timerless
 * ghosts behind it. Callers pair it with an explicit empty-roster check, which
 * still holds even if a stale timer were somehow left in the map.
 */
export const isAbandonedRoom = (room: Room): boolean =>
  room.state.players.every(p => p.disconnected) &&
  Object.keys(room.disconnectTimers).length === 0;

/**
 * Note a card the server has just dealt, so an undo can give back exactly what
 * the discarded turn took — see Room.dealtThisTurn.
 *
 * `opensTurn` distinguishes the deal that STARTS a turn (an advance, a
 * kickoff, a timeout, the active player being removed) from a mid-turn chain
 * draw, which extends the turn already in progress. Only the former rotates,
 * so a turn's list is always [the card it opened on, ...its chain draws] —
 * the exact shape restoreDeckForUndo unwinds.
 *
 * Called at every server deal site rather than inside drawNextCardForRoom,
 * because two of the five do not go through it (the kickoff builds its own
 * deck, the turn-timer expiry deals through calculateNextTurn) and only the
 * call site knows whether it is opening a turn.
 *
 * Every opensTurn=true call deals exactly one card into a freshly-rotated
 * (empty) list, so MAX_CHAIN_CARDS can never block those. Only the
 * socketGameStateHandlers.ts drawCard chain-draw path (opensTurn=false) can
 * push this repeatedly within one turn — with turnDuration:0 (a lobby
 * option) nothing else ends the turn, so this cap is what stops that log
 * from growing without bound. deckAuthority.ts's restoreDeckForUndo comment
 * already claimed this log "cannot exceed MAX_CHAIN_CARDS per turn"; this is
 * what makes that true rather than aspirational.
 */
export const recordDealtCard = (room: Room, card: CardType | null, opensTurn: boolean): void => {
  if (opensTurn) {
    room.dealtLastTurn = room.dealtThisTurn;
    room.dealtThisTurn = [];
  }
  if (card && room.dealtThisTurn.length < MAX_CHAIN_CARDS) room.dealtThisTurn.push(card);
};

export const drawNextCardForRoom = (state: RoomState): void => {
  if (state.cards && state.cards.length > 0) {
    state.currentCard = state.cards.shift() ?? null;
  } else {
    const deck = buildDeck(state.initialCards);
    state.currentCard = deck.shift() ?? null;
    state.cards = deck;
  }
};

export const handleActivePlayerRemoved = (room: Room, removedIdx: number): void => {
  const state = room.state;
  const previousToken = room.gameplayToken;
  const preserveCurrentDraw = state.currentPlayerIndex !== null && removedIdx !== state.currentPlayerIndex &&
    room.acceptedDraw?.gameplayToken === previousToken;
  room.gameplayToken = randomUUID();
  if (preserveCurrentDraw && room.acceptedDraw) {
    room.acceptedDraw = { ...room.acceptedDraw, gameplayToken: room.gameplayToken };
  }
  // chartValues/chartNames are player-indexed (one entry per player), so the
  // removed player's slot is spliced out of both. chartLabels is NOT spliced
  // here — it's round-indexed (one entry per completed round, shared across
  // all players), so a player leaving never removes an entry from it.
  if (Array.isArray(state.chartValues) && removedIdx < state.chartValues.length) {
    state.chartValues.splice(removedIdx, 1);
  }
  if (Array.isArray(state.chartNames) && removedIdx < state.chartNames.length) {
    state.chartNames.splice(removedIdx, 1);
  }

  if (state.currentPlayerIndex === null) return;
  const curIdx = state.currentPlayerIndex;
  if (removedIdx < curIdx) {
    state.currentPlayerIndex = curIdx - 1;
  } else if (removedIdx === curIdx) {
    // `state.players` has already been spliced by the caller, so its length here
    // is the original turn-order size minus one. The removed player was the last
    // to act this round only if their index equals that post-splice length —
    // otherwise players after them still owe a turn this round, and jumping the
    // round forward would skip those turns entirely.
    const removedPlayerWasLastInOrder = removedIdx === state.players.length;
    state.currentPlayerIndex = curIdx % Math.max(1, state.players.length);
    Object.assign(state, noUndoableTurn());
    // The removed player was mid-turn — drop their live dice snapshot so
    // spectators don't keep seeing it attributed to the player now in this slot.
    state.liveTurnState = null;
    let isGameOver = false;
    if (removedPlayerWasLastInOrder) {
      // Same bookkeeping calculateNextTurn does on a normal round end (see
      // gameSlice.nextTurn / advanceTurnOnTimeout) — without it, the round this
      // removal forces past never gets a chart data point, and the end-screen
      // score-per-round chart silently comes up one round short.
      // Capped like advanceTurnOnTimeout's twin append, and for a sharper
      // reason than unbounded growth: MAX_CHART_POINTS is the server's chart
      // retention cap.
      if (state.chartNames.length === state.players.length) {
        const chartPatch = appendRoundChartPoint(
          state.chartValues, state.chartLabels, state.players, state.round, MAX_CHART_POINTS
        );
        if (chartPatch) {
          state.chartValues = chartPatch.chartValues;
          state.chartLabels = chartPatch.chartLabels;
        }
      }
      // Same win check calculateNextTurn runs at the same round boundary —
      // without it, a removal that forces the round past a sole leader who
      // already reached winningScore hands out a whole extra round instead of
      // ending the game there (during which e.g. a Plus/Minus could even flip
      // the winner).
      const leaders = getLeaders(state.players);
      isGameOver = leaders.length === 1 && leaders[0].score >= state.winningScore;
      if (!isGameOver) state.round += 1;
    }
    if (isGameOver) {
      state.finished = true;
      state.currentPlayerIndex = null;
      state.currentCard = null;
      state.turnStartTime = null;
      if (room.gameActualStartTime) {
        state.gameTimeInSeconds = Math.floor((Date.now() - room.gameActualStartTime) / MS_PER_SECOND);
        room.gameActualStartTime = null;
      }
    } else {
      state.turnStartTime = Date.now();
      drawNextCardForRoom(state);
      recordDealtCard(room, state.currentCard, true);
    }
  }

  // Keep pushState's turn-change tracking in step with the adjusted index/card.
  // Without this, the next pushState compares against the pre-removal values,
  // misreads the shifted index (or freshly changed deck) as a brand-new turn,
  // and resets turnStartTime again — granting the active player extra time.
  rememberCurrentTurn(room);
};

/**
 * Whether `room.host` names a socket nobody can still act on the room with.
 *
 * Two clauses, and the second is what keeps this from STEALING a room:
 *
 *  - no connected seat holds it. A seat that is merely in the roster is not
 *    enough — its socket may be long gone.
 *  - and the seat that does hold it has no reconnect window still pending.
 *    Without this clause the repair below would fire the moment a host
 *    blinked, contradicting the deliberate policy in socketRoomHandlers'
 *    disconnect path: a host with a window open gets it, and only a
 *    reconnectTimeout of 0 — which arms no timer, so nothing would ever
 *    revisit the room — promotes immediately.
 *
 * A host id no seat carries at all (the seat has been spliced out) is lost by
 * the first clause: there is no deviceId left to hold a timer under.
 */
const hostSeatIsLost = (room: Room): boolean => {
  const hostSeat = room.state.players.find(p => p.socketId === room.host);
  if (!hostSeat) return true;
  if (!hostSeat.disconnected) return false;
  return !room.disconnectTimers[hostSeat.deviceId];
};

/**
 * What `room.host` holds when no seat owns the room.
 *
 * No socket id is ever the empty string, so nothing matches it and every
 * host-gated event (`updateConfig`, `kickPlayer`, `submitGlobalStats`,
 * pushState's host branch) is simply refused until someone claims the room —
 * which hostSeatIsLost above reads as a lost host seat, so the next
 * promoteHostAfterLoss hands it to the first connected player.
 */
export const UNCLAIMED_HOST = '';

/**
 * Hands the room to a connected player when nothing that can still act on it
 * holds `room.host`, and reports whether it did.
 *
 * A room whose host id is a dead socket is unmanageable: `pushState`'s host
 * branch, `updateConfig`, `kickPlayer` and `submitGlobalStats` all gate on
 * `room.host === socket.id`, so nobody can change config, kick the ghost,
 * restart, or record the game.
 *
 * There is no fallback to `players[0]`. There used to be, and from the
 * reconnect-timer drain it handed the room straight to a DISCONNECTED seat —
 * the very state this exists to get out of, now pinned on a ghost that may
 * never come back while the seat that does return can no longer claim it.
 * Reporting false and leaving the id unclaimed is strictly better: joinRoom
 * runs this again when a player is seated, so the first client back picks the
 * room up.
 */
export const promoteHostAfterLoss = (room: Room): boolean => {
  if (!hostSeatIsLost(room)) return false;
  const nextHost = room.state.players.find(p => !p.disconnected);
  if (!nextHost) return false;
  room.host = nextHost.socketId;
  return true;
};

export const calculateGameTime = (room: Room): number => {
  if (!room.gameActualStartTime || room.state.status !== 'playing') {
    return room.state.gameTimeInSeconds;
  }
  return Math.floor((Date.now() - room.gameActualStartTime) / MS_PER_SECOND);
};

export const calculateRemainingTurnTime = (room: Room): number | null => {
  if (!room.state.turnStartTime || room.state.turnDuration === 0) return null;

  const targetDuration = getEffectiveTurnDuration(room.state.currentCard, room.state.turnDuration);
  const elapsedSeconds = Math.floor((Date.now() - room.state.turnStartTime) / MS_PER_SECOND);
  return Math.max(0, targetDuration - elapsedSeconds);
};

// deviceId is a reconnect credential (see joinRoom: possession of a player's
// deviceId is enough to take over their seat), so it must never be broadcast
// to other room members — only the owning client's own outgoing joinRoom call
// carries it. previousLeaders is a snapshot of full player objects and needs
// the same scrubbing.
export const sanitizePlayerForBroadcast = (p: ServerPlayer): Omit<ServerPlayer, 'deviceId'> => {
  const rest: Partial<ServerPlayer> = { ...p };
  delete rest.deviceId;
  return rest as Omit<ServerPlayer, 'deviceId'>;
};

/**
 * Writes the game for every game-start seat that cannot submit it itself by
 * the time the game's verdict is frozen — a seat that left, was kicked, or
 * timed out BEFORE the finish was ever broadcast, and so never ran its own
 * endGameStats submission (that handler requires a currently seated socket;
 * see socketStatsHandlers.ts). Left unrecorded, that device's win streak and
 * win rate are silently frozen at whatever they were before this game, and it
 * can never earn a fastest-loss record either — permanent, silent damage.
 *
 * A seat that is merely DISCONNECTED counts as departed too, even though it is
 * still in room.state.players: its client is offline and will never submit,
 * and by the time the reconnect timer drains and splices it,
 * rememberFinishedGame has long since frozen the verdict and early-returns —
 * so that device's game used to be lost entirely. Unlike a seat that left,
 * though, such a seat is still AT the table when the round ends (the game
 * finishes regardless of who is connected), so it can genuinely be the
 * winner — hence `wins` is taken from the frozen verdict rather than assumed
 * to be 0, the same call endGameStats' own server-side override makes. For a
 * seat that was already spliced out the verdict can never name it (the
 * winners are read off the roster it is no longer in), so the one expression
 * covers both.
 *
 * Called once, right after rememberFinishedGame freezes room.finishedGame for
 * the first time — the same "verdict is now final" moment endGameStats itself
 * trusts. The frozen participant snapshot includes seats that left before
 * the finish, with their last server-accepted counters.
 *
 * Shares statsRecordedForGame.devices with endGameStats — the exact same
 * per-game dedup. Every write is complete, so a returning seat is a duplicate
 * after commit, or can retry a failed write for the same finish.
 */
const recordDepartedSeatsStats = (room: Room): void => {
  const finishedGame = room.finishedGame;
  if (!finishedGame) return;
  // Only a CONNECTED seat is left to record the game for itself.
  const stillSubmittingDeviceIds = new Set(
    room.state.players.filter(p => !p.disconnected).map(p => p.deviceId),
  );
  const mode = statsModeFor(room);
  const dedup = room.statsRecordedForGame;

  for (const { deviceId, name } of finishedGame.players) {
    if (!deviceId || stillSubmittingDeviceIds.has(deviceId)) continue;
    if (dedup.devices.has(deviceId) || pendingDeviceStatsWrite(dedup, deviceId)) continue;
    const stats = buildDeviceStatsPayload(
      finishedGame.players, name, finishedGame.gameTimeInSeconds,
      finishedGame.round, finishedGame.winnerDeviceIds,
    );
    if (!stats) continue;
    // Reserve before dispatch; publish the device marker only after commit.
    void writeDeviceStatsOnce(dedup, deviceId, () => updateDeviceStats(deviceId, { ...stats }, mode)).catch((err: unknown) => {
      // No committed marker was published on failure. A same-finish return
      // can write the full result; do not retry old verdicts out of order.
      console.error('[recordDepartedSeatsStats] error:', err);
    });
  }
};

/**
 * Freezes who won, the first moment the room reports the game over.
 *
 * Called from emitRoomState because that is the one place EVERY path to
 * `finished` passes through on its way out — the winning pushState, the turn
 * timer's game-over, and an active player's removal all broadcast, and none of
 * them can reach a client without doing so. Freezing at each of those three
 * sites instead would work until the fourth one was added without it.
 *
 * Idempotent — checked explicitly rather than via `??=` so recordDepartedSeatsStats
 * runs exactly once, on the transition into a frozen verdict, rather than on
 * every later broadcast of the same finished game (a seat leaving, the end
 * screen's traffic). Self-clearing, so the next game starts with no verdict
 * rather than the previous one's.
 */
const captureParticipantStats = (room: Room): void => {
  if (room.state.status !== 'playing') return;
  for (const player of room.state.players) {
    room.participantStats.set(player.deviceId, { ...player });
  }
};

const rememberFinishedGame = (room: Room): void => {
  captureParticipantStats(room);
  if (!room.state.finished) {
    room.finishedGame = null;
    room.finishedGameToken = null;
    return;
  }
  if (room.finishedGame) return;
  room.finishedGameToken = room.gameplayToken;
  const snapshotPlayers = [...room.participantStats.values()].map(player => ({ ...player }));
  const leaders = getLeaders(room.state.players);
  room.finishedGame = {
    presentation: {
      players: room.state.players.map(player => {
        const result: Player = sanitizePlayerForBroadcast(player);
        delete result.socketId;
        delete result.disconnected;
        return result;
      }),
      chartValues: room.state.chartValues.map(series => [...series]),
      chartNames: [...room.state.chartNames],
      chartLabels: [...room.state.chartLabels],
    },
    winners: leaders.map(player => player.name),
    playerCount: snapshotPlayers.length,
    round: room.state.round,
    players: snapshotPlayers,
    gameTimeInSeconds: room.state.gameTimeInSeconds,
    winnerDeviceIds: leaders.map(player => player.deviceId)
      .filter((deviceId): deviceId is string => typeof deviceId === 'string'),
  };
  recordDepartedSeatsStats(room);
};

/**
 * The `gameState` payload: the whole room state with the deviceId-bearing
 * player objects scrubbed, the two clock fields recomputed against now, and
 * the room's current stateVersion.
 *
 * stateVersion is the client's ordering floor (see Room.stateVersion), so this
 * builder deliberately does NOT bump it — emitRoomState does, exactly once per
 * broadcast, which is what makes "one bump = one accepted mutation reaching
 * the room" true no matter which of its dozen callers fired. A reply that
 * merely re-sends what a client already has (emitRoomStateTo) re-uses the
 * current version instead, so it is applied rather than dropped as stale.
 */
interface GameStateDeliveryMetadata {
  stateRequestId?: string;
}

const buildGameStatePayload = (room: Room, metadata: GameStateDeliveryMetadata = {}) => ({
  ...Object.fromEntries(PUBLIC_GAME_STATE_KEYS.map(key => [key, room.state[key]])) as
    Pick<RoomState, (typeof PUBLIC_GAME_STATE_KEYS)[number]>,
  remainingCardCounts: deckComposition(room.state.cards),
  players: room.state.players.map(sanitizePlayerForBroadcast),
  previousLeaders: room.state.previousLeaders
    ? room.state.previousLeaders.map(sanitizePlayerForBroadcast)
    : room.state.previousLeaders,
  turnTimeRemaining: calculateRemainingTurnTime(room),
  gameTimeInSeconds: calculateGameTime(room),
  stateVersion: room.stateVersion,
  gameplayToken: room.gameplayToken,
  acceptedDraw: room.acceptedDraw?.gameplayToken === room.gameplayToken
    ? { drawId: room.acceptedDraw.drawId, card: room.acceptedDraw.card, gameplayToken: room.acceptedDraw.gameplayToken }
    : null,
  finishedGameToken: room.finishedGameToken,
  finishedPresentation: room.finishedGame?.presentation ?? null,
  ...metadata,
});

/**
 * The synced fields deliberately withheld from the broadcast.
 *
 * The ordered deck stays private; clients receive only its composition.
 * This list ensures that deliberately withholding a canonical field is
 * written down. It exists so that dropping
 * one has to be WRITTEN DOWN rather than merely happening — the same shape
 * NeverSavedLocally and FieldKeptOnLeave have on their own sides.
 *
 * An array rather than a bare type union, so the runtime half of the same
 * check (rooms.test.ts, "carries every canonical synced field on the wire")
 * subtracts the very list the compile-time lock below reads.
 */
export const BROADCAST_EXCLUDED_FIELDS = ['cards'] as const satisfies readonly SyncedGameStateKey[];

/**
 * Compile-time lock between the wire payload and the canonical synced-field
 * list (SYNCED_GAME_STATE_KEYS, src/types.ts).
 *
 * The room, broadcast, receive, clear, and local-save field lists are locked
 * against the same canonical synced-key inventory. Before this lock, taking a
 * field out of it type-checked clean and every client simply stopped receiving
 * it, which for a broadcast means the room's own value is silently replaced by
 * whatever each client already had.
 *
 * Exported only so noUnusedLocals sees a use; nothing imports it. Each tuple
 * element must be `never`, or the build fails naming the offending key.
 */
export type BroadcastFieldLock = [
  // Every synced field is either on the wire or deliberately excluded.
  AssertNever<Exclude<
    SyncedGameStateKey,
    keyof ReturnType<typeof buildGameStatePayload> | (typeof BROADCAST_EXCLUDED_FIELDS)[number]
  >>,
  // No field is both sent and excluded.
  AssertNever<Extract<
    keyof ReturnType<typeof buildGameStatePayload>,
    (typeof BROADCAST_EXCLUDED_FIELDS)[number]
  >>,
  // The exclusion list holds only real synced fields (typo guard — the same
  // check every other exception list in these locks carries).
  AssertNever<Exclude<(typeof BROADCAST_EXCLUDED_FIELDS)[number], SyncedGameStateKey>>,
];

export const emitRoomState = (io: OnlineServer, roomId: string): void => {
  const room = rooms[roomId];
  if (!room) return;
  // This already includes the latest roster, so a pending copy is redundant.
  cancelLobbyRosterBroadcast(room);
  rememberFinishedGame(room);
  room.stateVersion += 1;
  io.to(roomChannel(roomId)).emit('gameState', buildGameStatePayload(room));
  io.to(roomChannel(roomId)).emit('hostId', room.host);
};

export const emitLobbyRosterState = (io: OnlineServer, roomId: string, room: Room): void => {
  if (rooms[roomId] !== room || room.state.status !== 'lobby') return;
  let budget = lobbyRosterBroadcasts.get(room);
  if (!budget) {
    budget = { nextAt: 0, timer: null };
    lobbyRosterBroadcasts.set(room, budget);
  }
  const now = performance.now();
  if (now >= budget.nextAt) {
    budget.nextAt = now + LOBBY_ROSTER_INTERVAL_MS;
    emitRoomState(io, roomId);
    return;
  }
  if (budget.timer !== null) return;
  const pending = budget;
  pending.timer = setTimeout(() => {
    pending.timer = null;
    // The callback has left safeOn; do not make a deferred emit an uncaught
    // exception. The helper also rechecks room identity, status and clock.
    try {
      emitLobbyRosterState(io, roomId, room);
    } catch (error) {
      console.error('[socket:lobbyRosterSnapshot]', error);
    }
  }, Math.ceil(budget.nextAt - now));
  pending.timer.unref?.();
};

/**
 * The same snapshot, to one socket only and without advancing the version —
 * nothing changed, this is a re-read. Used by the `requestState` handler, which
 * a client falls back to when its own push was refused and it can no longer
 * trust what it is rendering.
 */
export const emitRoomStateTo = (socket: OnlineServerSocket, roomId: string, metadata?: GameStateDeliveryMetadata): void => {
  const room = rooms[roomId];
  if (!room) return;
  socket.emit('gameState', buildGameStatePayload(room, metadata));
  socket.emit('hostId', room.host);
};
