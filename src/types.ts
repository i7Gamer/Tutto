export type CardType =
  | 'Kleeblatt'
  | 'Feuerwerk'
  | 'Stop'
  | 'Kniffel'
  | 'Plus_Minus'
  | 'x2'
  | '200'
  | '300'
  | '400'
  | '500'
  | '600';

export type InitialCards = Partial<Record<CardType, number>>;

export type DiceMode = 'physical' | 'digital';

// Which rule set a game is played by. 'modernized' is the app's original
// house-ruled behavior (a completed card ends the turn); 'classic' follows the
// official Abacusspiele rules (after a tutto the player may reveal another
// card and keep going, risking everything). Host-owned room config, synced
// and frozen at game start like the stats mode.
export type Ruleset = 'modernized' | 'classic';

// Which bucket a finished game's statistics land in — the ruleset picks the
// pair ('normalized'/'custom' = modernized, kept unrenamed for backward
// compatibility with stored rows and old clients; 'classic'/'classic_custom' =
// classic), and isNormalizedConfig (utils/configValidation.ts) picks within
// it. Doubles as a stored column value (device_statistics.mode) and as an API
// query parameter, so GAME_MODES below is what validates an untrusted string.
export type GameMode = 'normalized' | 'custom' | 'classic' | 'classic_custom';

export const GAME_MODES: readonly GameMode[] = ['normalized', 'custom', 'classic', 'classic_custom'];

// What every caller that doesn't say otherwise means: the statistics as they
// were understood before custom games got their own bucket.
export const DEFAULT_GAME_MODE: GameMode = 'normalized';

// A seat the app plays itself (local games only — see utils/bots.ts and
// utils/botStrategies.ts). The value doubles as the strategy's name.
export const BOT_PERSONALITIES = ['cautious', 'risky', 'optimal'] as const;
export type BotPersonality = typeof BOT_PERSONALITIES[number];

export interface Die {
  id: string;
  val: number;
  selected?: boolean;
}

export interface SnapshotDie {
  id: string;
  val: number;
}

export interface DiceSnapshot {
  turnScore: number;
  keptDice: SnapshotDie[];
  currentRoll: (SnapshotDie & { selected: boolean })[];
  kniffelProgress: number[];
  tuttosThisTurn: number;
  busted?: boolean;
  rollingDiceIds?: string[];
  playerName?: string;
  // Identifies which turn this localStorage-persisted snapshot belongs to (see
  // buildTurnKey in diceTurnState.ts) — lets DiceGame tell a same-player-but-
  // expired-turn snapshot apart from a genuinely resumable one.
  turnKey?: string;
  // The turn is decided and banked (Stop & Score, a modernized turn-ending
  // tutto, a completed Kleeblatt), showing its success summary. A restore
  // must land back in that summary — not in a dice table where the decision
  // could be rolled back. The server turn timer also reads it: a timeout on
  // a banked decision forfeits as 'timeout', never as a rolled null.
  // Validated at the socket boundary with the rest of the dice snapshot.
  stopped?: boolean;
  // Classic-chain progress (absent in modernized turns): the cards drawn this
  // turn in order, the Plus/Minus cards succeeded so far (see plusMinusScores
  // on TurnSummary for what the numbers are), and the total tuttos rolled
  // (unlike tuttosThisTurn above, never reset by a Kleeblatt draw). Keep this
  // shape aligned with the socket-boundary dice snapshot validator.
  cardsThisTurn?: CardType[];
  plusMinusScores?: number[];
  chainTuttoCount?: number;
  cardOutcomes?: TurnCardOutcome[];
  /**
   * Classic PHYSICAL only: whether the chain's last card has been completed.
   *
   * The digital path reads that off the dice — six put aside IS a completed
   * card — but a physical snapshot carries no dice, so the one state an AFK
   * physical player parks in (answered Yes, bank-or-draw choice open) was
   * indistinguishable from an unresolved one and the server's timeout
   * reconstruction booked the completed card as a failure.
   */
  lastCardCompleted?: boolean;
}

// Sanity cap for classic-chain card lists (snapshot, history, turn summary) —
// far beyond any real chain, just enough to bound what a pushed payload can
// make the server store and rebroadcast.
export const MAX_CHAIN_CARDS = 100;

