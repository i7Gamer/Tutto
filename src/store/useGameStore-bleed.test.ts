import { describe, it, expect, beforeEach } from 'vitest';
import { makePlayer } from '../testing/factories';
import { DEFAULT_INITIAL_CARDS } from '../utils/configValidation';
import { blockStorage, restoreStorage } from '../testing/storageStubs';
import { useGameStore, _resetTimersForTests } from './useGameStore';

describe('useGameStore configuration separation', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useGameStore.getState().reset();
    _resetTimersForTests();
  });

  it('separates local and online configuration', () => {
    // Start local
    useGameStore.getState().setMode('local');
    // Change a setting
    useGameStore.getState().updateConfig({ winningScore: 7000 });
    expect(useGameStore.getState().winningScore).toBe(7000);

    // Switch to online
    useGameStore.getState().setMode('online');
    // Should be default because no online save exists
    expect(useGameStore.getState().winningScore).toBe(6000);

    // Change online setting
    useGameStore.getState().updateConfig({ winningScore: 9000 });
    expect(useGameStore.getState().winningScore).toBe(9000);

    // Switch to local
    useGameStore.getState().setMode('local');
    // Should restore local save
    expect(useGameStore.getState().winningScore).toBe(7000);
  });
});

describe('saved defaults for the next hosted room', () => {
  const key = 'tutto_online_config';
  const saved = () => JSON.parse(localStorage.getItem(key) ?? 'null');

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useGameStore.getState().reset();
    useGameStore.getState().setMode('online');
  });

  it('saves explicit host settings, including clearing a pin and disabling timers', () => {
    useGameStore.setState({ roomId: 'MINE', isHost: true });
    const game = useGameStore.getState();
    game.setRuleset('classic');
    game.setInitialCards({ '200': 6 });
    game.setWinningScore(8000);
    game.setTurnDuration(0);
    game.setReconnectTimeout(0);
    game.setEnforcedDiceMode('digital');
    game.setDiceMode('physical');
    expect(saved().enforcedDiceMode).toBe('physical');
    game.setEnforcedDiceMode(null);
    game.setRandomOrder(false);
    expect(saved()).toEqual({
      ruleset: 'classic', initialCards: { '200': 6 }, winningScore: 8000,
      turnDuration: 0, reconnectTimeout: 0, enforcedDiceMode: null, randomOrder: false,
    });
  });

  it('does not adopt the room on promotion, sync, or return to the lobby; edits merge only the chosen fields', () => {
    const own = { ruleset: 'classic', enforcedDiceMode: 'physical', initialCards: { '300': 2 } };
    localStorage.setItem(key, JSON.stringify(own));
    useGameStore.setState({ roomId: 'THEIRS', isHost: false, ruleset: 'modernized', enforcedDiceMode: null });
    useGameStore.setState({ isHost: true });
    useGameStore.setState({ winningScore: 14000 });
    useGameStore.setState({ status: 'playing' });
    useGameStore.setState({ status: 'lobby' });
    expect(saved()).toEqual(own);
    useGameStore.getState().setWinningScore(9000);
    expect(saved()).toEqual({ ...own, winningScore: 9000 });
    expect(useGameStore.getState()).toMatchObject({ ruleset: 'modernized', enforcedDiceMode: null, winningScore: 9000 });
  });

  it('keeps the live state on online reselection while seated, then restores defaults off-seat', () => {
    const own = { ruleset: 'classic', winningScore: 8000, initialCards: { '200': 9 } };
    localStorage.setItem(key, JSON.stringify(own));
    const { setMode } = useGameStore.getState();
    useGameStore.setState({ roomId: 'THEIRS', isHost: false, winningScore: 7000 });
    const guest = useGameStore.getState();
    setMode('online');
    expect(useGameStore.getState()).toBe(guest);
    useGameStore.setState({ isHost: true });
    const promoted = useGameStore.getState();
    setMode('online');
    expect(useGameStore.getState()).toBe(promoted);
    useGameStore.setState({ status: 'playing' });
    const playing = useGameStore.getState();
    setMode('online');
    expect(useGameStore.getState()).toBe(playing);
    useGameStore.setState({ roomId: null, isHost: false, status: 'lobby' });
    setMode('online');
    expect(useGameStore.getState()).toMatchObject(own);
  });

  it('merges edited counts into a personal deck, but resets the entire deck on request', () => {
    localStorage.setItem(key, JSON.stringify({ initialCards: { '200': 9, x2: 2 } }));
    useGameStore.setState({ roomId: 'THEIRS', isHost: true, initialCards: { '200': 5, '300': 5, x2: 8 } });
    const game = useGameStore.getState();
    game.setInitialCards({ '200': 5, '300': 7, x2: 0 });
    expect(saved().initialCards).toEqual({ '200': 9, '300': 7, x2: 0 });
    expect(useGameStore.getState().initialCards).toEqual({ '200': 5, '300': 7, x2: 0 });
    game.resetInitialCards();
    expect(saved().initialCards).toEqual(DEFAULT_INITIAL_CARDS);
  });

  it('starts count edits from my default deck and never saves an empty merged deck', () => {
    useGameStore.setState({ roomId: 'THEIRS', isHost: true, initialCards: { '200': 3, '300': 2 } });
    const game = useGameStore.getState();
    game.setInitialCards({ '200': 3, '300': 7 });
    expect(saved().initialCards).toEqual({ ...DEFAULT_INITIAL_CARDS, '300': 7 });
    localStorage.setItem(key, JSON.stringify({ initialCards: { '200': 9 } }));
    game.setInitialCards({ '200': 0, '300': 7 });
    expect(saved().initialCards).toEqual({ '200': 9 });
    expect(useGameStore.getState().initialCards).toEqual({ '200': 0, '300': 7 });
  });

  it.each([
    { count: 0, savedCount: 1 }, // removing the 200s would leave only Stops at home
    { count: 4, savedCount: 4 }, // a playable edit still carries over
  ])('keeps a playable personal deck when setting the inherited 200 count to $count', ({ count, savedCount }) => {
    localStorage.setItem(key, JSON.stringify({ initialCards: { Stop: 1, '200': 1 } }));
    useGameStore.setState({ roomId: 'THEIRS', isHost: false, initialCards: { '200': 2, '300': 3 } });
    useGameStore.setState({ isHost: true });
    useGameStore.getState().setInitialCards({ '200': count, '300': 3 });
    expect(useGameStore.getState().initialCards).toEqual({ '200': count, '300': 3 });
    expect(saved().initialCards).toEqual({ Stop: 1, '200': savedCount });
  });

  it('remembers a valid local choice, not a subsequent correction or a stale edit after losing host', () => {
    useGameStore.setState({ roomId: 'MINE', isHost: true });
    const game = useGameStore.getState();
    game.setWinningScore(8000);
    // updateConfig has no acknowledgement. A later authoritative room state
    // replaces the live score, not the preference for our next table.
    useGameStore.setState({ winningScore: 6000 });
    expect(useGameStore.getState().winningScore).toBe(6000);
    expect(saved()).toEqual({ winningScore: 8000 });
    useGameStore.setState({ isHost: false });
    game.setWinningScore(7000);
    expect(saved()).toEqual({ winningScore: 8000 });
  });

  it('remembers a manual order without saving any seats or inherited settings', () => {
    const players = [makePlayer({ name: 'Alice' }), makePlayer({ name: 'Bob' })];
    useGameStore.setState({ roomId: 'THEIRS', players, isHost: true, ruleset: 'classic' });
    expect(saved()).toBeNull();
    useGameStore.getState().reorderPlayers([players[1], players[0]]);
    expect(saved()).toEqual({ randomOrder: false });
  });

  it('ignores changes outside a seated host lobby', () => {
    const game = useGameStore.getState();
    useGameStore.setState({ isHost: true, roomId: null });
    game.setWinningScore(7000);
    useGameStore.setState({ roomId: 'THEIRS', isHost: false });
    game.setRuleset('classic');
    useGameStore.setState({ status: 'playing', isHost: true });
    game.setRandomOrder(false);
    game.setMode('local');
    game.setWinningScore(8000);
    expect(saved()).toBeNull();
  });

  it('still applies a host edit when device storage is blocked', () => {
    useGameStore.setState({ roomId: 'MINE', isHost: true });
    blockStorage('localStorage');
    try {
      useGameStore.getState().setRuleset('classic');
      expect(useGameStore.getState().ruleset).toBe('classic');
    } finally {
      restoreStorage();
    }
  });

  it('validates old and new fields and tolerates a malformed previous save', () => {
    useGameStore.setState({ roomId: 'MINE', isHost: true });
    const game = useGameStore.getState();
    localStorage.setItem(key, '{bad');
    game.setRuleset('classic');
    expect(saved()).toEqual({ ruleset: 'classic' });
    localStorage.setItem(key, JSON.stringify({ ruleset: 'classic', turnDuration: -1, players: ['guest'] }));
    game.updateConfig({ winningScore: 7000, initialCards: { Stop: 0 } });
    expect(saved()).toEqual({ ruleset: 'classic', winningScore: 7000 });
    game.setWinningScore(Number.NaN);
    expect(saved()).toEqual({ ruleset: 'classic', winningScore: 7000 });
  });
});
