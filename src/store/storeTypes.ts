import type { StateCreator } from 'zustand';
import type { ReconnectSession } from '../utils/reconnectSession';
import type { FinishedPresentation } from '../utils/onlineProtocol';
import type {
  ConfigKeys,
  GameMode as StatsGameMode,
  InitialCards,
  Player,
  CoreGameState,
  Toast,
  Reaction,
  DiceSnapshot,
  DiceMode,
  Ruleset,
  CardType,
  TurnSummary,
  DeviceStatsRow,
  BotPersonality,
  OnlineGameAction,
  JoinRoomResponse,
} from '../types';

export type GameMode = 'local' | 'online';
export type GameStatus = 'lobby' | 'playing';

/** Finished-game identity retained for device-stat acknowledgement guards. */
export interface FinishedGameSnapshot {
  players: Player[];
  round: number;
  gameTimeInSeconds: number;
}

// Owned by its parser (utils/reconnectSession.ts), the way RecentRoom is owned
// by recentRooms.ts — re-exported here so the store keeps one types module.
export type { ReconnectSession } from '../utils/reconnectSession';

export type { JoinRoomResponse };

export type { ConfigKeys };

/**
 * The device bucket as it stood when this game STARTED, so the end screen can
 * tell a genuine new record from one this very game merely tied.
 *
 * Covers every RECORD_COLUMNS entry the end screen can attribute to one seat.
 * (mostPlayersInGame and longestGameRounds are properties of the game, not of
 * a player, and are already on screen as themselves.)
 */
export type PreGameStats = Pick<DeviceStatsRow,
  | 'highestTurnScore'
  | 'fastestWinTurns'
  | 'fastestLossTurns'
  | 'highestFeuerwerkTurnScore'
  | 'highestX2TurnScore'
  // Classic only: a modernized turn is one card and forfeits nothing.
  | 'mostCardsInTurn'
  | 'highestForfeitedTurnScore'
>;

export interface GameStore extends CoreGameState {
  // Online-only public multiset. cards remains the offline ordered deck.
  remainingCardCounts: InitialCards | null;
  // A gameplay command is waiting for an authoritative echo/correction.
  onlineActionPending: boolean;
  mode: GameMode;
  deviceId: string | null;
  isOnline: boolean;
  showReconnectPopup: boolean;
  // False from joinRoom until the room's first gameState lands — that sync
  // describes the room as it already is, so the config-diff toasts skip it.
  roomStateSynced: boolean;
  roomId: string | null;
  isHost: boolean;
  hostId: string | null;
  myName: string | null;
  // The `stateVersion` of the newest gameState broadcast this client has
  // applied, and the floor for the next one: a broadcast carrying a LOWER
  // version is a late straggler and is dropped, so it cannot overwrite state
  // this client has already moved past. Client-only — server-derived metadata
  // that is never pushed back (it is deliberately absent from
  // SYNCED_GAME_STATE_KEYS) and never persisted. null means "no floor yet",
  // which is where every join and every leave puts it: a new room's versions
  // start over at zero, and a floor carried across would ignore all of them.
  lastAppliedStateVersion: number | null;
  gameplayToken: string | null;
  finishedGameToken: string | null;
  finishedPresentation: (FinishedPresentation & { token: string }) | null;
  deviceStatsAcknowledgment: { deviceId: string; mode: StatsGameMode; submissionId: string } | null;
  toasts: Toast[];
  reactions: Reaction[];
  diceMode: DiceMode;
  // Host-only room config: null means every player uses their own diceMode
  // (the default); a DiceMode value pins that mode for everyone's own turn,
  // overriding their personal preference (see Game.tsx's effectiveDiceMode).
  enforcedDiceMode: DiceMode | null;
  // Host-only room config: which rule set the game is played by. See Ruleset
  // in types.ts — synced to every client like the other config fields.
  ruleset: Ruleset;
  audioEnabled: boolean;
  // 0..1 sound level behind the lobby's volume slider (see utils/audioVolume.ts).
  // Per-device like audioEnabled: its own localStorage key, never synced or
  // carried in the game save. audioEnabled stays the mute switch; a slider at
  // 0 just plays nothing while leaving the audio context open.
  audioVolume: number;
  hapticsEnabled: boolean;
  // Per-device override for a player whose OS asks for reduced motion but
  // wants the game's animations anyway — see usePrefersReducedMotion.ts and
  // App.tsx's <MotionConfig>/data-motion wiring. Meaningless (and never
  // surfaced in the lobby) for a device that isn't asking for reduced motion
  // in the first place, hence the hook gating the fieldset rather than this
  // flag alone.
  motionOverride: boolean;
  // Per-device, off by default: shows Otto's advice under the dice after
  // every settled roll (coachHint.ts / CoachHintLine.tsx). Its own
  // localStorage key like the other device prefs above — never synced,
  // never in the game save (persistence.test.ts pins it).
  coachHintEnabled: boolean;
  randomOrder: boolean;
  turnDuration: number;
  reconnectTimeout: number;
  turnTimeRemaining: number | null;
  // Epoch ms the current turn expires at, derived from the server's reported
  // remaining time plus Date.now() at the moment it arrived (see
  // syncOnlineTimers in timers.ts). Client-derived — never synced from the
  // server and never persisted — so the display countdown can be recomputed
  // from wall-clock time on every tick instead of decrementing by 1, which
  // drifts once a throttled background tab stops firing interval callbacks.
  turnDeadline: number | null;
  chartValues: number[][];
  chartNames: string[];
  chartLabels: number[];
  status: GameStatus;
  liveTurnState: DiceSnapshot | null;
  justReconnected: boolean;
  // Client-only. A successful rejoin arms this for one socket. Only its first
  // full, live seat update supplies the token that makes the card visible.
  reconnectCatchUp: { socketId: string; gameplayToken: string | null } | null;
  pendingReconnectSession?: ReconnectSession | null;
  // Snapshot of this device's lifetime records, fetched once when a game
  // starts — i.e. strictly before this game's own endGameStats submission can
  // land. EndScreen diffs the post-game deviceStats against this to tell a
  // genuinely new personal record apart from merely tying an older one.
  preGameStats: PreGameStats | null;
  // The game as it stood the moment `finished` first went true, retained as
  // the identity anchor for device-stat acknowledgement guards after roster
  // changes and host promotion.
  finishedGameSnapshot: FinishedGameSnapshot | null;

