import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalTurnSummary } from '../../server/gameActionAuthority';
import type { Room } from '../../server/roomTypes';
import { _resetTimersForTests, useGameStore } from '../store/useGameStore';
import { makePlayer } from '../testing/factories';
import type { CardType, Player } from '../types';
import { MAX_SCORE_MAGNITUDE } from '../utils/configValidation';
import { buildTurnKey, DICE_TURN_STATE_KEY, PHYSICAL_TURN_STATE_KEY } from '../utils/diceTurnState';
import { onlineDiceTotalCeiling } from '../utils/onlineTurnScore';
import { CARD_FLIP_MS } from '../utils/uiTimings';
import Game from './Game';

const controls = vi.hoisted(() => ({
  draw: undefined as (() => void) | undefined,
  bank: undefined as (() => void) | undefined,
}));
vi.mock('./game/GameControls', async (importOriginal) => {
  const { default: GameControls } = await importOriginal<typeof import('./game/GameControls')>();
  return {
    default: (props: ComponentProps<typeof GameControls>) => {
      controls.draw = props.onDrawNextCard;
      controls.bank = props.handleNextTurn;
      return <GameControls {...props} />;
    },
  };
});
vi.mock('framer-motion', async (importOriginal) => ({
  ...await importOriginal<typeof import('framer-motion')>(),
  // DOM focus during an actual exit is covered separately in the browser.
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock('../utils/soundEffects', () => ({
  playBuzzer: vi.fn(), playSuccess: vi.fn(), playCardSwoosh: vi.fn(),
  vibrateYourTurn: vi.fn(), vibrateTurnUrgent: vi.fn(),
}));

const input = () => screen.getByPlaceholderText('game.controls.scorePlaceholder');
const edit = (value: string) => fireEvent.change(input(), { target: { value } });
const draw = async () => {
  await act(async () => { fireEvent.click(screen.getByTestId('physical-draw-next-card')); });
  act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
};
const yes = () => fireEvent.click(screen.getByRole('button', { name: 'game.controls.yes' }));
const bank = () => fireEvent.click(screen.getByRole('button', { name: 'game.controls.nextTurn' }));
const cached = () => localStorage.getItem(PHYSICAL_TURN_STATE_KEY);
const nextTurn = vi.fn<ReturnType<typeof useGameStore.getState>['nextTurn']>();
const drawFromDeck = vi.fn(useGameStore.getInitialState().drawCardMidTurn);

function expectCanonicalBank(dealtThisTurn: CardType[], score: number) {
  expect(nextTurn).toHaveBeenCalledTimes(1);
  const [acceptedScore, success, summary] = nextTurn.mock.calls[0];
  expect([acceptedScore, success]).toEqual([score, true]);
  expect(canonicalTurnSummary({ dealtThisTurn } as Room, summary, acceptedScore, success === true)).not.toBeNull();
  return summary;
}

beforeEach(() => {
  vi.useFakeTimers();
  useGameStore.getState().reset();
  _resetTimersForTests();
  localStorage.clear();
  sessionStorage.clear();
  nextTurn.mockClear();
  drawFromDeck.mockClear();
  controls.draw = undefined;
  controls.bank = undefined;
  useGameStore.setState({
    mode: 'local', isOnline: false, roomId: null, status: 'playing',
    currentPlayerIndex: 0, players: [makePlayer({ name: 'Alice' }), makePlayer({ name: 'Bob' })],
    round: 2, ruleset: 'classic', diceMode: 'physical', enforcedDiceMode: null,
    initialCards: {}, nextTurn, drawCardMidTurn: drawFromDeck,
  });
});
afterEach(() => {
  _resetTimersForTests();
  vi.useRealTimers();
});

describe('Classic physical Draw and Bank edges', () => {
  it.each(['0', '1'])('does not complete an opening x2 from an entered %s', async (value) => {
    useGameStore.setState({ currentCard: 'x2', cards: ['300'] });
    render(<Game />);
    edit(value);
    const before = cached();
    await draw();

    expect(drawFromDeck).not.toHaveBeenCalled();
    expect(useGameStore.getState()).toMatchObject({ currentCard: 'x2', cards: ['300'] });
    expect(cached()).toBe(before);
    expect(input()).toHaveValue(Number(value));

    edit('600');
    await draw();
    expect(drawFromDeck).toHaveBeenCalledTimes(1);
    edit('950');
    expect(input()).toHaveValue(950);
    bank();
    expect(expectCanonicalBank(['x2', '300'], 950)?.outcomes).toEqual([
      { card: 'x2', scoreBefore: 0, scoreAfter: 600, tuttos: 1 },
      { card: '300', scoreBefore: 600, scoreAfter: 950, tuttos: 0 },
    ]);
  });

  it.each([['Kniffel', 2000], ['Plus_Minus', 1000]] as const)(
    'refuses to bank an edited noncanonical %s award without discarding the journal',
    async (card, award) => {
      const addToast = vi.fn();
      useGameStore.setState({ currentCard: '200', cards: [card, '300'], addToast });
      render(<Game />);
      edit('500');
      await draw();
      yes();
      const total = 500 + award;
      expect(input()).toHaveValue(total);

      edit(String(total + 100));
      const before = cached();
      bank();

      expect(nextTurn).not.toHaveBeenCalled();
      expect(addToast).toHaveBeenCalledWith('game.controls.bankExactTotal');
      expect(input()).toHaveValue(total + 100);
      expect(cached()).toBe(before);
      expect(useGameStore.getState()).toMatchObject({ currentCard: card, cards: ['300'] });

      edit(String(total));
      bank();
      expect(expectCanonicalBank(['200', card], total)?.plusMinusScores).toEqual(card === 'Plus_Minus' ? [500] : []);
      expect(cached()).toBeNull();
    },
  );

  it('does not let the previous score panel bank while the newly dealt Kniffel is unanswered', async () => {
    useGameStore.setState({ currentCard: '200', cards: ['Kniffel', '300'] });
    render(<Game />);
    edit('500');
    const oldBank = controls.bank;
    expect(oldBank).toBeDefined();

    await draw();
    const before = cached();
    // An Enter on the exiting input dispatches this same retained callback.
    act(() => { oldBank?.(); });

    expect(nextTurn).not.toHaveBeenCalled();
    expect(cached()).toBe(before);
    expect(screen.getByRole('button', { name: 'game.controls.yes' })).toBeInTheDocument();

    yes();
    bank();
    expectCanonicalBank(['200', 'Kniffel'], 2500);
  });

  it.each([['Kniffel', 2000], ['Plus_Minus', 1000]] as const)(
    'does not let the earlier %s Bank answer a newly dealt card with the same label',
    async (card, award) => {
      useGameStore.setState({ currentCard: '200', cards: [card, card, '300'] });
      render(<Game />);
      edit('500');
      await draw();
      yes();
      const oldBank = controls.bank;
      expect(oldBank).toBeDefined();

      await draw();
      const before = cached();
      expect(JSON.parse(before ?? 'null').cards).toEqual([
        { card: '200', completed: true }, { card, completed: true }, { card, completed: false },
      ]);
      act(() => { oldBank?.(); });

      expect(nextTurn).not.toHaveBeenCalled();
      expect(cached()).toBe(before);
      expect(screen.getByRole('button', { name: 'game.controls.yes' })).toBeInTheDocument();

      yes();
      expect(input()).toHaveValue(500 + 2 * award);
      bank();
      expectCanonicalBank(['200', card, card], 500 + 2 * award);
    },
  );

  it('checks the live completed flag without requiring an outcome journal in an older save', async () => {
    useGameStore.setState({ currentCard: 'Plus_Minus', cards: ['Plus_Minus', '300'] });
    localStorage.setItem(PHYSICAL_TURN_STATE_KEY, JSON.stringify({
      turnKey: buildTurnKey(null, 2, 0, 'Plus_Minus', 'classic'),
      cards: [{ card: '200', completed: true }, { card: 'Plus_Minus', completed: true }],
      plusMinusScores: [500], awaitingChoice: true, scoreInput: '1500',
    }));
    render(<Game />);
    const oldBank = controls.bank;
    expect(oldBank).toBeDefined();
    await draw();

    const before = cached();
    expect(JSON.parse(before ?? 'null')).not.toHaveProperty('outcomes');
    act(() => { oldBank?.(); });

    expect(nextTurn).not.toHaveBeenCalled();
    expect(cached()).toBe(before);

    yes();
    expect(input()).toHaveValue(2500);
    edit('2501'); // This older saved chain never recorded an authoritative carry.
    bank();
    expect(nextTurn).toHaveBeenCalledExactlyOnceWith(2501, true, expect.objectContaining({
      cards: [{ card: '200', completed: true }, { card: 'Plus_Minus', completed: true }, { card: 'Plus_Minus', completed: true }],
      plusMinusScores: [500, 1500],
    }));
  });

  it('allows only the exact Plus/Minus award when its carry is recorded', async () => {
    useGameStore.setState({ currentCard: '200', cards: ['Plus_Minus', '300'] });
    render(<Game />);
    edit('500');
    await draw();
    yes();
    expect(input()).toHaveValue(1500);

    edit('1501');
    const before = cached();
    await draw();
    expect(drawFromDeck).toHaveBeenCalledTimes(1);
    expect(cached()).toBe(before);

    edit('1500');
    await draw();
    expect(drawFromDeck).toHaveBeenCalledTimes(2);
    expect(JSON.parse(cached() ?? 'null')).toMatchObject({
      plusMinusScores: [500],
      outcomes: [
        { card: '200', scoreBefore: 0, scoreAfter: 500, tuttos: 1 },
        { card: 'Plus_Minus', scoreBefore: 500, scoreAfter: 1500, tuttos: 1 },
        { card: '300', scoreBefore: 1500, scoreAfter: 1500, tuttos: 0 },
      ],
    });
  });

  it('does not spend a card when the doubled carry necessarily exceeds the score limit', async () => {
    const addToast = vi.fn();
    useGameStore.setState({ currentCard: '200', cards: ['x2', '300'], addToast });
    render(<Game />);
    edit(String(MAX_SCORE_MAGNITUDE - 100));
    await draw();
    edit(String(MAX_SCORE_MAGNITUDE));
    const before = cached();
    await draw();

    expect(drawFromDeck).toHaveBeenCalledTimes(1);
    expect(cached()).toBe(before);
    expect(useGameStore.getState()).toMatchObject({ currentCard: 'x2', cards: ['300'] });
    expect(addToast).toHaveBeenCalledWith('game.controls.drawTotalOverLimit');
  });

  it('keeps legacy corrections when the cache does not contain an outcome journal', async () => {
    useGameStore.setState({ currentCard: 'Plus_Minus', cards: ['300'] });
    localStorage.setItem(PHYSICAL_TURN_STATE_KEY, JSON.stringify({
      turnKey: buildTurnKey(null, 2, 0, 'Plus_Minus', 'classic'),
      cards: [{ card: '200', completed: true }, { card: 'Plus_Minus', completed: false }],
      plusMinusScores: [], awaitingChoice: false, scoreInput: '500',
    }));
    render(<Game />);
    yes();
    expect(input()).toHaveValue(1500);

    edit('999');
    await draw();
    expect(drawFromDeck).not.toHaveBeenCalled();
    edit('1501');
    await draw();
    expect(drawFromDeck).toHaveBeenCalledTimes(1);
    expect(JSON.parse(cached() ?? 'null')).toMatchObject({ plusMinusScores: [500] });
    expect(JSON.parse(cached() ?? 'null')).not.toHaveProperty('outcomes');
  });

  it.each(['Feuerwerk', 'Stop', 'Kleeblatt'] as const)(
    'does not let an old score panel spend a card on terminal %s',
    async (terminal) => {
      useGameStore.setState({ currentCard: '200', cards: [terminal, '300'] });
      render(<Game />);
      edit('500');
      const oldDraw = controls.draw;
      expect(oldDraw).toBeDefined();
      await draw();
      expect(useGameStore.getState()).toMatchObject({ currentCard: terminal, cards: ['300'] });
      expect(screen.queryByTestId('physical-draw-next-card')).not.toBeInTheDocument();

      const pendingJournal = cached();
      await act(async () => { oldDraw?.(); controls.draw?.(); });
      expect(drawFromDeck).toHaveBeenCalledTimes(1);
      expect(cached()).toBe(pendingJournal);
      expect(useGameStore.getState()).toMatchObject({ currentCard: terminal, cards: ['300'] });
    },
  );
});

describe('settled physical chains', () => {
  const seedLegacyOnlineTurn = ({
    active = makePlayer({ id: 'bob-seat', name: 'Bob' }),
    myName = active.name,
    onlineActionPending = false,
  }: { active?: Player; myName?: string; onlineActionPending?: boolean } = {}) => {
    const roomId = 'CLASSIC-ROOM';
    const cara = makePlayer({ id: 'cara-seat', name: 'Cara' });
    useGameStore.setState({
      roomId, mode: 'online', isOnline: true, myName, onlineActionPending,
      players: [active, cara], currentCard: '300', currentPlayerIndex: 0,
    });
    const journal = {
      turnKey: buildTurnKey(roomId, 2, 0, '300', 'classic'),
      cards: [{ card: '200', completed: true }, { card: '300', completed: false }],
      outcomes: [
        { card: '200', scoreBefore: 0, scoreAfter: 500, tuttos: 1 },
        { card: '300', scoreBefore: 500, scoreAfter: 500, tuttos: 0 },
      ],
      plusMinusScores: [], awaitingChoice: false, scoreInput: '800',
    };
    localStorage.setItem(PHYSICAL_TURN_STATE_KEY, JSON.stringify(journal));
    return { roomId, cara, journal };
  };

  it('adopts a matching pre-upgrade save under the stable id and clears it for a new player at the same index', () => {
    const { roomId, cara, journal } = seedLegacyOnlineTurn();

    const view = render(<Game />);
    expect(input()).toHaveValue(800);
    expect(JSON.parse(cached() ?? 'null')).toEqual({
      ...journal, turnKey: buildTurnKey(roomId, 2, 'player:bob-seat', '300', 'classic'),
    });

    view.unmount();
    render(<Game />);
    expect(input()).toHaveValue(800);
    const oldBank = controls.bank;
    expect(oldBank).toBeDefined();

    // A genuine turn change can occupy the same numeric index when its
    // player leaves; the next player can even be dealt the same card label.
    act(() => {
      useGameStore.setState({ players: [cara], currentPlayerIndex: 0 });
      oldBank?.();
    });
    expect(nextTurn).not.toHaveBeenCalled();
    expect(cached()).toBeNull();
  });

  it('keeps the active player’s legacy score and chain when Game remounts during a pending online action', () => {
    const { roomId, journal } = seedLegacyOnlineTurn({ onlineActionPending: true });
    render(<Game />);

    expect(screen.queryByPlaceholderText('game.controls.scorePlaceholder')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'game.controls.nextTurn' })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(nextTurn).not.toHaveBeenCalled();
    expect(JSON.parse(cached() ?? 'null')).toEqual({
      ...journal, turnKey: buildTurnKey(roomId, 2, 'player:bob-seat', '300', 'classic'),
    });

    // A rejected/settled action leaves the same player and deal in place.
    act(() => { useGameStore.setState({ onlineActionPending: false }); });
    expect(input()).toHaveValue(800);
    bank();
    expect(expectCanonicalBank(['200', '300'], 800)?.cards).toEqual(journal.cards);
  });

  it('does not adopt an index-stamped save when watching another active player with an ID', () => {
    seedLegacyOnlineTurn({ myName: 'Cara' });
    render(<Game />);

    expect(screen.queryByPlaceholderText('game.controls.scorePlaceholder')).not.toBeInTheDocument();
    expect(cached()).toBeNull();
    expect(nextTurn).not.toHaveBeenCalled();
  });

  it('still restores by seat index when the active player has no ID', () => {
    const { journal } = seedLegacyOnlineTurn({ active: makePlayer({ name: 'Bob' }) });
    render(<Game />);

    expect(input()).toHaveValue(800);
    expect(JSON.parse(cached() ?? 'null')).toEqual(journal);
    bank();
    expect(expectCanonicalBank(['200', '300'], 800)?.cards).toEqual(journal.cards);
  });

  it('does not cache an old draw reply after the active turn has changed', async () => {
    const oldPlayer = makePlayer({ id: 'old-seat', name: 'Alice' });
    const newPlayer = makePlayer({ id: 'new-seat', name: 'Bob' });
    let settleDraw!: (card: CardType) => void;
    const pendingDraw = new Promise<CardType>(resolve => { settleDraw = resolve; });
    useGameStore.setState({
      mode: 'online', isOnline: true, roomId: 'DRAW-ROOM', myName: 'Alice',
      players: [oldPlayer, newPlayer], currentPlayerIndex: 0, currentCard: '200',
      drawCardMidTurn: () => pendingDraw,
    });
    render(<Game />);
    edit('500');
    fireEvent.click(screen.getByTestId('physical-draw-next-card'));
    act(() => { useGameStore.setState({ players: [newPlayer], currentPlayerIndex: 0 }); });

    await act(async () => { settleDraw('300'); });
    expect(cached()).toBeNull();
  });

  it.each([1, 2])('Undo restores every dealt card in order after %i settled draws offline', async (draws) => {
    const undealt: CardType[] = ['500', '500', '600'];
    useGameStore.setState({
      currentCard: '200', cards: undealt, currentPlayerIndex: 1, round: 1, finished: false,
      previousPlayerName: 'Alice', previousCard: '300', previousScore: 0,
    });
    const view = render(<Game />);
    edit('600');
    await draw();
    if (draws === 2) {
      edit('1200');
      await draw(); // Two identical card labels still represent two physical draws.
      view.unmount();
      useGameStore.setState({ liveTurnState: null });
      render(<Game />); // The physical cache, not the digital dice cache, resumes the chain.
    }
    expect(localStorage.getItem(DICE_TURN_STATE_KEY)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'game.controls.undo' }));
    fireEvent.click(screen.getByText('common.confirm'));

    expect(useGameStore.getState()).toMatchObject({
      currentPlayerIndex: 0, currentCard: '300', cards: ['200', ...undealt], liveTurnState: null,
    });
    expect(cached()).toBeNull();
    expect(localStorage.getItem(DICE_TURN_STATE_KEY)).toBeNull();
  });

  it.each([false, true])('abandons only the final Plus/Minus when banking an empty score (prior award: %s)', async (priorAward) => {
    useGameStore.setState({ currentCard: 'Plus_Minus', cards: ['Plus_Minus', '300'] });
    render(<Game />);
    yes();
    if (priorAward) { await draw(); yes(); }
    edit('');
    bank();

    expect(nextTurn).toHaveBeenCalledTimes(1);
    const [score, success, summary] = nextTurn.mock.calls[0];
    const dealt: CardType[] = priorAward ? ['Plus_Minus', 'Plus_Minus'] : ['Plus_Minus'];
    expect([score, success]).toEqual([0, false]);
    expect(summary?.plusMinusScores).toEqual(priorAward ? [0] : []);
    expect(summary?.outcomes?.at(-1)).toEqual({
      card: 'Plus_Minus', scoreBefore: priorAward ? 1000 : 0, scoreAfter: priorAward ? 1000 : 0, tuttos: 0,
    });
    expect(summary?.forfeitedScore ?? 0).toBe(priorAward ? 1000 : 0);
    expect(canonicalTurnSummary({ dealtThisTurn: dealt } as Room, summary, score, success === true)).not.toBeNull();
  });

  it('keeps the journal and input when a positive bank is below the carry, then accepts a legal correction', async () => {
    const addToast = vi.fn();
    useGameStore.setState({ currentCard: '200', cards: ['500', '300'], addToast });
    render(<Game />);
    edit('600');
    await draw();
    edit('100');
    const before = cached();
    bank();
    expect(nextTurn).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith('game.controls.bankMinimumTotal');
    expect(input()).toHaveValue(100);
    expect(cached()).toBe(before);
    edit('700');
    bank();
    expectCanonicalBank(['200', '500'], 700);
  });

  it('forfeits the prior carry, without banking any of it, when a later ordinary score is cleared', async () => {
    useGameStore.setState({ currentCard: '200', cards: ['500', '300'] });
    render(<Game />);
    edit('600');
    await draw();
    edit('');
    bank();
    expect(nextTurn).toHaveBeenCalledTimes(1);
    const [score, success, summary] = nextTurn.mock.calls[0];
    expect([score, success]).toEqual([0, false]);
    expect(summary?.forfeitedScore).toBe(600);
    expect(summary?.outcomes?.at(-1)).toEqual({ card: '500', scoreBefore: 600, scoreAfter: 600, tuttos: 0 });
    expect(canonicalTurnSummary({ dealtThisTurn: ['200', '500'] } as Room, summary, score, success === true)).not.toBeNull();
  });
});