// How a classic turn ended: banked its points (includes the Feuerwerk null,
// which banks), rolled a null, drew a Stop card mid-chain, or had the server
// turn timer expire with the current card already completed ('timeout' — the
// turn forfeits, but no null was rolled, so it must not count as a bust; only
// server/turnTimers.ts ever produces it).
//
// The type is DERIVED from the list rather than declared beside it: three
// validators (the local save, the physical-turn cache, the pushed state) have
// to recognise these values at runtime, and they used to re-enumerate them by
// hand — so a fifth kind would have type-checked everywhere while being
// silently rejected by all three. Now there is one list to add it to.
export const TURN_ENDS = ['banked', 'null', 'stopCard', 'timeout'] as const;
export type TurnEnd = typeof TURN_ENDS[number];

export interface TurnCardPlayed {
  card: CardType;
  // Whether the card's own goal was reached (tutto / straight / Plus-Minus
  // success / Feuerwerk banked). Every card before the last is completed by
  // definition — the chain only continues on a completion.
  completed: boolean;
}

/** Reported per-card inputs; the server checks sequence and rule arithmetic. */
export interface TurnCardOutcome {
  card: CardType;
  scoreBefore: number;
  // Running bank before a bust/Stop forfeits it, not the resulting zero score.
  scoreAfter: number;
  tuttos: number;
}

// What happened during one classic turn, card by card. Built by the client
// that played the turn and passed to calculateNextTurn, whose classic path
// derives every per-card counter from it (the score arrives fully computed:
// straight +2000, Plus/Minus +1000 per success, bonus/x2 already applied).
// Its very presence is what switches the engine to classic semantics.
export interface TurnSummary {
  cards: TurnCardPlayed[];
  // Optional for older offline saves; required by the online action protocol.
  outcomes?: TurnCardOutcome[];
  tuttoCount: number;
  // One entry per successful Plus/Minus, in the order the chain played them,
  // each holding the turn total the player ALREADY held when that card
  // resolved — before its own +1000. The engine replays the ±1000s card by
  // card against these, so a chain that overtakes the leader partway through
  // stops deducting from that point on; a bare count could only ever compare
  // against the pre-turn score and kept deducting past the lead change.
  plusMinusScores: number[];
  ended: TurnEnd;
  // The accumulated total that was on the table when a null/Stop ended the
  // turn — feeds the highestForfeitedTurnScore record. Absent when banked.
  forfeitedScore?: number;
  // Filled by the ENGINE at commit (one entry per deduction — names repeat
  // when several Plus/Minus successes hit the same leader) so undo can
  // reverse times1000PointsDeducted per occurrence.
  deductedPlayers?: string[];
  // What each of those deductions actually removed, same index as the name
  // above. The classic 0-floor can make a hit worth less than PLUS_MINUS_SCORE
  // (a leader on 400 loses 400), and the amount is not recoverable afterwards
  // — the scores it was computed from are already gone. Absent on the
  // modernized path, which never clamps; see summarizeDeductions' fallback.
  deductedAmounts?: number[];
  // Also engine-filled: the player's classic records BEFORE this turn, so
  // undo can restore them without another round of previous* plumbing.
  // null = the player had no value yet.
  prevMostCardsInTurn?: number | null;
  prevHighestForfeitedTurnScore?: number | null;
}