  reset: () => void;
  clearPendingReconnect: () => void;
  cancelReconnect: (roomId?: string | null, name?: string | null) => void;
  retryActiveReconnect: (roomId: string, name: string) => boolean;
  init: (deviceId: string) => void;
  setMode: (mode: GameMode, options?: { resume?: boolean }) => void;
  addToast: (message: string) => void;
  removeToast: (id: number) => void;
  sendReaction: (emoji: string) => void;
  removeReaction: (id: number) => void;
  setDiceMode: (val: DiceMode) => void;
  setAudioEnabled: (val: boolean) => void;
  setAudioVolume: (val: number) => void;
  setHapticsEnabled: (val: boolean) => void;
  setMotionOverride: (val: boolean) => void;
  setCoachHintEnabled: (val: boolean) => void;
  updateConfig: (config: Partial<Pick<GameStore, ConfigKeys>>) => void;
  setWinningScore: (val: number) => void;
  setInitialCards: (val: InitialCards) => void;
  setRandomOrder: (val: boolean) => void;
  setTurnDuration: (val: number) => void;
  setReconnectTimeout: (val: number) => void;
  setEnforcedDiceMode: (val: DiceMode | null) => void;
  setRuleset: (val: Ruleset) => void;
  resetGeneralSettings: () => void;
  resetInitialCards: () => void;
  addPlayer: (name: string) => void;
  addBot: (personality: BotPersonality) => void;
  removePlayer: (name: string) => void;
  reorderPlayers: (newPlayers: Player[]) => void;
  changePlayerColor: (name: string, color: string) => void;
  changeMyColor: (newColor: string) => void;
  connectSocket: (url?: string) => void;
  joinRoom: (room: string, name: string, isReconnect?: boolean) => Promise<JoinRoomResponse>;
  leaveRoom: () => void;
  kickPlayer: (targetSocketId: string) => void;
  setLiveTurnState: (snapshot: DiceSnapshot | null) => void;
  pushState: (base: string, action: OnlineGameAction) => void;
  pushLiveTurnState: (snapshot: DiceSnapshot | null) => void;
  // Asks the SERVER for the next card of a classic chain and resolves what it
  // dealt, or null if it dealt nothing (refused, or no answer at all). Online
  // only — see drawCardMidTurn, which is what callers use.
  requestServerDraw: () => Promise<CardType | null>;
  startLocalTimers: () => void;
  stopLocalTimers: () => void;
  syncOnlineTimers: (serverRemaining?: number | null) => void;
  stopOnlineTimers: () => void;
  startGame: () => void;
  endGame: () => void;
  nextTurn: (scoreInput: number, isSuccess?: boolean, turnSummary?: TurnSummary) => void;
  // Classic chains: reveal the next card mid-turn after a tutto. Resolves the
  // drawn card, or null when nothing could be drawn.
  //
  // A promise because ONLINE the card is the server's to choose and has to be
  // asked for (requestServerDraw): a client that draws from its own copy of
  // the deck has already read the answer to the question the turn is asking.
  // Local play still draws locally and resolves immediately.
  drawCardMidTurn: () => Promise<CardType | null>;
  undo: () => void;
  setPreGameStats: (stats: PreGameStats | null) => void;
  sendOnlineStats: () => void;
}

// The canonical zustand "slices" helper: a slice creator gets the same
// set/get the composed store was built with (immer middleware included), and
// returns just its own subset of GameStore actions.
export type ImmerStateCreator<T> = StateCreator<GameStore, [['zustand/immer', never]], [], T>;