describe('online physical score preflight', () => {
  const openingMaximum = 2_600;
  const openingTotal = 500;
  const seedOnline = (card: CardType, nextCard?: CardType, ruleset: 'classic' | 'modernized' = 'classic') => {
    const addToast = vi.fn();
    const deal = vi.fn(async () => {
      if (!nextCard) return null;
      useGameStore.setState({ currentCard: nextCard });
      return nextCard;
    });
    useGameStore.setState({
      mode: 'online', isOnline: true, roomId: 'TEST', myName: 'Alice',
      currentCard: card, ruleset, drawCardMidTurn: deal,
      pushLiveTurnState: vi.fn(), addToast,
    });
    return { addToast, deal };
  };

  it('leaves the card and typed total alone on a Draw typo and can draw after correction', async () => {
    const { deal, addToast } = seedOnline('600', 'x2');
    render(<Game />);
    edit(String(openingMaximum + 1));
    const typoJournal = cached();
    await draw();

    expect(deal).not.toHaveBeenCalled();
    expect(useGameStore.getState().currentCard).toBe('600');
    expect(input()).toHaveValue(openingMaximum + 1);
    expect(cached()).toBe(typoJournal);
    expect(addToast).toHaveBeenCalledWith('game.controls.onlineScoreMaximumTotal');

    edit(String(openingMaximum));
    await draw();
    expect(deal).toHaveBeenCalledTimes(1);
    expect(useGameStore.getState().currentCard).toBe('x2');
    expect(JSON.parse(cached() ?? 'null').outcomes).toEqual([
      { card: '600', scoreBefore: 0, scoreAfter: openingMaximum, tuttos: 1 },
      { card: 'x2', scoreBefore: openingMaximum, scoreAfter: openingMaximum, tuttos: 0 },
    ]);
  });

  it('preserves the carried x2 journal on a Bank typo and submits the corrected total', async () => {
    const { deal, addToast } = seedOnline('600', 'x2');
    render(<Game />);
    edit(String(openingMaximum));
    await draw();
    const x2Maximum = 2 * (openingMaximum + 2_000);
    edit(String(x2Maximum + 1));
    const typoJournal = cached();
    bank();

    expect(deal).toHaveBeenCalledTimes(1);
    expect(nextTurn).not.toHaveBeenCalled();
    expect(input()).toHaveValue(x2Maximum + 1);
    expect(cached()).toBe(typoJournal);
    expect(addToast).toHaveBeenCalledWith('game.controls.onlineScoreMaximumTotal');

    edit(String(x2Maximum));
    bank();
    expect(expectCanonicalBank(['600', 'x2'], x2Maximum)?.outcomes).toEqual([
      { card: '600', scoreBefore: 0, scoreAfter: openingMaximum, tuttos: 1 },
      { card: 'x2', scoreBefore: openingMaximum, scoreAfter: x2Maximum, tuttos: 0 },
    ]);
    expect(cached()).toBeNull();
  });

  it('checks the adjusted Modernized score without discarding the input or bonus checkbox', () => {
    const { addToast } = seedOnline('x2', undefined, 'modernized');
    render(<Game />);
    const bonus = screen.getByRole('checkbox', { name: 'game.controls.applyBonus' });
    fireEvent.click(bonus);
    edit('2001');
    bank();

    expect(nextTurn).not.toHaveBeenCalled();
    expect(input()).toHaveValue(2001);
    expect(bonus).toBeChecked();
    expect(addToast).toHaveBeenCalledWith('game.controls.onlineScoreMaximumTotal');

    edit('2000');
    bank();
    expect(nextTurn).toHaveBeenCalledExactlyOnceWith(4000, true);
  });

  it('lets a deliberate Bust discard a typo but retain the known prior carry', async () => {
    seedOnline('200', '300');
    render(<Game />);
    edit(String(openingTotal));
    await draw();
    edit(String(openingTotal + 2_300 + 1));

    fireEvent.click(screen.getByTestId('physical-bust'));
    expect(nextTurn).toHaveBeenCalledTimes(1);
    const [score, success, summary] = nextTurn.mock.calls[0];
    expect([score, success]).toEqual([0, false]);
    expect(summary).toMatchObject({
      ended: 'null', forfeitedScore: openingTotal,
      outcomes: [
        { card: '200', scoreBefore: 0, scoreAfter: openingTotal, tuttos: 1 },
        { card: '300', scoreBefore: openingTotal, scoreAfter: openingTotal, tuttos: 0 },
      ],
    });
    expect(canonicalTurnSummary({ dealtThisTurn: ['200', '300'] } as Room, summary, score, false)).not.toBeNull();
  });

  it('keeps an over-limit Kleeblatt Yes and lets the player correct the total before claiming the win', async () => {
    const { addToast } = seedOnline('200', 'Kleeblatt');
    const view = render(<Game />);
    edit(String(openingTotal));
    await draw();

    const kleeblattCeiling = onlineDiceTotalCeiling('Kleeblatt', openingTotal);
    const onePointOver = kleeblattCeiling + 1;
    // A retained score input can survive a reload on the Yes/No card.
    const journal = JSON.parse(cached() ?? 'null');
    view.unmount();
    localStorage.setItem(PHYSICAL_TURN_STATE_KEY, JSON.stringify({ ...journal, scoreInput: String(onePointOver) }));
    render(<Game />);
    const before = cached();
    expect(screen.queryByPlaceholderText('game.controls.scorePlaceholder')).toBeNull();
    yes();

    expect(nextTurn).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith('game.controls.onlineScoreMaximumTotal');
    expect(useGameStore.getState().currentCard).toBe('Kleeblatt');
    expect(cached()).toBe(before);
    expect(input()).toHaveValue(onePointOver);
    expect(screen.queryByRole('button', { name: 'game.controls.nextTurn' })).toBeNull();
    expect(screen.queryByTestId('physical-draw-next-card')).toBeNull();

    const belowCarry = openingTotal - 1;
    edit(String(belowCarry));
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(nextTurn).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledWith('game.controls.bankMinimumTotal');
    expect(input()).toHaveValue(belowCarry);

    edit(String(kleeblattCeiling));
    yes();

    expect(expectCanonicalBank(['200', 'Kleeblatt'], 0)?.outcomes?.at(-1)).toMatchObject({
      card: 'Kleeblatt', scoreBefore: openingTotal, scoreAfter: kleeblattCeiling,
    });
    expect(cached()).toBeNull();
  });

  it('preserves the physical Kleeblatt Yes format with a carried subtotal', async () => {
    seedOnline('200', 'Kleeblatt');
    render(<Game />);
    edit(String(openingTotal));
    await draw();

    yes();
    expect(expectCanonicalBank(['200', 'Kleeblatt'], 0)).toMatchObject({
      ended: 'banked',
      outcomes: [
        { card: '200', scoreBefore: 0, scoreAfter: openingTotal, tuttos: 1 },
        { card: 'Kleeblatt', scoreBefore: openingTotal, scoreAfter: openingTotal, tuttos: 2 },
      ],
    });
  });
});