export interface Player {
  // Stable per-player identity, minted once at creation (client
  // createInitialPlayer / server joinRoom) and carried through every reset
  // (startGame). Used for React keys and the online physical turn cache —
  // every name-keyed lookup (Plus/Minus deduction, undo,
  // pushState merging, reorderPlayers) is unchanged and still matches by
  // name; see the Player.id staging notes in implementation_plan.md for why
  // migrating those is its own, larger follow-up. Optional (not every
  // in-memory Player literal across the codebase sets one, e.g. test
  // fixtures and old localStorage saves) — callers that render a key from it
  // fall back to `name` when absent.
  id?: string;
  name: string;
  // Set on a seat the app plays itself; absent on a human. Carried through
  // startGame's roster reset and the local save (utils/bots.ts reads it
  // defensively, since the save validator only knows it as a string).
  bot?: BotPersonality;
  score: number;
  times1000PointsDeducted: number;
  timesKniffelCompleted: number;
  timesPlusMinusCompleted: number;
  timesKniffelFailed: number;
  timesKleeblattFailed: number;
  timesKleeblattCompleted: number;
  timesPlusMinusFailed: number;
  timesFeuerwerkReceived: number;
  timesSkipped: number;
  timesx2Received: number;
  totalTurns: number;
  busts: number;
  feuerwerkBusts: number;
  x2Busts: number;
  feuerwerkPointsScored: number;
  x2PointsScored: number;
  // Tuttos rolled, counted from classic turn summaries (a modernized turn
  // carries no summary, so the modernized buckets never display it).
  totalTuttos: number;
  position: number;
  color?: string;
  socketId?: string;
  deviceId?: string;
  disconnected?: boolean;
  highestTurnScore?: number;
  highestFeuerwerkTurnScore?: number;
  highestX2TurnScore?: number;
  // Classic-chain records — like the maxima above, "no turn yet" is
  // undefined, not zero, so they are not part of the zeroed stat set.
  mostCardsInTurn?: number;
  highestForfeitedTurnScore?: number;
  winStreak?: number;
  // The classic bucket's streak, fetched alongside winStreak on join — the
  // badge shows whichever matches the room's ruleset.
  winStreakClassic?: number;
}

// DERIVED from the list rather than declared beside it, the same reason
// TURN_ENDS above is: the server has to recognise these values at runtime and
// used to hand-roll its own copy — so a new kind ('timeout', added for a turn
// the server's clock forfeited without charging a bust or a success)
// type-checked everywhere while the socket-boundary validator silently
// rejected it.
export const HISTORY_EVENT_TYPES = ['success', 'bust', 'skip', 'fail', 'timeout'] as const;
export type HistoryEventType = typeof HISTORY_EVENT_TYPES[number];

export interface HistoryEntry {
  id: string;
  round: number;
  playerName: string;
  playerColor?: string;
  card: CardType;
  type: HistoryEventType;
  score: number;
  deductedPlayers?: string[];
  // Per-deduction amounts for the names above (see TurnSummary.deductedAmounts)
  // — what the log prints, rather than re-deriving the full 1000 a clamped
  // deduction never took. Keep this aligned with persistence and history UI.
  deductedAmounts?: number[];
  // Classic chains only: every card of the turn in draw order (card above is
  // the first of them). Keep this aligned with persistence and history UI.
  cards?: CardType[];
}

export const MAX_HISTORY_LOG_SIZE = 50;

export interface CoreGameState {
  players: Player[];
  currentPlayerIndex: number | null;
  currentCard: CardType | null;
  round: number;
  winningScore: number;
  cards: CardType[];
  initialCards: InitialCards;
  previousCard: CardType | null;
  previousScore: number | null;
  previousLeaders: Player[] | null;
  previousWasBust: boolean;
  // Whether the previous turn succeeded, recorded at commit rather than
  // re-derived by undo. The score alone cannot tell a FAILED Kniffel or
  // Plus/Minus apart from a completed one: a completion is worth exactly the
  // card's fixed value, and a failure committed with that same value read as
  // a completion — so the failure counter was never reversed.
  //
  // Optional because absent is the only thing that distinguishes a save (or a
  // push from a client) predating this field from a recorded `false`; those
  // fall back to the score comparison they were committed under, see
  // calculateUndo.
  previousWasSuccess?: boolean;
  previousHighestTurnScore: number;
  previousHighestFeuerwerkTurnScore: number;
  previousHighestX2TurnScore: number;
  // Name of the player who took the previous (undoable) turn. Undo looks this
  // player up by name rather than by "currentPlayerIndex - 1" — the roster can
  // shift (mid-game leave/kick/reconnect-timeout) between that turn and now, so
  // an index computed against the CURRENT roster would land on whoever now
  // happens to occupy that slot instead of the player who actually played it.
  previousPlayerName: string | null;
  // The classic-turn summary the previous turn committed with, or null for a
  // modernized turn (and for timeouts). Undo needs it to reverse per-card
  // counters and restore every chain card to the deck.
  previousTurnSummary: TurnSummary | null;
  finished: boolean;
  gameStartTime: number | null;
  gameTimeInSeconds: number;
  historyLog: HistoryEntry[];
}

