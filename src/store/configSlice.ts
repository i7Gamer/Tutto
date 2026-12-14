import { localStore } from '../utils/storage';
import {
  DEFAULT_INITIAL_CARDS, DEFAULT_WINNING_SCORE, DEFAULT_TURN_DURATION, DEFAULT_RECONNECT_TIMEOUT,
} from '../utils/configValidation';
import { closeAudioContext } from '../utils/audioRuntime';
import { clampAudioVolume } from '../utils/audioVolume';
import { rememberHostEdits, validateOnlineConfig } from './persistence';
import { getSocket } from './socketRef';
import type { GameStore, ImmerStateCreator } from './storeTypes';

type ConfigSlice = Pick<GameStore,
  | 'setDiceMode' | 'setAudioEnabled' | 'setAudioVolume' | 'setHapticsEnabled' | 'setMotionOverride'
  | 'setCoachHintEnabled'
  | 'updateConfig' | 'setWinningScore' | 'setInitialCards' | 'setRandomOrder'
  | 'setTurnDuration' | 'setReconnectTimeout' | 'setEnforcedDiceMode' | 'setRuleset'
  | 'resetGeneralSettings' | 'resetInitialCards'
>;

function applyConfig(
  set: Parameters<ImmerStateCreator<ConfigSlice>>[0],
  get: () => GameStore,
  config: Parameters<GameStore['updateConfig']>[0],
  previousDeck?: GameStore['initialCards'],
) {
  // Same field-by-field validation the lobby applies when restoring a saved
  // online config — a defensive net here too, so a NaN/out-of-range value
  // can never reach the Immer draft even if a future call site skips its
  // own normalization (see LobbyShared.tsx's snapDisableableDuration).
  const validated = validateOnlineConfig(config);
  set((state) => { Object.assign(state, validated); });
  const s = get();
  rememberHostEdits(s, validated, previousDeck);
  const socket = getSocket();
  if (s.isOnline && s.isHost && s.roomId && socket) {
    socket.emit('updateConfig', {
      roomId: s.roomId,
      winningScore: s.winningScore,
      initialCards: s.initialCards,
      randomOrder: s.randomOrder,
      turnDuration: s.turnDuration,
      reconnectTimeout: s.reconnectTimeout,
      enforcedDiceMode: s.enforcedDiceMode,
      ruleset: s.ruleset,
    });
  }
}

export const createConfigSlice: ImmerStateCreator<ConfigSlice> = (set, get) => ({
  setDiceMode: (val) => {
    set({ diceMode: val });
    localStore.write('tutto_diceMode', val);
    // While the host is actively enforcing a mode, their own selector doubles
    // as "which mode to enforce" — keep the enforced value following it rather
    // than requiring a separate re-toggle of the checkbox.
    const s = get();
    if (s.isOnline && s.isHost && s.enforcedDiceMode !== null) {
      get().setEnforcedDiceMode(val);
    }
  },

  setAudioEnabled: (val) => {
    set({ audioEnabled: val });
    localStore.write('tutto_audioEnabled', String(val));
    if (!val) void closeAudioContext();
  },

  setAudioVolume: (val) => {
    // clampAudioVolume(NaN) resolves to DEFAULT_AUDIO_VOLUME, which is
    // MAX_AUDIO_VOLUME — fine for the parse side (parseStoredAudioVolume
    // reads null instead, "keep the default"), wrong for a live setter: an
    // unreadable value from here should leave the volume where it was, not
    // jump it to full (S-7).
    if (!Number.isFinite(val)) return;
    const volume = clampAudioVolume(val);
    set({ audioVolume: volume });
    localStore.write('tutto_audioVolume', String(volume));
  },

  setHapticsEnabled: (val) => {
    set({ hapticsEnabled: val });
    localStore.write('tutto_hapticsEnabled', String(val));
  },

  setMotionOverride: (val) => {
    set({ motionOverride: val });
    localStore.write('tutto_motionOverride', String(val));
  },

  setCoachHintEnabled: (val) => {
    set({ coachHintEnabled: val });
    localStore.write('tutto_coachHintEnabled', String(val));
  },

  updateConfig: (config) => applyConfig(set, get, config),
  setWinningScore: (val) => get().updateConfig({ winningScore: val }),
  setInitialCards: (val) => applyConfig(set, get, { initialCards: val }, get().initialCards),
  setRandomOrder: (val) => get().updateConfig({ randomOrder: val }),
  setTurnDuration: (val) => get().updateConfig({ turnDuration: val }),
  setReconnectTimeout: (val) => get().updateConfig({ reconnectTimeout: val }),
  setEnforcedDiceMode: (val) => get().updateConfig({ enforcedDiceMode: val }),
  setRuleset: (val) => get().updateConfig({ ruleset: val }),
  // Deliberately leaves ruleset (and enforcedDiceMode) alone: the reset button
  // lives inside the advanced panel and covers the numeric settings there —
  // the ruleset is a top-level gameplay choice with its own visible control.
  resetGeneralSettings: () => get().updateConfig({
    winningScore: DEFAULT_WINNING_SCORE,
    randomOrder: true,
    turnDuration: DEFAULT_TURN_DURATION,
    reconnectTimeout: DEFAULT_RECONNECT_TIMEOUT,
  }),
  resetInitialCards: () => get().updateConfig({ initialCards: { ...DEFAULT_INITIAL_CARDS } }),
});