// The canonical list of the fields that make up an online game's state — what
// a server broadcast carries and what a client push may touch. Six other
// hand-written lists describe subsets or splits of exactly these fields, and
// a field added to one but missed in another was this codebase's most common
// defect: silently stripped from every relayed push, or bleeding from an
// online room into local play. Each of those lists is therefore locked to
// this one at compile time — adding a field starts HERE, and tsc then walks
// you through every list that must take a position:
//
//   server/roomTypes.ts       RoomState = these + the server-only fields
//   src/store/socketSlice.ts  GAME_STATE_SYNC_KEYS (broadcast allowlist) and
//                             clearRoomState's cleared-vs-kept split. Client
//                             pushState sends only the v2 object envelope.
//   server/socketConfigHandlers.ts  lobby-only vs mid-game config split
//   src/store/persistence.ts  saved-locally vs never-saved split
export const SYNCED_GAME_STATE_KEYS = [
  'players', 'status', 'initialCards', 'winningScore', 'randomOrder',
  'turnDuration', 'reconnectTimeout', 'currentCard', 'cards', 'round',
  'currentPlayerIndex', 'finished', 'chartValues', 'chartNames', 'chartLabels',
  'gameTimeInSeconds', 'previousCard', 'previousScore', 'previousLeaders',
  'previousWasBust', 'previousWasSuccess',
  'previousHighestTurnScore', 'previousHighestFeuerwerkTurnScore',
  'previousHighestX2TurnScore', 'previousPlayerName', 'previousTurnSummary', 'liveTurnState',
  'enforcedDiceMode', 'ruleset', 'historyLog',
] as const;

export type SyncedGameStateKey = (typeof SYNCED_GAME_STATE_KEYS)[number];

// Private/offline cards never cross the online snapshot boundary. Public
// remainingCardCounts is metadata, not a client-writable game-state field.
export const PUBLIC_GAME_STATE_KEYS = SYNCED_GAME_STATE_KEYS.filter(key => key !== 'cards');

export type OnlineGameAction =
  | { type: 'start' | 'reset' | 'undo' }
  | { type: 'commit'; score: number; success: boolean; summary?: TurnSummary };

// The room configuration the host owns, as opposed to the game state a turn
// produces. Here rather than in the store because the server shares it:
// server/socketConfigHandlers.ts locks its lobby-only/mid-game split against this
// union, so a new config field cannot be added without deciding whether a
// running game may still have it changed. Re-exported from storeTypes.ts,
// which is where the client has always imported it from.
export type ConfigKeys = 'winningScore' | 'initialCards' | 'randomOrder' | 'turnDuration' | 'reconnectTimeout' | 'enforcedDiceMode' | 'ruleset';

export interface JoinRoomResponse {
  /** Private seat-release receipt echoed by servers that support it. */
  seatToken?: string;
  success: boolean;
  isHost?: boolean;
  error?: string;
  // Which refusal `error` is describing, for translating it (see
  // src/utils/joinErrors.ts). Absent on a success, and from any server older
  // than the codes — the prose is then shown as-is.
  code?: string;
  // The name the server actually seated this client under. Differs from the
  // requested name when rejoining a running game: mid-game renames are
  // refused server-side (names are the identity key for pushState merging),
  // so the client must adopt the seat's existing name.
  name?: string;
  // The canonical (trimmed, upper-cased) form of the room id this client
  // asked to join — see normalizeRoomId. Absent on a refusal and from any
  // server older than the normalization; joinRoom (socketSlice.ts) falls
  // back to its own normalized request id in either case.
  roomId?: string;
}

/**
 * Why the server refused a whole pushState.
 *
 * pushState used to be fire-and-forget: a refused push told the sender
 * nothing, so the client kept a turn the room never accepted until the next
 * broadcast silently overwrote it. The ack names the reason instead, and
 * 'unauthorized' in particular is the one the client can recover from on its
 * own — it is what a push that raced its own rejoin gets (see the parked-push
 * flush in src/store/socketSlice.ts).
 *
 * Shared with the server (server/socketGameStateHandlers.ts), which is the
 * only thing that produces these values.
 */
export const PUSH_REFUSAL_REASONS = [
  // Neither the host nor the active player — including the transient case of
  // a socket whose rejoin has not landed yet.
  'unauthorized',
  // The gameplay the move was based on has already changed.
  'stale-base',
  // The payload itself was not a usable pushState.
  'refused',
  // No such room (deleted while the push was in flight).
  'no-room',
  // The per-socket pushState rate limit.
  'rate-limited',
] as const;

export type PushRefusalReason = (typeof PUSH_REFUSAL_REASONS)[number];

/**
 * What the server answers a pushState with, when the client passes a callback.
 * A client that passes none (an older one) is served exactly as before.
 */
export type PushStateAck =
  | { ok: true; stateVersion: number; gameplayToken?: string }
  | { ok: false; reason: PushRefusalReason };

/**
 * Why the server did not deal a mid-turn chain card.
 *
 * The classic chain's draw used to be a purely local shift off the client's
 * own copy of `cards` — which is exactly the decision that must not be made by
 * anything holding the deck, since "bank, or reveal the next card and risk
 * everything" is the whole turn. The card is asked for and answered over the
 * wire now (server/socketGameStateHandlers.ts), so the refusals need names.
 *
 * Deliberately NOT PushRefusalReason: three of these mean the same thing there
 * and 'not-playing' has no pushState counterpart, and a shared union would
 * quietly invite the client's push-refusal recovery (a toast, a requestState)
 * onto a path whose only honest answer is to bank the tutto instead.
 */
export const DRAW_REFUSAL_REASONS = [
  // Not the seat whose turn it is. Unlike pushState, the host is NOT exempt:
  // there is no legitimate reason for anyone but the active player to spend a
  // card off the deck, and doing so restarts the victim's own clock.
  'unauthorized',
  // No such room (deleted while the request was in flight).
  'no-room',
  // The room is in the lobby, or the game has already been won.
  'not-playing',
  // The per-socket draw rate limit.
  'rate-limited',
  // The payload itself was not a usable drawCard request.
  'refused',
] as const;

export type DrawRefusalReason = (typeof DRAW_REFUSAL_REASONS)[number];

/** Correlates a server-authoritative deal with the request that committed it. */
export interface AcceptedDrawReceipt {
  drawId: string;
  card: CardType;
  gameplayToken: string;
}

/**
 * What the server answers a drawCard with. `card` is the card the player has
 * just been dealt — it is already `currentCard` in the room by the time this
 * is sent, and the same broadcast carries it to every other client.
 */
export type DrawCardAck =
  | { ok: true; card: CardType }
  | { ok: false; reason: DrawRefusalReason };

/**
 * Why the server did not record a stats submission — endGameStats (the
 * submitting device's own row) or submitGlobalStats (the host's row for the
 * whole game). One vocabulary for both: the two handlers refuse for the same
 * reasons and the client answers each the same way.
 *
 * Both used to be fire-and-forget, and every one of their bail-outs was
 * a silent `return`. The one that mattered was the write failure: each handler
 * rolls its dedup entry back so a retry CAN land, but nothing ever retried,
 * so a single transient sqlite error (see SQLITE_BUSY_TIMEOUT_MS in
 * server/knexfile.ts for the other half of that fix) lost that row — the
 * device's, or the game's server-wide one — permanently. Naming the reason is
 * what lets the client
 * distinguish "try again" and "never send this again". (Worded so that no
 * quoted string follows the word from: server/packaging.test.ts scans source
 * text for import specifiers.)
 *
 * Modelled on PUSH_REFUSAL_REASONS above, and shared with the server
 * (server/socketStatsHandlers.ts), which is the only thing that produces
 * these values.
 */
export const STATS_REFUSAL_REASONS = [
  // endGameStats: the submitting socket holds no seat in its room, or the
  // seat it holds is not the device it is submitting for. submitGlobalStats:
  // the socket is not the room's host, who alone may record the game.
  'unauthorized',
  // No room on this session (a submission that outlived leaving it), or the
  // room is gone.
  'no-room',
  // The room's game has not reached its end, so there are no stats to record.
  'not-finished',
  // The payload itself was not a usable submission.
  'invalid',
  // The per-socket rate limit for this event.
  'rate-limited',
  // A full row for this game is already in — this device's, or the game's
  // global one. The submission was deliberately dropped, not lost — resending
  // it would count the game twice, so this is the one refusal that is also a
  // success for the client.
  'duplicate',
  // The database write threw. The dedup entry has been rolled back to what it
  // was before the attempt, so an identical resend is safe — this is the only
  // reason worth retrying.
  'write-failed',
] as const;

export type StatsRefusalReason = (typeof STATS_REFUSAL_REASONS)[number];

/**
 * What the server answers an endGameStats or a submitGlobalStats with, when
 * the client passes a callback. A client that passes none (an older one) is
 * served exactly as before — every branch stays a plain return.
 *
 * `{ ok: true }` means the row is committed. Anything else names why it is
 * not; only 'write-failed' is retryable (see the shared retry in
 * src/store/socketSlice.ts).
 */
export type StatsSubmitAck =
  | { ok: true }
  | { ok: false; reason: StatsRefusalReason; committedFinishToken?: string };

// Instantiating this with anything but `never` is a compile error that names
// the offending key ("Type '\"foo\"' does not satisfy the constraint 'never'").
// The field-list locks are built on it: wrap Exclude<inventory, handled> in it
// and an unhandled key refuses to build instead of silently falling through.
export type AssertNever<T extends never> = T;

export interface Toast {
  id: number;
  message: string;
}

export interface Reaction {
  id: number;
  emoji: string;
  senderName: string;
  senderColor?: string | null;
}

/**
 * One device's own row for a finished game.
 *
 * Every field is optional on the wire (server/sanitize.ts drops what it does
 * not recognise and updateDeviceStats writes only the columns it knows), but
 * the builder fills all of them except the two classic records, which are
 * OMITTED rather than zeroed when unset — see buildDeviceStatsPayload.
 */
export interface DeviceStatsPayload {
  gamesPlayed: number;
  wins: number;
  totalPlaytime: number;
  pointsDeducted: number;
  plusMinusCompleted: number;
  plusMinusFailed: number;
  kniffelCompleted: number;
  kniffelFailed: number;
  skipped: number;
  feuerwerkReceived: number;
  kleeblattFailed: number;
  kleeblattCompleted: number;
  x2Received: number;
  totalTurns: number;
  busts: number;
  feuerwerkBusts: number;
  x2Busts: number;
  feuerwerkPointsScored: number;
  x2PointsScored: number;
  totalTuttos: number;
  highestTurnScore: number;
  totalScore: number;
  fastestWinTurns: number | null;
  fastestLossTurns: number | null;
  totalPlayersSum: number;
  mostPlayersInGame: number;
  totalRoundsSum: number;
  longestGameRounds: number;
  highestFeuerwerkTurnScore: number;
  highestX2TurnScore: number;
  mostCardsInTurn?: number;
  highestForfeitedTurnScore?: number;
}

export interface GlobalStatsPayload {
  gamesPlayed: number;
  totalPlaytime: number;
  totalPlusMinus: number;
  totalKniffel: number;
  totalStop: number;
  totalFeuerwerk: number;
  totalKleeblatt: number;
  totalKleeblattCompleted: number;
  totalx2: number;
  totalTurns: number;
  totalScore: number;
  totalPlusMinusCompleted: number;
  totalKniffelCompleted: number;
  totalFeuerwerkPoints: number;
  totalx2Points: number;
  totalFeuerwerkBusts: number;
  totalx2Busts: number;
  totalBusts: number;
  highestTurnScore: number;
  fastestWinTurns: number | null;
  fastestLossTurns: number | null;
  isDefaultGame: boolean;
  totalPlayersSum: number;
  mostPlayersInGame: number;
  totalRoundsSum: number;
  longestGameRounds: number;
  highestFeuerwerkTurnScore: number;
  highestX2TurnScore: number;
  totalTuttos: number;
  mostCardsInTurn: number | null;
  highestForfeitedTurnScore: number | null;
}

/**
 * One device's persisted row in `device_statistics` — the single source for
 * every client-side view of a device's stats (Statistics.tsx's PersonalStats,
 * EndScreen.tsx's DeviceStats, storeTypes.ts's PreGameStats), which each Pick
 * or Partial<Pick> the fields they need rather than redeclaring the shape.
 * Lives here rather than in server/database.ts (which imports and re-exports
 * it) because the client needs it too, and server/database.ts cannot be
 * imported by the client bundle.
 */
export interface DeviceStatsRow {
  deviceId: string;
  mode: GameMode;
  gamesPlayed: number;
  wins: number;
  pointsDeducted: number;
  plusMinusCompleted: number;
  plusMinusFailed: number;
  kniffelCompleted: number;
  kniffelFailed: number;
  skipped: number;
  feuerwerkReceived: number;
  kleeblattFailed: number;
  kleeblattCompleted: number;
  x2Received: number;
  totalPlaytime: number;
  totalTurns: number;
  busts: number;
  feuerwerkBusts: number;
  x2Busts: number;
  feuerwerkPointsScored: number;
  x2PointsScored: number;
  totalScore: number;
  highestTurnScore: number | null;
  fastestWinTurns: number | null;
  fastestLossTurns: number | null;
  currentWinStreak: number;
  bestWinStreak: number;
  mostPlayersInGame: number | null;
  totalPlayersSum: number;
  longestGameRounds: number | null;
  totalRoundsSum: number;
  highestFeuerwerkTurnScore: number | null;
  highestX2TurnScore: number | null;
  totalTuttos: number;
  mostCardsInTurn: number | null;
  highestForfeitedTurnScore: number | null;
}

// The untyped shape a stats update payload arrives in (socket handler or
// admin HTTP route) before database.ts's column mappings pick out what they
// recognise — see server/sanitize.ts, which is what produces one of these.
export type StatsPayload = Record<string, number | boolean | null>;

export interface GlobalStatsRow {
  // One row per ruleset ('modernized' | 'classic'), both seeded by migration —
  // updateGlobalStats never inserts and hard-fails on a missing row.
  ruleset: Ruleset;
  totalGamesPlayed: number;
  totalPlaytime: number;
  totalPlusMinus: number;
  totalKniffel: number;
  totalStop: number;
  totalFeuerwerk: number;
  totalKleeblatt: number;
  totalKleeblattCompleted: number;
  totalx2: number;
  totalTurns: number;
  totalScore: number;
  totalPlusMinusCompleted: number;
  totalKniffelCompleted: number;
  totalFeuerwerkPoints: number;
  totalx2Points: number;
  defaultGamesPlayed: number;
  customGamesPlayed: number;
  totalFeuerwerkBusts: number;
  totalx2Busts: number;
  totalBusts: number;
  highestTurnScore: number | null;
  fastestWinTurns: number | null;
  fastestLossTurns: number | null;
  mostPlayersInGame: number | null;
  totalPlayersSum: number;
  longestGameRounds: number | null;
  totalRoundsSum: number;
  highestFeuerwerkTurnScore: number | null;
  highestX2TurnScore: number | null;
  totalTuttos: number;
  mostCardsInTurn: number | null;
  highestForfeitedTurnScore: number | null;
}

export interface NextTurnResult {
  players: Player[];
  isGameOver: boolean;
  isRoundEnd: boolean;
  nextIndex: number | null;
  nextRound: number;
  previousCard: CardType | null;
  previousScore: number;
  previousLeaders: Player[] | null;
  previousWasBust: boolean;
  // Always produced here (unlike CoreGameState, where an old save may lack it).
  previousWasSuccess: boolean;
  previousHighestTurnScore: number;
  previousHighestFeuerwerkTurnScore: number;
  previousHighestX2TurnScore: number;
  previousPlayerName: string;
  previousTurnSummary: TurnSummary | null;
  newDeck: CardType[];
  drawnCard: CardType | null;
  historyEntry: HistoryEntry;
}

export interface UndoResult {
  players: Player[];
  nextIndex: number;
  nextRound: number;
  isRoundEndUndo: boolean;
  newDeck: CardType[];
  drawnCard: CardType;
}
