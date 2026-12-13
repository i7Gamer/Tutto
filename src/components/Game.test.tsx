import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ReactNode } from 'react';
// AnimatePresence as a pass-through: this file runs on fake timers, under which
// framer-motion's frames never advance, so a dismissed dialog's exit animation
// (ModalShell) would never finish and the panel would never leave the DOM.
// Nothing here asserts on the animation itself — ModalShell.motion.test does.
vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('framer-motion')>()),
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
import { Profiler } from 'react';
import '@testing-library/jest-dom';
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, type Mock } from 'vitest';
import Game from './Game';
import { useGameStore, _resetTimersForTests } from '../store/useGameStore';
import { MAX_CHAIN_CARDS, type TurnSummary } from '../types';
import { STOP_CARD_AUTO_CONTINUE_MS, CARD_FLIP_MS, BOT_OPEN_DELAY_MS } from '../utils/uiTimings';
import { vibrateYourTurn, vibrateTurnUrgent } from '../utils/soundEffects';
import { makePlayer, makeDiceSnapshot, makeHistoryEntry, mockFetchJson, nonNull } from '../testing/factories';

vi.mock('../utils/soundEffects', () => ({
  playBuzzer: vi.fn(),
  playSuccess: vi.fn(),
  playCardSwoosh: vi.fn(),
  vibrateYourTurn: vi.fn(),
  vibrateTurnUrgent: vi.fn(),
}));

vi.mock('canvas-confetti', () => ({
  default: vi.fn()
}));

// The mock stands in for the whole dice panel, but it must still be able to
// DO the one thing the panel exists to do -- report a finished turn through
// onComplete. Without that, a test could only call a handler it wrote itself.

/**
 * Press the physical-dice "draw next card" button and let the draw settle.
 *
 * drawCardMidTurn is asynchronous now: online the card is dealt by the SERVER,
 * because a client holding the undrawn deck already knows what the next card
 * is when it decides whether to risk the chain on it. The chain is only
 * recorded once the promise resolves, so a test that reads straight after the
 * click sees the state from before the draw.
 */
const drawNextPhysicalCard = async () => {
  fireEvent.click(screen.getByTestId('physical-draw-next-card'));
  await act(async () => { await Promise.resolve(); });
};

const diceComplete = vi.hoisted(() => (
  { score: 0, isSuccess: true, summary: undefined as unknown }
));
// What the last render actually handed the real panel — read by the coach
// hint wiring tests below, the same way botSeat's own props are otherwise
// only exercised end to end (DiceGame.test.tsx takes bot/coachSeat directly;
// this file cares only that Game.tsx computed the right value to hand down).
const capturedDiceGameProps = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('./DiceGame', () => ({
  default: (props: { onComplete: (s: number, ok: boolean, summary?: unknown) => void }) => {
    capturedDiceGameProps.current = props;
    return (
      <div data-testid="mock-dice-game">
        Dice Game
        <button onClick={() => props.onComplete(diceComplete.score, diceComplete.isSuccess, diceComplete.summary)}>
          finish-dice-turn
        </button>
      </div>
    );
  },
}));

describe('Game Component Integration', () => {
  let mockNextTurn: Mock<(scoreInput: number, isSuccess?: boolean, turnSummary?: TurnSummary) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    mockNextTurn = vi.fn();
    // capturedDiceGameProps is written by the DiceGame mock on every render
    // and outlives the test that triggered it — without this reset, a test
    // whose panel never renders (a regression the coachSeat assertions below
    // exist to catch) would silently read the PREVIOUS test's props instead
    // of failing.
    capturedDiceGameProps.current = null;
    // Start from a pristine store: the setState below is partial, and the
    // store outlives each test. Without this a test that set
    // enforcedDiceMode: 'digital' hid the score input from every physical-mode
    // test declared after it — 12 order-dependent failures under
    // --sequence.shuffle. reset() keeps enforcedDiceMode on purpose (it is a
    // room setting that survives leaving a room), so it is cleared explicitly.
    useGameStore.getState().reset();
    _resetTimersForTests();
    // The physical-chain and dice-panel caches live in localStorage and are
    // restored on mount: a chain cached by one test turned the next test's
    // Kniffel Yes/No into a mid-chain score box.
    localStorage.clear();
    sessionStorage.clear();
    useGameStore.setState({
      enforcedDiceMode: null,
      currentPlayerIndex: 0,
      currentCard: 'x2',
      nextTurn: mockNextTurn,
      isOnline: true,
      hostId: 'socket1',
      myName: 'Alice',
      winningScore: 6000,
      // Most tests in this file exercise the physical-mode score input/yes-no
      // controls; tests for digital-mode behavior set diceMode explicitly.
      diceMode: 'physical',
      // Reset for the same reason diceMode is: the store outlives each test,
      // so a test that switches to classic would otherwise change what the
      // yes/no and score-input controls DO for every test declared after it
      // (classic routes them through the chain, not straight to nextTurn).
      ruleset: 'modernized',
      players: [
        makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 })
      ],
    });
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe('reconnect catch-up', () => {
    const restored = { socketId: 'socket1', gameplayToken: 'current' };
    beforeEach(() => {
      useGameStore.setState({
        mode: 'online', roomId: 'TABLE', status: 'playing',
        gameplayToken: 'current', reconnectCatchUp: restored,
      });
    });

    it.each([
      ['physical', 'x2', 'game.catchUp.enterScore'],
      ['physical', 'Kniffel', 'game.controls.didYouSucceed'],
      ['digital', 'x2', 'game.controls.rollDice'],
      ['digital', 'Stop', 'dice.continue'],
    ] as const)('names the %s action for %s and dismisses without acting', (diceMode, currentCard, action) => {
      useGameStore.setState({ diceMode, currentCard });
      render(<Game />);
      const card = screen.getByRole('region', { name: 'game.catchUp.title' });
      expect(card).toHaveTextContent(action);
      fireEvent.click(screen.getByRole('button', { name: 'game.catchUp.dismiss' }));
      expect(card).not.toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it.each(['keyboard', 'button'])('does not repeat the card on a fresh roll by %s', entry => {
      useGameStore.setState({ diceMode: 'digital' });
      render(<Game />);
      if (entry === 'keyboard') fireEvent.keyDown(window, { key: 'Enter' });
      else fireEvent.click(screen.getByRole('button', { name: 'game.controls.rollDice' }));
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(useGameStore.getState().reconnectCatchUp).toBeNull();
      expect(capturedDiceGameProps.current).toMatchObject({ catchUp: undefined });
    });

    it('places the same catch-up in a resumed digital panel, not behind it', () => {
      useGameStore.setState({
        diceMode: 'digital', justReconnected: true, liveTurnState: makeDiceSnapshot({ turnScore: 3450 }),
      });
      render(<Game />);
      expect(screen.queryByRole('region', { name: 'game.catchUp.title', hidden: true })).toBeNull();
      expect(capturedDiceGameProps.current).toMatchObject({ catchUp: { score: 0 } });
    });

    it.each([
      { isOnline: false }, { onlineActionPending: true }, { showReconnectPopup: true },
      { gameplayToken: 'different' }, { reconnectCatchUp: { ...restored, socketId: 'other' } },
    ])('hides a non-current card (%o)', state => {
      useGameStore.setState(state);
      render(<Game />);
      expect(screen.queryByRole('region', { name: 'game.catchUp.title' })).toBeNull();
    });
  });

  describe('a local bot seat', () => {
    const seatBot = (currentCard: 'x2' | 'Stop' = 'x2') => {
      useGameStore.setState({
        isOnline: false,
        hostId: null,
        myName: null,
        currentCard,
        currentPlayerIndex: 1,
        diceMode: 'physical',
        players: [
          makePlayer({ name: 'Alice', position: 1 }),
          makePlayer({ name: 'Carl', bot: 'cautious', position: 2 }),
        ],
      });
    };

    it('opens the dice panel by itself, digital whatever the device prefers, with no Roll Dice button', () => {
      seatBot();
      render(<Game />);

      expect(screen.queryByText(/game.controls.rollDice/i)).toBeNull();
      expect(screen.queryByTestId('mock-dice-game')).toBeNull();

      act(() => { vi.advanceTimersByTime(BOT_OPEN_DELAY_MS - 1); });
      expect(screen.queryByTestId('mock-dice-game')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
    });

    it('leaves the human seat alone: Roll Dice stays a button, nothing opens on its own', () => {
      seatBot();
      useGameStore.setState({ currentPlayerIndex: 0, diceMode: 'digital' });
      render(<Game />);

      expect(screen.getByText(/game.controls.rollDice/i)).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(BOT_OPEN_DELAY_MS * 2); });
      expect(screen.queryByTestId('mock-dice-game')).toBeNull();
    });

    it('lets a bot\'s Stop card run out by itself instead of offering Continue', () => {
      seatBot('Stop');
      render(<Game />);

      expect(screen.queryByText(/game.controls.continue/i)).toBeNull();
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS + STOP_CARD_AUTO_CONTINUE_MS); });
      expect(mockNextTurn).toHaveBeenCalledWith(0, false);
      expect(screen.queryByTestId('mock-dice-game')).toBeNull();
    });
  });

  describe('coach hint seat (coachSeat)', () => {
    const seatHuman = () => {
      useGameStore.setState({
        isOnline: false,
        hostId: null,
        myName: null,
        currentCard: 'x2',
        currentPlayerIndex: 0,
        diceMode: 'digital',
        players: [
          makePlayer({ name: 'Alice', position: 1, score: 100 }),
          makePlayer({ name: 'Bob', position: 2, score: 4000 }),
        ],
      });
    };

    it('hands DiceGame the standings once coachHintEnabled is on, for a human\'s own turn', () => {
      seatHuman();
      useGameStore.setState({ coachHintEnabled: true });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(capturedDiceGameProps.current).toMatchObject({
        coachSeat: { myScore: 100, leaderScore: 4000, winningScore: expect.any(Number) },
      });
    });

    it('hands endgame standings only to the final roster seat', () => {
      seatHuman();
      useGameStore.setState({ coachHintEnabled: true, currentPlayerIndex: 1 });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(capturedDiceGameProps.current).toMatchObject({
        coachSeat: {
          endgame: { opponentScores: [100] },
        },
      });

      act(() => { useGameStore.setState({ currentPlayerIndex: 0 }); });
      expect(capturedDiceGameProps.current).toMatchObject({ coachSeat: { endgame: undefined } });
    });

    it('hands DiceGame public remaining counts and completed reveals, never live chain snapshots or order', () => {
      seatHuman();
      useGameStore.setState({
        cards: ['Stop', '200', 'Stop', 'Feuerwerk'],
        historyLog: [makeHistoryEntry({ card: '300', cards: ['300', '300'] })],
        liveTurnState: makeDiceSnapshot({ cardsThisTurn: ['200', '200', '200'] }),
      });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(capturedDiceGameProps.current).toMatchObject({
        drawStrategyInputs: {
          remainingCounts: { Stop: 2, '200': 1, Feuerwerk: 1 },
          completedReveals: ['300', '300'],
        },
      });
    });

    it('hands DiceGame a fresh deck\'s composition once the deck has run out', () => {
      seatHuman();
      useGameStore.setState({ cards: [], initialCards: { '300': 2, Stop: 1 } });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(capturedDiceGameProps.current).toMatchObject({
        drawStrategyInputs: { remainingCounts: { '300': 2, Stop: 1 } },
      });
    });

    it('does not route a debounced live chain into DiceGame strategy inputs', () => {
      seatHuman();
      useGameStore.setState({
        ruleset: 'classic', currentCard: '200', initialCards: { '200': 5, Stop: 1 },
        cards: ['Stop', '200', '200'],
        historyLog: [makeHistoryEntry({ card: '200', cards: ['200', '200'] })],
      });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));
      expect((capturedDiceGameProps.current as { drawStrategyInputs: { completedReveals: unknown } }).drawStrategyInputs.completedReveals)
        .toEqual(['200', '200']);

      act(() => {
        useGameStore.setState({
          historyLog: [],
          liveTurnState: makeDiceSnapshot({ cardsThisTurn: ['200', '200', '200'] }),
        });
      });
      expect((capturedDiceGameProps.current as { drawStrategyInputs: { completedReveals: unknown } }).drawStrategyInputs.completedReveals)
        .toEqual([]);
    });

    it('passes no coachSeat while the setting is off', () => {
      seatHuman();
      useGameStore.setState({ coachHintEnabled: false });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      // Asserted rather than assumed: toMatchObject's coachSeat: undefined
      // cannot tell "the field is undefined" from "the panel never rendered
      // and this is still the PREVIOUS test's props" — this failed to catch
      // exactly that with a stale capturedDiceGameProps (see beforeEach).
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect((nonNull(capturedDiceGameProps.current) as { coachSeat?: unknown }).coachSeat).toBeUndefined();
    });

    it('passes no coachSeat for a bot\'s own turn, even with the setting on', () => {
      useGameStore.setState({
        isOnline: false,
        hostId: null,
        myName: null,
        currentCard: 'x2',
        currentPlayerIndex: 1,
        diceMode: 'physical',
        coachHintEnabled: true,
        players: [
          makePlayer({ name: 'Alice', position: 1 }),
          makePlayer({ name: 'Carl', bot: 'cautious', position: 2 }),
        ],
      });
      render(<Game />);
      act(() => { vi.advanceTimersByTime(BOT_OPEN_DELAY_MS); });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect((nonNull(capturedDiceGameProps.current) as { coachSeat?: unknown }).coachSeat).toBeUndefined();
    });
  });

  it('renders crown emoji for the host player in online games', () => {
    useGameStore.setState({ isOnline: true, hostId: 'socket1', myName: 'Alice' });
    render(<Game />);
    
    // Check for the "You" string, we don't test Scoreboard here directly unless it's rendered,
    // but we can check if 👑 is in the document!
    expect(screen.getAllByText(/👑/).length).toBeGreaterThan(0);
    expect(screen.getAllByTitle('game.host').length).toBeGreaterThan(0);
  });

  it('renders "Apply bonus" checkbox for x2 and correctly multiplies score', () => {
    useGameStore.setState({ currentCard: 'x2' });
    render(<Game />);

    // Input a score
    const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
    fireEvent.change(scoreInput, { target: { value: '1000' } });

    // Check the bonus box
    const checkbox = screen.getByLabelText('game.controls.applyBonus');
    expect(checkbox).toBeInTheDocument();
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();

    // Submit
    const nextTurnBtn = screen.getByText('game.controls.nextTurn');
    fireEvent.click(nextTurnBtn);

    // Should multiply 1000 * 2 = 2000
    expect(mockNextTurn).toHaveBeenCalledWith(2000, true);
  });

  it('handles applying bonus correctly via checkbox', () => {
    useGameStore.setState({ currentCard: '300' });
    render(<Game />);
    
    // Test for 'Apply bonus' checkbox
    const bonusCheckbox = screen.getByRole('checkbox');
    expect(bonusCheckbox).toBeInTheDocument();
    
    fireEvent.click(bonusCheckbox);
    expect(bonusCheckbox).toBeChecked();
  });

  it('renders flex div structure instead of table for leaderboard to avoid transform bugs', () => {
    const { container } = render(<Game />);
    expect(container.querySelector('table')).toBeNull();
  });

  it('renders "Apply bonus" checkbox for 400 and correctly adds score', () => {
    useGameStore.setState({ currentCard: '400' });
    render(<Game />);

    // Enter a score
    const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
    fireEvent.change(scoreInput, { target: { value: '1000' } });

    // Check the bonus box
    const bonusCheck = screen.getByLabelText(/game.controls.applyBonus/i);
    fireEvent.click(bonusCheck);

    // Submit
    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);

    expect(mockNextTurn).toHaveBeenCalledWith(1400, true);
  });

  // Bug: applyTuttoBonus(0, '400') = 0 + 400 = 400, so checking "Apply bonus"
  // with an empty score box banked the bonus alone — nextTurn(400, true) for
  // a turn that scored nothing. A bonus multiplies or adds to a SCORED turn;
  // zero scored means nothing banked, the same as the empty-box bust path.
  it('does not bank the bonus alone when the score box is empty', () => {
    useGameStore.setState({ currentCard: '400' });
    render(<Game />);

    const bonusCheck = screen.getByLabelText(/game.controls.applyBonus/i);
    fireEvent.click(bonusCheck);

    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);
    // A zero-score physical Next Turn now confirms before committing (see the
    // bust-confirm describe block below) — answer it to reach the assertion.
    fireEvent.click(screen.getByText('game.confirmBustYes'));

    expect(mockNextTurn).toHaveBeenCalledWith(0, false);
  });

  it('does not bank the bonus alone when the score box is empty (x2)', () => {
    useGameStore.setState({ currentCard: 'x2' });
    render(<Game />);

    const bonusCheck = screen.getByLabelText(/game.controls.applyBonus/i);
    fireEvent.click(bonusCheck);

    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);
    fireEvent.click(screen.getByText('game.confirmBustYes'));

    expect(mockNextTurn).toHaveBeenCalledWith(0, false);
  });

  it('does not render "Apply bonus" checkbox for normal cards', () => {
    useGameStore.setState({ currentCard: 'Kniffel' });
    const { unmount } = render(<Game />);
    expect(screen.queryByLabelText('game.controls.applyBonus')).not.toBeInTheDocument();
    unmount();

    useGameStore.setState({ currentCard: 'Feuerwerk' });
    render(<Game />);
    expect(screen.queryByLabelText('game.controls.applyBonus')).not.toBeInTheDocument();
  });

  it('automatically advances turn after the flip plus 5 seconds on Stop card in online game', () => {
    useGameStore.setState({ currentCard: 'Stop' });
    render(<Game />);

    expect(mockNextTurn).not.toHaveBeenCalled();

    // The buzzer waits for the card flip to finish, and the auto-continue
    // waits STOP_CARD_AUTO_CONTINUE_MS beyond that (see Game.tsx).
    act(() => {
      vi.advanceTimersByTime(CARD_FLIP_MS + STOP_CARD_AUTO_CONTINUE_MS - 1);
    });
    expect(mockNextTurn, 'not yet — one tick short of the real deadline').not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(mockNextTurn).toHaveBeenCalledWith(0, false);
  });

  it('shows the auto-continue countdown on the Stop card once the flip finishes, online on my turn', () => {
    // Mirrors the dice summary's "Continuing in N…" cue (DiceSummary.tsx) —
    // this card used to advance the turn in total silence. Wired through
    // useStopCardAutoContinue -> CardDisplay's stopCardCountdown prop.
    useGameStore.setState({ currentCard: 'Stop' });
    render(<Game />);

    expect(screen.queryByText('dice.auto_continuing')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(CARD_FLIP_MS);
    });
    expect(screen.getByText('dice.auto_continuing')).toBeInTheDocument();
  });

  it('shows no auto-continue countdown on a Stop card in a local (offline) game', () => {
    useGameStore.setState({ currentCard: 'Stop', isOnline: false });
    render(<Game />);

    act(() => {
      vi.advanceTimersByTime(CARD_FLIP_MS + STOP_CARD_AUTO_CONTINUE_MS);
    });
    expect(screen.queryByText('dice.auto_continuing')).not.toBeInTheDocument();
  });

  it('does NOT automatically advance turn if it is NOT the players turn', () => {
    useGameStore.setState({ currentCard: 'Stop', myName: 'Bob' });
    
    render(<Game />);

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(mockNextTurn).not.toHaveBeenCalled();
  });

  it('does NOT automatically advance turn for non-Stop cards in online game', () => {
    useGameStore.setState({ currentCard: 'Feuerwerk' });
    render(<Game />);

    // Fast-forward 5 seconds
    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(mockNextTurn).not.toHaveBeenCalled();
  });

  it('does not double-advance when Continue is clicked before the Stop auto-advance timeout fires', () => {
    useGameStore.setState({ currentCard: 'Stop' });
    // Mimic the real store: nextTurn moves the game on to a new card, which is
    // what actually clears the pending auto-advance timeout (the effect's
    // cleanup fires because `currentCard` changed).
    mockNextTurn.mockImplementation(() => {
      useGameStore.setState({ currentCard: '200' });
    });
    render(<Game />);

    const continueBtn = screen.getByRole('button', { name: /game.controls.continue/i });
    fireEvent.click(continueBtn);
    expect(mockNextTurn).toHaveBeenCalledTimes(1);

    // The original 5s auto-advance timeout must not still be pending — it
    // should have been cleared once currentCard changed, so this must not
    // call nextTurn a second time for the same Stop card.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(mockNextTurn).toHaveBeenCalledTimes(1);
  });

  it('sends isSuccess=false when manually submitting 0 points for x2', () => {
    useGameStore.setState({ currentCard: 'x2' });
    render(<Game />);

    // Do not enter a score (defaults to 0) or explicitly enter 0
    const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
    fireEvent.change(scoreInput, { target: { value: '0' } });

    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);
    fireEvent.click(screen.getByText('game.confirmBustYes'));

    // Score is 0, so it's a bust (isSuccess = false)
    expect(mockNextTurn).toHaveBeenCalledWith(0, false);
  });

  it('sends isSuccess=false when manually submitting 0 points for Feuerwerk', () => {
    useGameStore.setState({ currentCard: 'Feuerwerk' });
    render(<Game />);

    const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
    fireEvent.change(scoreInput, { target: { value: '0' } });

    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);
    fireEvent.click(screen.getByText('game.confirmBustYes'));

    expect(mockNextTurn).toHaveBeenCalledWith(0, false);
  });

  it('sends isSuccess=true when manually submitting >0 points for Feuerwerk', () => {
    useGameStore.setState({ currentCard: 'Feuerwerk' });
    render(<Game />);

    const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
    fireEvent.change(scoreInput, { target: { value: '500' } });

    const submitBtn = screen.getByRole('button', { name: /game.controls.nextTurn/i });
    fireEvent.click(submitBtn);

    expect(mockNextTurn).toHaveBeenCalledWith(500, true);
  });

  describe('modernized physical Next Turn on an empty box confirms the bust', () => {
    // Modernized physical has no explicit Bust button (that's classic-only —
    // see the "classic physical chains" describe below, which uses
    // game.controls.bust directly) — Next Turn with nothing typed used to
    // record a bust outright, with no chance to notice a fat-fingered submit.
    it('shows a confirm dialog instead of committing immediately', () => {
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.nextTurn/i }));

      expect(screen.getByText('game.confirmBustTitle')).toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('cancel keeps the turn going — no commit, dialog closes', async () => {
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.nextTurn/i }));
      fireEvent.click(screen.getByText('game.confirmBustNo'));

      expect(mockNextTurn).not.toHaveBeenCalled();
      expect(screen.queryByText('game.confirmBustTitle')).not.toBeInTheDocument();
      // The score box and turn are untouched — Next Turn is still there to
      // press again once the player has actually entered something.
      expect(screen.getByRole('button', { name: /game.controls.nextTurn/i })).toBeInTheDocument();
    });

    it('confirm advances the turn, recording the bust', async () => {
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.nextTurn/i }));
      fireEvent.click(screen.getByText('game.confirmBustYes'));

      expect(mockNextTurn).toHaveBeenCalledWith(0, false);
      expect(screen.queryByText('game.confirmBustTitle')).not.toBeInTheDocument();
    });

    it('does not confirm when the score is positive', () => {
      render(<Game />);

      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(scoreInput, { target: { value: '250' } });
      fireEvent.click(screen.getByRole('button', { name: /game.controls.nextTurn/i }));

      expect(screen.queryByText('game.confirmBustTitle')).not.toBeInTheDocument();
      expect(mockNextTurn).toHaveBeenCalledWith(250, true);
    });

    it('does not gate digital mode, which has no score box to fat-finger', () => {
      useGameStore.setState({ diceMode: 'digital' });
      render(<Game />);

      expect(screen.queryByRole('button', { name: /game.controls.nextTurn/i })).not.toBeInTheDocument();
    });
  });

  it('hides Roll Dice button when diceMode is physical', () => {
    useGameStore.setState({ diceMode: 'physical' });
    render(<Game />);

    const rollDiceButton = screen.queryByText(/game.controls.rollDice/i);
    expect(rollDiceButton).toBeNull();
    
    // Test that 'OR TYPE SCORE' is also hidden
    const typeScoreDivider = screen.queryByText('game.controls.orTypeScore');
    expect(typeScoreDivider).toBeNull();
  });

  it('shows Roll Dice button when diceMode is digital', () => {
    useGameStore.setState({ diceMode: 'digital' });
    render(<Game />);

    const rollDiceButton = screen.getByText(/game.controls.rollDice/i);
    expect(rollDiceButton).toBeTruthy();
  });

  describe('host-enforced dice mode overrides the personal preference', () => {
    it('shows Roll Dice even though the player\'s own diceMode is physical, when the host enforces digital', () => {
      useGameStore.setState({ diceMode: 'physical', enforcedDiceMode: 'digital', isOnline: true });
      render(<Game />);

      expect(screen.getByText(/game.controls.rollDice/i)).toBeTruthy();
    });

    it('hides Roll Dice even though the player\'s own diceMode is digital, when the host enforces physical', () => {
      useGameStore.setState({ diceMode: 'digital', enforcedDiceMode: 'physical', isOnline: true });
      render(<Game />);

      expect(screen.queryByText(/game.controls.rollDice/i)).toBeNull();
    });

    it('ignores enforcedDiceMode entirely offline (no host to enforce anything)', () => {
      useGameStore.setState({ diceMode: 'physical', enforcedDiceMode: 'digital', isOnline: false });
      render(<Game />);

      expect(screen.queryByText(/game.controls.rollDice/i)).toBeNull();
    });

    it('falls back to the personal diceMode when enforcement is off (enforcedDiceMode: null)', () => {
      useGameStore.setState({ diceMode: 'digital', enforcedDiceMode: null, isOnline: true });
      render(<Game />);

      expect(screen.getByText(/game.controls.rollDice/i)).toBeTruthy();
    });
  });

  it('plays buzzer sound when Stop card is drawn locally or online, once the flip finishes', async () => {
    act(() => {
      useGameStore.setState({ currentCard: 'Stop' });
    });
    render(<Game />);

    expect(await import('../utils/soundEffects').then(m => m.playBuzzer), 'not yet — the flip is still playing').not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
    expect(await import('../utils/soundEffects').then(m => m.playBuzzer)).toHaveBeenCalled();

    vi.clearAllMocks();

    act(() => {
      useGameStore.setState({ currentCard: 'Stop', isOnline: false });
    });
    render(<Game />);
    act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });

    expect(await import('../utils/soundEffects').then(m => m.playBuzzer)).toHaveBeenCalled();
  });

  it('triggers animation and sound on consecutive Feuerwerk draws, once the flip finishes', async () => {
    const playSuccess = await import('../utils/soundEffects').then(m => m.playSuccess);
    const confetti = await import('canvas-confetti').then(m => m.default);

    act(() => {
      useGameStore.setState({ currentCard: 'Feuerwerk', cards: [], remainingCardCounts: { Feuerwerk: 1, Stop: 1 } });
    });

    const { rerender } = render(<Game />);

    expect(playSuccess, 'not yet — the flip is still playing').not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });

    // First draw
    expect(playSuccess).toHaveBeenCalledTimes(1);
    expect(confetti).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();

    // Consecutive online draw: the card stays the same; public composition changes.
    act(() => {
      useGameStore.setState({ currentCard: 'Feuerwerk', remainingCardCounts: { Stop: 1 } });
    });

    rerender(<Game />);
    act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });

    expect(playSuccess).toHaveBeenCalledTimes(1);
    expect(confetti).toHaveBeenCalledTimes(1);
  });

  it('renders translated strings', () => {
    useGameStore.setState({
      winningScore: 5000,
      players: [
        makePlayer({ name: 'Bob', socketId: 'socket1', position: 1, disconnected: true })
      ],
    });
    render(<Game />);

    expect(screen.getAllByText('game.leaderboard').length).toBeGreaterThan(0);
    expect(screen.getAllByText('game.pos').length).toBeGreaterThan(0);
    expect(screen.getAllByText('game.player').length).toBeGreaterThan(0);
    expect(screen.getAllByText('game.score').length).toBeGreaterThan(0);
    expect(screen.getAllByText('game.disconnected').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/game.goalPrefix/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/game.goalSuffix/).length).toBeGreaterThan(0);
  });

  // Kicking mid-game is not reversible, so the pill now opens the same kind
  // of confirm dialog End Game/Leave/Undo use (see ConfirmModal.tsx) instead
  // of kicking on the tap itself.
  it('renders a Kick button next to disconnected player when current user is the host, and kicks only after confirming', async () => {
    const kickPlayerMock = vi.fn();
    useGameStore.setState({
      isOnline: true,
      isHost: true,
      kickPlayer: kickPlayerMock,
      players: [
        makePlayer({ name: 'Alice', socketId: 'socket-host', position: 1 }),
        makePlayer({ name: 'Bob', socketId: 'socket-client', position: 2, disconnected: true }),
      ],
    });
    render(<Game />);

    const kickButton = screen.getByRole('button', { name: 'game.kick' });
    expect(kickButton).toBeInTheDocument();

    fireEvent.click(kickButton);
    expect(kickPlayerMock).not.toHaveBeenCalled();
    expect(screen.getByText('lobby.kickConfirm')).toBeInTheDocument();

    fireEvent.click(screen.getByText('common.confirm'));
    expect(kickPlayerMock).toHaveBeenCalledWith('socket-client');
    expect(screen.queryByText('lobby.kickConfirm')).toBeNull();
  });

  it('cancelling the mid-game kick confirm dialog does not kick the player', async () => {
    const kickPlayerMock = vi.fn();
    useGameStore.setState({
      isOnline: true,
      isHost: true,
      kickPlayer: kickPlayerMock,
      players: [
        makePlayer({ name: 'Alice', socketId: 'socket-host', position: 1 }),
        makePlayer({ name: 'Bob', socketId: 'socket-client', position: 2, disconnected: true }),
      ],
    });
    render(<Game />);

    fireEvent.click(screen.getByRole('button', { name: 'game.kick' }));
    fireEvent.click(screen.getByText('common.cancel'));

    expect(kickPlayerMock).not.toHaveBeenCalled();
    expect(screen.queryByText('lobby.kickConfirm')).toBeNull();
  });

  describe('Plus_Minus Card - Physical Dice (Manual Entry)', () => {
    it('shows Yes/No buttons for Plus_Minus card in physical mode', () => {
      useGameStore.setState({
        diceMode: 'physical',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      expect(screen.getByText(/game.controls.didYouSucceed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /game.controls.yes/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /game.controls.no/i })).toBeInTheDocument();
    });

    it('calls nextTurn with (0, true) when clicking Yes on Plus_Minus', () => {
      useGameStore.setState({
        diceMode: 'physical',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      const yesButton = screen.getByRole('button', { name: /game.controls.yes/i });
      fireEvent.click(yesButton);

      expect(mockNextTurn).toHaveBeenCalledWith(0, true);
    });

    it('calls nextTurn with (0, false) when clicking No on Plus_Minus', () => {
      useGameStore.setState({
        diceMode: 'physical',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      const noButton = screen.getByRole('button', { name: /game.controls.no/i });
      fireEvent.click(noButton);

      expect(mockNextTurn).toHaveBeenCalledWith(0, false);
    });
  });

  describe('Plus_Minus Card - Digital Dice', () => {
    it('shows Roll Dice button for Plus_Minus card in digital mode', () => {
      useGameStore.setState({
        diceMode: 'digital',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      expect(screen.getByRole('button', { name: /game.controls.rollDice/i })).toBeInTheDocument();
    });

    it('opens DiceGame modal when clicking Roll Dice on Plus_Minus', () => {
      useGameStore.setState({
        diceMode: 'digital',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      const rollButton = screen.getByRole('button', { name: /game.controls.rollDice/i });
      fireEvent.click(rollButton);

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
    });

    it('calls nextTurn when DiceGame completes with success on Plus_Minus', () => {
      // This used to define its own handleDiceComplete inside the test and
      // assert that it had called its own mock -- Game.tsx's real handler
      // never ran, and deleting it would not have failed anything. The mock
      // panel now calls the onComplete it was actually given.
      useGameStore.setState({
        diceMode: 'digital',
        currentCard: 'Plus_Minus',
      });
      diceComplete.score = 0;
      diceComplete.isSuccess = true;
      diceComplete.summary = undefined;

      render(<Game />);
      fireEvent.click(screen.getByRole('button', { name: /game.controls.rollDice/i }));
      fireEvent.click(screen.getByText('finish-dice-turn'));

      expect(mockNextTurn).toHaveBeenCalledWith(0, true, undefined);
      expect(screen.queryByTestId('mock-dice-game'), 'the panel stayed open over the next turn').toBeNull();
    });

    it('passes a bust through to nextTurn as a failure', () => {
      // The other edge of the same handler, and the one that decides whether
      // the turn banks anything at all.
      useGameStore.setState({
        diceMode: 'digital',
        currentCard: 'Plus_Minus',
      });
      // The summary rides along verbatim: it is what records the chain, and
      // handleDiceComplete's whole job is to forward all three unchanged.
      const summary = { cards: [], ended: 'null', forfeitedScore: 750 };
      diceComplete.score = 750;
      diceComplete.isSuccess = false;
      diceComplete.summary = summary;

      render(<Game />);
      fireEvent.click(screen.getByRole('button', { name: /game.controls.rollDice/i }));
      fireEvent.click(screen.getByText('finish-dice-turn'));

      expect(mockNextTurn).toHaveBeenCalledWith(750, false, summary);
    });
  });

  describe('Plus_Minus Card - Both Modes Integration', () => {
    it('both modes deduct 1000 from leader when Plus_Minus is successful', () => {
      // Test that both modes ultimately call nextTurn(0, true)
      // Physical mode
      useGameStore.setState({
        diceMode: 'physical',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      const yesButton = screen.getByRole('button', { name: /game.controls.yes/i });
      fireEvent.click(yesButton);

      expect(mockNextTurn).toHaveBeenCalledWith(0, true);

      // Both modes call nextTurn with same signature for Plus_Minus success
      // The actual deduction logic is tested in coreGameEngine.test.js
    });

    it('both modes handle Plus_Minus failure by calling nextTurn(0, false)', () => {
      // Physical mode
      useGameStore.setState({
        diceMode: 'physical',
        currentCard: 'Plus_Minus',
      });
      render(<Game />);

      const noButton = screen.getByRole('button', { name: /game.controls.no/i });
      fireEvent.click(noButton);

      expect(mockNextTurn).toHaveBeenCalledWith(0, false);

      // Both modes call nextTurn with same signature for Plus_Minus failure
    });
  });

  describe('classic physical chains', () => {
    beforeEach(() => {
      useGameStore.setState({ ruleset: 'classic', diceMode: 'physical' });
    });
    // No afterEach reset: the outer beforeEach already restores 'modernized'
    // for every test, and resetting here runs before RTL unmounts Game, so the
    // store update would land outside act().

    it('a Kniffel Yes does not commit: it pre-fills 2000 and offers bank or draw', () => {
      useGameStore.setState({ currentCard: 'Kniffel' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));

      expect(mockNextTurn).not.toHaveBeenCalled();
      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement;
      expect(scoreInput.value).toBe('2000');
      expect(screen.getByTestId('physical-draw-next-card')).toBeInTheDocument();

      fireEvent.click(screen.getByText('game.controls.nextTurn'));
      expect(mockNextTurn).toHaveBeenCalledWith(2000, true, expect.objectContaining({
        cards: [{ card: 'Kniffel', completed: true }],
        ended: 'banked',
      }));
    });

    // Bug: clearing the pre-filled box after a Yes and pressing Next Turn
    // (the bank-or-draw choice's own "bank" action, with nothing to bank)
    // committed ended:'null' — an honest bust — while STILL marking the
    // just-answered card completed:true, because handleNextTurn passed
    // physicalAwaitingChoice straight through as lastCardCompleted regardless
    // of whether anything was actually banked. That double-counted the turn:
    // busts++ AND timesKniffelCompleted++ AND totalTuttos++ for a turn that
    // scored 0 and banked nothing — a completed Kniffel that also ended null.
    it('clearing the pre-filled box after a Yes and committing is an honest bust, not a completed tutto', () => {
      useGameStore.setState({ currentCard: 'Kniffel' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));
      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement;
      expect(scoreInput.value).toBe('2000');

      fireEvent.change(scoreInput, { target: { value: '' } });
      fireEvent.click(screen.getByText('game.controls.nextTurn'));

      expect(mockNextTurn).toHaveBeenCalledWith(0, false, expect.objectContaining({
        cards: [{ card: 'Kniffel', completed: false }],
        ended: 'null',
        tuttoCount: 0,
      }));
      // Nothing was typed at commit time, so there is nothing to record as
      // forfeited either — the summary must not claim a completed card AND a
      // forfeit AND a tutto all from the same zero-value turn.
      const summary = mockNextTurn.mock.calls[0][2];
      expect(nonNull(summary).forfeitedScore).toBeUndefined();
    });

    it('a bust forfeits the chain and records what it cost', () => {
      // Physical mode had no way to SAY "I rolled a null". The only exit from
      // a scoring card was Next Turn, which reads banked-or-not from whether
      // the typed total is above zero — so a bust meant clearing the box by
      // hand, and forgetting to banked a chain the player had just lost.
      // Zeroing it also destroyed the number, which is why physical could
      // never record highestForfeitedTurnScore the way digital does.
      useGameStore.setState({ currentCard: '300' });
      render(<Game />);

      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(scoreInput, { target: { value: '1500' } });
      fireEvent.click(screen.getByText('game.controls.bust'));

      expect(mockNextTurn).toHaveBeenCalledWith(0, false, expect.objectContaining({
        ended: 'null',
        forfeitedScore: 1500,
      }));
    });

    it('offers no bust button on Feuerwerk, whose null banks instead', () => {
      // The official classic rule: a Feuerwerk null BANKS the accumulated
      // total and ends the turn. Next Turn with the total typed in is that
      // move; a forfeit button beside it would offer the opposite.
      useGameStore.setState({ currentCard: 'Feuerwerk' });
      render(<Game />);

      expect(screen.queryByText('game.controls.bust')).not.toBeInTheDocument();
    });

    it('offers no bust button while a special card awaits its yes or no', () => {
      // Nothing to bust on yet: the card is answered with Yes/No, and a No
      // already forfeits the chain with the typed total (handleYesNo).
      useGameStore.setState({ currentCard: 'Kniffel' });
      render(<Game />);

      expect(screen.queryByText('game.controls.bust')).not.toBeInTheDocument();
    });

    it('relays the chain to the room, so a timeout is not read as a modernized turn', () => {
      // Game wires DiceGame's onStateChange for DIGITAL only, so a physical
      // turn streamed nothing and the server saw liveTurnState: null.
      // advanceTurnOnTimeout decides "was this classic?" by whether the live
      // snapshot carries a chain — so an AFK classic physical turn was
      // committed through the modernized path: a bust it never rolled, every
      // earlier card's counter thrown away, the classic records lost, and no
      // summary for undo to put the cards back with.
      const mockPush = vi.fn();
      useGameStore.setState({ currentCard: 'Kniffel', pushLiveTurnState: mockPush });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));

      expect(mockPush).toHaveBeenCalledWith(expect.objectContaining({
        cardsThisTurn: ['Kniffel'],
        // The bank-or-draw choice is open, which is the state an AFK physical
        // player parks in — and the one no dice count can express.
        lastCardCompleted: true,
        keptDice: [],
        currentRoll: [],
      }));
    });

    it('relays nothing while watching someone else take their turn', () => {
      // The server accepts a liveTurnState only from the host or the seat
      // whose turn it is, so a spectator's relay would be a silent no-op at
      // best — and this client's chain is not the one being played.
      const mockPush = vi.fn();
      useGameStore.setState({
        currentCard: 'Kniffel',
        pushLiveTurnState: mockPush,
        myName: 'Bob',
      });
      render(<Game />);

      expect(mockPush).not.toHaveBeenCalled();
    });

    it('a Plus/Minus Yes pre-fills 1000 and the banked summary carries the success', () => {
      useGameStore.setState({ currentCard: 'Plus_Minus' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));
      expect(mockNextTurn).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText('game.controls.nextTurn'));
      expect(mockNextTurn).toHaveBeenCalledWith(1000, true, expect.objectContaining({
        // Nothing typed before the Yes, so the card resolved on a total of 0.
        plusMinusScores: [0],
        cards: [{ card: 'Plus_Minus', completed: true }],
        ended: 'banked',
      }));
    });

    it('a special-card No forfeits the whole chain with a null summary', () => {
      useGameStore.setState({ currentCard: 'Kniffel' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.no/i }));
      expect(mockNextTurn).toHaveBeenCalledWith(0, false, expect.objectContaining({
        cards: [{ card: 'Kniffel', completed: false }],
        ended: 'null',
      }));
    });

    it.each(['', '150'])('keeps a refused +200 draw (%j) editable, then draws once after correction', async (entry) => {
      const draw = vi.fn(useGameStore.getInitialState().drawCardMidTurn);
      useGameStore.setState({
        isOnline: false, roomId: null, currentCard: '200', cards: ['300', '400'],
        turnTimeRemaining: 11, drawCardMidTurn: draw,
      });
      render(<Game />);

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: entry } });
      const before = localStorage.getItem('tutto_physical_turn_state');
      await drawNextPhysicalCard();

      expect(draw).not.toHaveBeenCalled();
      expect(mockNextTurn).not.toHaveBeenCalled();
      expect(useGameStore.getState()).toMatchObject({
        currentCard: '200', cards: ['300', '400'], currentPlayerIndex: 0, turnTimeRemaining: 11,
      });
      expect(localStorage.getItem('tutto_physical_turn_state')).toBe(before);
      expect(screen.getByPlaceholderText('game.controls.scorePlaceholder')).toHaveValue(entry === '' ? null : 150);

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '200' } });
      await drawNextPhysicalCard();
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });

      expect(draw).toHaveBeenCalledTimes(1);
      expect(useGameStore.getState()).toMatchObject({ currentCard: '300', cards: ['400'] });
      expect(screen.getByPlaceholderText('game.controls.scorePlaceholder')).toHaveValue(200);
      expect(JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null')).toMatchObject({
        outcomes: [
          { card: '200', scoreBefore: 0, scoreAfter: 200, tuttos: 1 },
          { card: '300', scoreBefore: 200, scoreAfter: 200, tuttos: 0 },
        ],
      });
    });

    it('checks an x2 Draw against the journaled carry, not just the current box', async () => {
      const draw = vi.fn(useGameStore.getInitialState().drawCardMidTurn);
      useGameStore.setState({ isOnline: false, roomId: null, currentCard: '200', cards: ['x2', '300'], drawCardMidTurn: draw });
      render(<Game />);

      const input = () => screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(input(), { target: { value: '500' } });
      await drawNextPhysicalCard();
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
      fireEvent.change(input(), { target: { value: '999' } });
      const before = localStorage.getItem('tutto_physical_turn_state');
      await drawNextPhysicalCard();

      expect(draw).toHaveBeenCalledTimes(1);
      expect(useGameStore.getState()).toMatchObject({ currentCard: 'x2', cards: ['300'] });
      expect(localStorage.getItem('tutto_physical_turn_state')).toBe(before);
      expect(input()).toHaveValue(999);

      fireEvent.change(input(), { target: { value: '1000' } });
      await drawNextPhysicalCard();
      expect(draw).toHaveBeenCalledTimes(2);
      expect(JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null')).toMatchObject({
        outcomes: [
          { card: '200', scoreBefore: 0, scoreAfter: 500, tuttos: 1 },
          { card: 'x2', scoreBefore: 500, scoreAfter: 1000, tuttos: 1 },
          { card: '300', scoreBefore: 1000, scoreAfter: 1000, tuttos: 0 },
        ],
      });
    });

    it('keeps the exact fixed award for a Kniffel Draw after Yes', async () => {
      const draw = vi.fn(useGameStore.getInitialState().drawCardMidTurn);
      useGameStore.setState({ isOnline: false, roomId: null, currentCard: 'Kniffel', cards: ['200'], drawCardMidTurn: draw });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));
      const input = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      expect(input).toHaveValue(2000);
      fireEvent.change(input, { target: { value: '2100' } });
      await drawNextPhysicalCard();
      expect(draw).not.toHaveBeenCalled();
      expect(input).toHaveValue(2100);
      expect(useGameStore.getState()).toMatchObject({ currentCard: 'Kniffel', cards: ['200'] });

      fireEvent.change(input, { target: { value: '2000' } });
      await drawNextPhysicalCard();
      expect(draw).toHaveBeenCalledTimes(1);
      expect(JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null')).toMatchObject({
        outcomes: [
          { card: 'Kniffel', scoreBefore: 0, scoreAfter: 2000, tuttos: 1 },
          { card: '200', scoreBefore: 2000, scoreAfter: 2000, tuttos: 0 },
        ],
      });
    });

    it('retains an entered total and the journal after a refused online draw', async () => {
      let refuse: (card: null) => void = () => {};
      const draw = vi.fn(() => new Promise<null>(resolve => { refuse = resolve; }));
      useGameStore.setState({ currentCard: '200', cards: [], turnTimeRemaining: 11, drawCardMidTurn: draw });
      render(<Game />);

      const input = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(input, { target: { value: '500' } });
      const before = localStorage.getItem('tutto_physical_turn_state');
      const button = screen.getByTestId('physical-draw-next-card');
      fireEvent.click(button);
      fireEvent.click(button);
      expect(draw).toHaveBeenCalledTimes(1);
      expect(button).toBeDisabled();
      expect(input).toBeDisabled();
      expect(screen.getByTestId('quick-add-50')).toBeDisabled();
      expect(screen.getByText('game.controls.nextTurn')).toBeDisabled();
      expect(screen.getByTestId('physical-bust')).toBeDisabled();
      fireEvent.keyDown(window, { key: 'Enter' });
      expect(mockNextTurn).not.toHaveBeenCalled();

      await act(async () => { refuse(null); });

      expect(input).toHaveValue(500);
      expect(input).not.toBeDisabled();
      expect(button).not.toBeDisabled();
      expect(useGameStore.getState()).toMatchObject({ currentCard: '200', cards: [], turnTimeRemaining: 11 });
      expect(localStorage.getItem('tutto_physical_turn_state')).toBe(before);
    });

    describe('Undo when a physical draw is pending', () => {
      const startWithUndoableTurn = () => {
        let refuse: (card: null) => void = () => {};
        const draw = vi.fn(() => new Promise<null>(resolve => { refuse = resolve; }));
        const undo = vi.fn(useGameStore.getInitialState().undo);
        useGameStore.setState({
          isOnline: false, roomId: null, round: 1, currentPlayerIndex: 1,
          players: [makePlayer({ name: 'Bob', score: 500, position: 1 }), makePlayer({ name: 'Alice', position: 2 })],
          currentCard: '200', cards: ['300'], previousPlayerName: 'Bob', previousCard: '400',
          previousScore: 500, previousWasSuccess: true, finished: false,
          drawCardMidTurn: draw, undo,
        });
        render(<Game />);
        const input = screen.getByPlaceholderText('game.controls.scorePlaceholder');
        fireEvent.change(input, { target: { value: '500' } });
        return {
          input, draw, undo,
          drawButton: screen.getByTestId('physical-draw-next-card'),
          undoButton: screen.getByRole('button', { name: 'game.controls.undo' }),
          settle: () => act(async () => { refuse(null); }),
        };
      };

      it('locks Undo only until a refused physical Draw settles', async () => {
        const { input, draw, undo, drawButton, undoButton, settle } = startWithUndoableTurn();
        const before = localStorage.getItem('tutto_physical_turn_state');
        expect(undoButton).toBeEnabled();

        fireEvent.click(drawButton);

        expect(draw).toHaveBeenCalledTimes(1);
        expect(undoButton).toBeDisabled();
        expect(screen.getByRole('button', { name: 'game.controls.endGame' })).toBeEnabled();
        fireEvent.click(undoButton);
        expect(screen.queryByText('game.controls.undoConfirm')).not.toBeInTheDocument();
        expect(undo).not.toHaveBeenCalled();

        await settle();

        expect(input).toBeEnabled();
        expect(input).toHaveValue(500);
        expect(useGameStore.getState()).toMatchObject({ currentPlayerIndex: 1, currentCard: '200', cards: ['300'] });
        expect(localStorage.getItem('tutto_physical_turn_state')).toBe(before);
        expect(undoButton).toBeEnabled();
        fireEvent.click(undoButton);
        fireEvent.click(screen.getByText('common.confirm'));
        expect(undo).toHaveBeenCalledTimes(1);
        expect(useGameStore.getState().currentPlayerIndex).toBe(0);
      });

      it('ignores an already-open Undo confirmation raced by a physical Draw', async () => {
        const { input, draw, undo, drawButton, undoButton, settle } = startWithUndoableTurn();
        fireEvent.click(undoButton);
        const staleConfirm = screen.getByText('common.confirm');

        act(() => {
          fireEvent.click(drawButton);
          // This represents the exiting confirm panel still carrying its old
          // click handler, not the button from a fresh dialog after the Draw.
          expect(staleConfirm).toBeInTheDocument();
          fireEvent.click(staleConfirm);
        });

        expect(draw).toHaveBeenCalledTimes(1);
        expect(undo).not.toHaveBeenCalled();
        expect(useGameStore.getState().currentPlayerIndex).toBe(1);
        expect(screen.queryByText('game.controls.undoConfirm')).not.toBeInTheDocument();

        await settle();

        expect(input).toHaveValue(500);
        expect(undoButton).toBeEnabled();
        expect(undo).not.toHaveBeenCalled();
      });
    });

    it('drawing the next card records the chain, and the final bank carries every card', async () => {
      const mockDraw = vi.fn(async () => {
        useGameStore.setState({ currentCard: '400' });
        return '400' as const;
      });
      useGameStore.setState({ currentCard: '300', drawCardMidTurn: mockDraw });
      render(<Game />);

      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(scoreInput, { target: { value: '350' } });
      await drawNextPhysicalCard();
      expect(mockDraw).toHaveBeenCalled();
      expect(mockNextTurn).not.toHaveBeenCalled();

      // The card-flip animation GameControls plays on the '300'->'400' change
      // above hides the controls until it has finished (AnimatePresence is a
      // pass-through in this file, so nothing lingers mid-transition either);
      // the running total is checked and edited once they are back.
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
      // The running total stays in the input across the draw.
      expect((screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement).value).toBe('350');
      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '1150' } });
      fireEvent.click(screen.getByText('game.controls.nextTurn'));
      expect(mockNextTurn).toHaveBeenCalledWith(1150, true, expect.objectContaining({
        cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
        tuttoCount: 1,
        ended: 'banked',
      }));
    });

    // Feuerwerk ends the turn on its null, banking whatever was accumulated —
    // there is no tutto to carry into another card, so drawing on is not a
    // move the rules have. Digital mode has always refused it (see
    // canDrawAfterTutto in DiceGame); physical offered the button anyway.
    it('offers no draw on Feuerwerk — its null banks and ends the turn', () => {
      const mockDraw = vi.fn();
      useGameStore.setState({ currentCard: 'Feuerwerk', drawCardMidTurn: mockDraw });
      render(<Game />);

      // The rest of the card's controls are untouched: the total is still
      // entered and banked here, only the draw is gone.
      expect(screen.getByPlaceholderText('game.controls.scorePlaceholder')).toBeInTheDocument();
      expect(screen.getByText('game.controls.nextTurn')).toBeInTheDocument();
      expect(screen.queryByTestId('physical-draw-next-card')).not.toBeInTheDocument();

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '750' } });
      fireEvent.click(screen.getByText('game.controls.nextTurn'));
      expect(mockDraw).not.toHaveBeenCalled();
      expect(mockNextTurn).toHaveBeenCalledWith(750, true, expect.objectContaining({
        cards: [{ card: 'Feuerwerk', completed: true }],
        ended: 'banked',
      }));
    });

    // Feuerwerk completes by banking (see TurnCardPlayed), which is what
    // digital records for the same turn — physical said `completed: false`
    // because the flag it passes is the special cards' bank-or-draw choice,
    // and Feuerwerk never opens one.
    it('marks a banked Feuerwerk completed, without counting a tutto for it', () => {
      useGameStore.setState({ currentCard: 'Feuerwerk' });
      render(<Game />);

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '750' } });
      fireEvent.click(screen.getByText('game.controls.nextTurn'));

      expect(mockNextTurn).toHaveBeenCalledWith(750, true, expect.objectContaining({
        cards: [{ card: 'Feuerwerk', completed: true }],
        tuttoCount: 0,
        ended: 'banked',
      }));
    });

    it('leaves a Feuerwerk that banked nothing uncompleted — it reached no goal', () => {
      useGameStore.setState({ currentCard: 'Feuerwerk' });
      render(<Game />);

      fireEvent.click(screen.getByText('game.controls.nextTurn'));

      expect(mockNextTurn).toHaveBeenCalledWith(0, false, expect.objectContaining({
        cards: [{ card: 'Feuerwerk', completed: false }],
        tuttoCount: 0,
        ended: 'null',
      }));
    });

    it('keeps a Feuerwerk drawn onto a chain out of the tutto count', async () => {
      const mockDraw = vi.fn(async () => {
        useGameStore.setState({ currentCard: 'Feuerwerk' });
        return 'Feuerwerk' as const;
      });
      useGameStore.setState({ currentCard: '300', drawCardMidTurn: mockDraw });
      render(<Game />);

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '1300' } });
      await drawNextPhysicalCard();
      // Let the card-flip GameControls plays on the card change finish before
      // editing the score input again (see the matching comment above).
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '1600' } });
      fireEvent.click(screen.getByText('game.controls.nextTurn'));

      // Only the 300's tutto is known to have happened: the Feuerwerk was
      // completed by banking, not by clearing six dice.
      expect(mockNextTurn).toHaveBeenCalledWith(1600, true, expect.objectContaining({
        cards: [{ card: '300', completed: true }, { card: 'Feuerwerk', completed: true }],
        tuttoCount: 1,
        ended: 'banked',
      }));
    });

    it('a Stop card drawn mid-chain auto-forfeits the whole chain (online)', async () => {
      const mockDraw = vi.fn(async () => {
        useGameStore.setState({ currentCard: 'Stop' });
        return 'Stop' as const;
      });
      useGameStore.setState({ currentCard: '300', drawCardMidTurn: mockDraw });
      render(<Game />);

      fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '500' } });
      await drawNextPhysicalCard();
      // The online Stop auto-continue commits the chain forfeit, once the
      // buzzer's own card-flip wait plus the auto-continue delay both elapse.
      act(() => { vi.advanceTimersByTime(CARD_FLIP_MS + STOP_CARD_AUTO_CONTINUE_MS); });

      expect(mockNextTurn).toHaveBeenCalledWith(0, false, expect.objectContaining({
        cards: [{ card: '300', completed: true }, { card: 'Stop', completed: false }],
        ended: 'stopCard',
      }));
      expect(mockNextTurn).toHaveBeenCalledTimes(1);
    });

    it('hides the Apply-bonus helper for classic (the total is entered fully computed)', () => {
      useGameStore.setState({ currentCard: 'x2' });
      render(<Game />);
      expect(screen.queryByText('game.controls.applyBonus')).not.toBeInTheDocument();
    });

    it('a classic Kleeblatt keeps the committing Yes/No (instant win or forfeit)', () => {
      useGameStore.setState({ currentCard: 'Kleeblatt' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));
      expect(mockNextTurn).toHaveBeenCalledWith(0, true, expect.objectContaining({
        cards: [{ card: 'Kleeblatt', completed: true }],
        tuttoCount: 2,
        ended: 'banked',
      }));
    });

    describe('chain persistence across a reload', () => {
      beforeEach(() => {
        localStorage.clear();
      });

      afterEach(() => {
        localStorage.clear();
      });

      it('restores the chain and the typed running total from the turn cache', () => {
        useGameStore.setState({ currentCard: '400', round: 3, currentPlayerIndex: 0 });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:3:0:400:classic',
          cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '350',
        }));
        render(<Game />);

        const input = screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement;
        expect(input.value).toBe('350');

        fireEvent.click(screen.getByText('game.controls.nextTurn'));
        expect(mockNextTurn).toHaveBeenCalledWith(350, true, expect.objectContaining({
          cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
          ended: 'banked',
        }));
      });

      it('restores straight into the bank-or-draw choice when the Yes was already answered', () => {
        useGameStore.setState({ currentCard: 'Kniffel', round: 2, currentPlayerIndex: 0 });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:2:0:Kniffel:classic',
          cards: [{ card: 'Kniffel', completed: true }],
          plusMinusScores: [],
          awaitingChoice: true,
          scoreInput: '2000',
        }));
        render(<Game />);

        // The choice controls, not the yes/no buttons.
        expect(screen.getByTestId('physical-draw-next-card')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /game.controls.yes/i })).not.toBeInTheDocument();
        expect((screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement).value).toBe('2000');
      });

      it('refuses to draw past the chain-card cap, and the bank still carries the capped chain', async () => {
        // Every validator that carries a chain (this cache, the pushed
        // snapshot, the turn summary) refuses anything past MAX_CHAIN_CARDS
        // wholesale — and the refusal must land BEFORE drawCardMidTurn, or
        // the drawn card would vanish from both the chain and the deck.
        const mockDraw = vi.fn(async () => '400' as const);
        useGameStore.setState({ currentCard: '300', round: 1, drawCardMidTurn: mockDraw });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:1:0:300:classic',
          cards: [
            ...Array.from({ length: MAX_CHAIN_CARDS - 1 }, () => ({ card: '300', completed: true })),
            { card: '300', completed: false },
          ],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '500',
        }));
        render(<Game />);

        await drawNextPhysicalCard();
        expect(mockDraw).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('game.controls.nextTurn'));
        expect(mockNextTurn).toHaveBeenCalledWith(500, true, expect.objectContaining({ ended: 'banked' }));
        expect(nonNull(mockNextTurn.mock.calls[0][2]).cards).toHaveLength(MAX_CHAIN_CARDS);
      });

      it('a second tap during the server round trip does not spend a second card', async () => {
        // drawCardMidTurn is a SERVER round trip online (see the header note),
        // so the button stays live across the await -- it has no disabled
        // state and canDrawAnotherCard reads a chain that only grows once the
        // answer lands. A double-tap therefore deals TWICE for one tutto: two
        // cards off the room deck, two turn-timer restarts, and the extra card
        // enters the chain marked completed although it was never rolled --
        // which buildSummary counts as a tutto and feeds into mostCardsInTurn,
        // a permanently MAX-merged lifetime record. DiceGame's own call site
        // has guarded this since the draw became asynchronous
        // (drawInFlightRef); this path was left behind.
        let releaseDraw: (card: '400') => void = () => {};
        const mockDraw = vi.fn(() => new Promise<'400'>(resolve => { releaseDraw = resolve; }));
        useGameStore.setState({ currentCard: '300', round: 1, drawCardMidTurn: mockDraw });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:1:0:300:classic',
          cards: [{ card: '300', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '500',
        }));
        render(<Game />);

        await drawNextPhysicalCard();
        await drawNextPhysicalCard();

        expect(mockDraw, 'the in-flight draw swallows the second tap').toHaveBeenCalledTimes(1);

        await act(async () => { releaseDraw('400'); await Promise.resolve(); });
      });

      // UI-7: drawInFlightRef alone is a re-entrancy guard, not visual
      // feedback -- a ref read in render doesn't itself cause one, so the
      // button showed nothing while the (network) round trip above was
      // pending. isDrawing gives it a disabled/aria-busy state that actually
      // re-renders.
      it('disables the draw button and marks it busy while the draw is pending, then re-enables it once it settles', async () => {
        let releaseDraw: (card: '400') => void = () => {};
        const mockDraw = vi.fn(() => new Promise<'400'>(resolve => { releaseDraw = resolve; }));
        useGameStore.setState({ currentCard: '300', round: 1, drawCardMidTurn: mockDraw });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:1:0:300:classic',
          cards: [{ card: '300', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '500',
        }));
        render(<Game />);

        const drawButton = screen.getByTestId('physical-draw-next-card');
        expect(drawButton).not.toBeDisabled();
        expect(drawButton).toHaveAttribute('aria-busy', 'false');

        fireEvent.click(drawButton);
        expect(drawButton).toBeDisabled();
        expect(drawButton).toHaveAttribute('aria-busy', 'true');

        await act(async () => { releaseDraw('400'); await Promise.resolve(); });

        expect(drawButton).not.toBeDisabled();
        expect(drawButton).toHaveAttribute('aria-busy', 'false');
      });

      // The same round trip, but the draw comes back empty (the server-side
      // failure case drawCardMidTurn reports by resolving null rather than
      // throwing -- see its own tests in useGameStore.test.ts). The button
      // must not stay stuck disabled just because nothing was drawn.
      it('re-enables the draw button after a draw that resolves with no card', async () => {
        let releaseDraw: (card: null) => void = () => {};
        const mockDraw = vi.fn(() => new Promise<null>(resolve => { releaseDraw = resolve; }));
        useGameStore.setState({ currentCard: '300', round: 1, drawCardMidTurn: mockDraw });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:1:0:300:classic',
          cards: [{ card: '300', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '500',
        }));
        render(<Game />);

        const drawButton = screen.getByTestId('physical-draw-next-card');
        fireEvent.click(drawButton);
        expect(drawButton).toBeDisabled();

        await act(async () => { releaseDraw(null); await Promise.resolve(); });

        expect(drawButton).not.toBeDisabled();
        expect(drawButton).toHaveAttribute('aria-busy', 'false');
      });

      it('allows the draw right up to the cap, then refuses', async () => {
        const mockDraw = vi.fn(async () => {
          useGameStore.setState({ currentCard: '400' });
          return '400' as const;
        });
        useGameStore.setState({ currentCard: '300', round: 1, drawCardMidTurn: mockDraw });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:1:0:300:classic',
          cards: [
            ...Array.from({ length: MAX_CHAIN_CARDS - 2 }, () => ({ card: '300', completed: true })),
            { card: '300', completed: false },
          ],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '500',
        }));
        render(<Game />);

        await drawNextPhysicalCard();
        expect(mockDraw).toHaveBeenCalledTimes(1); // MAX_CHAIN_CARDS - 1 → the cap
        // The draw flips the card; the controls (and the draw button) are
        // back once the flip has finished.
        act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
        await drawNextPhysicalCard();
        expect(mockDraw).toHaveBeenCalledTimes(1); // at the cap → refused
      });

      it('discards a cache stamped for a different turn instead of resuming it', () => {
        useGameStore.setState({ currentCard: '400', round: 4, currentPlayerIndex: 0 });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:3:0:400:classic', // an earlier round's turn
          cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: '350',
        }));
        render(<Game />);

        expect((screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement).value).toBe('');
        expect(localStorage.getItem('tutto_physical_turn_state')).toBeNull();

        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '500' } });
        fireEvent.click(screen.getByText('game.controls.nextTurn'));
        expect(mockNextTurn).toHaveBeenCalledWith(500, true, expect.objectContaining({
          cards: [{ card: '400', completed: false }],
        }));
      });

      it('persists the typed total on the first card, before any chain action', () => {
        useGameStore.setState({ currentCard: '300', round: 1, currentPlayerIndex: 0 });
        render(<Game />);

        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '350' } });
        const cached = JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null');
        expect(cached).toMatchObject({
          turnKey: 'local:1:0:300:classic',
          cards: [{ card: '300', completed: false }],
          scoreInput: '350',
        });

        // Clearing the input leaves nothing worth keeping.
        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '' } });
        expect(localStorage.getItem('tutto_physical_turn_state')).toBeNull();
      });

      it('a garbled score input does not take the restored chain down with it', () => {
        useGameStore.setState({ currentCard: '400', round: 2, currentPlayerIndex: 0 });
        localStorage.setItem('tutto_physical_turn_state', JSON.stringify({
          turnKey: 'local:2:0:400:classic',
          cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
          plusMinusScores: [],
          awaitingChoice: false,
          scoreInput: 'not-a-number!',
        }));
        render(<Game />);

        // The input falls back to empty; the chain — which feeds undo and
        // every per-card counter — still restores.
        expect((screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement).value).toBe('');
        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '500' } });
        fireEvent.click(screen.getByText('game.controls.nextTurn'));
        expect(mockNextTurn).toHaveBeenCalledWith(500, true, expect.objectContaining({
          cards: [{ card: '300', completed: true }, { card: '400', completed: false }],
        }));
      });

      it('an externally advanced turn resets the input and leaves no phantom cache entry', () => {
        // Undo, the online Stop auto-continue and a server timeout advance
        // the turn slot without passing through the commit handlers that
        // reset the input. Digits surviving into the new slot would be
        // re-cached by the write-through under the NEW turn's key — undoing
        // the lifecycle clear one render later.
        useGameStore.setState({ currentCard: '300', round: 1, currentPlayerIndex: 0 });
        render(<Game />);

        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '500' } });
        expect(JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null')).not.toBeNull();

        // The slot changes underneath the component (e.g. undo rewinding).
        act(() => { useGameStore.setState({ round: 2 }); });

        expect((screen.getByPlaceholderText('game.controls.scorePlaceholder') as HTMLInputElement).value).toBe('');
        expect(localStorage.getItem('tutto_physical_turn_state')).toBeNull();
      });

      it('writes the cache as the chain grows and clears it on commit', async () => {
        const mockDraw = vi.fn(async () => {
          useGameStore.setState({ currentCard: '400' });
          return '400' as const;
        });
        useGameStore.setState({ currentCard: 'Kniffel', round: 1, currentPlayerIndex: 0, drawCardMidTurn: mockDraw });
        render(<Game />);

        fireEvent.click(screen.getByRole('button', { name: /game.controls.yes/i }));
        let cached = JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null');
        expect(cached).toMatchObject({
          turnKey: 'local:1:0:Kniffel:classic',
          cards: [{ card: 'Kniffel', completed: true }],
          awaitingChoice: true,
        });

        await drawNextPhysicalCard();
        cached = JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null');
        expect(cached).toMatchObject({
          // Stamped with the POST-draw card, the same key a reload will build.
          turnKey: 'local:1:0:400:classic',
          cards: [{ card: 'Kniffel', completed: true }, { card: '400', completed: false }],
          awaitingChoice: false,
        });

        // The draw flipped the card; the score input is back once the flip
        // has finished.
        act(() => { vi.advanceTimersByTime(CARD_FLIP_MS); });
        fireEvent.change(screen.getByPlaceholderText('game.controls.scorePlaceholder'), { target: { value: '2400' } });
        fireEvent.click(screen.getByText('game.controls.nextTurn'));
        expect(mockNextTurn).toHaveBeenCalled();
        expect(localStorage.getItem('tutto_physical_turn_state')).toBeNull();
      });
    });
  });

  describe('Local Game Dice Caching', () => {
    beforeEach(() => {
      localStorage.clear();
      useGameStore.setState({
        mode: 'local',
        isOnline: false,
        currentPlayerIndex: 0,
        currentCard: 'x2',
        diceMode: 'digital',
        myName: 'LocalPlayer',
        players: [
          makePlayer({ name: 'LocalPlayer', position: 1, color: '#FF5733' })
        ],
      });
    });

    it('auto-opens DiceGame when cached dice state exists in localStorage for local games', () => {
      // Set up cached dice game state
      const cachedState = { turnScore: 150, keptDice: [], currentRoll: [], turnKey: 'local:1:0:x2:modernized' };
      localStorage.setItem('tutto_dice_turn_state', JSON.stringify(cachedState));

      render(<Game />);

      // After a small delay to let useEffect run
      act(() => {
        vi.advanceTimersByTime(100);
      });

      // DiceGame should be visible (modal wrapper should show the dice game)
      const diceGame = screen.getByTestId('mock-dice-game');
      expect(diceGame).toBeInTheDocument();
    });

    it('does not auto-open DiceGame when physical dice mode is active', () => {
      useGameStore.setState({
        diceMode: 'physical',
      });

      const cachedState = { turnScore: 75, keptDice: [], currentRoll: [], turnKey: 'local:1:0:x2:modernized' };
      localStorage.setItem('tutto_dice_turn_state', JSON.stringify(cachedState));

      render(<Game />);

      act(() => {
        vi.advanceTimersByTime(100);
      });

      // DiceGame should not appear even with cached state
      const diceGame = screen.queryByTestId('mock-dice-game');
      expect(diceGame).not.toBeInTheDocument();
    });

    it('does not show spurious resume toast when liveTurnState updates during active dice game', () => {
      // No cached state at mount — user opens dice game manually
      render(<Game />);

      const mockAddToast = vi.fn();
      act(() => {
        useGameStore.setState({ addToast: mockAddToast });
      });

      // Simulate liveTurnState being written after first dice roll (DiceGame calls onStateChange)
      act(() => {
        useGameStore.setState({
          liveTurnState: makeDiceSnapshot({ turnScore: 50 })
        });
        // This also writes to localStorage (as setLiveTurnState does)
        localStorage.setItem('tutto_dice_turn_state', JSON.stringify({ turnScore: 50, turnKey: 'local:1:0:x2:modernized' }));
        vi.advanceTimersByTime(400); // past DiceGame's 300ms debounce
      });

      // The toast should NOT have been called — no cache was present at mount
      expect(mockAddToast).not.toHaveBeenCalledWith('game.resumingDiceGame');
      // And the dice game modal should not have been auto-opened
      // (it was never opened because there was no cached state at mount)
    });

    it('clears liveTurnState in the store when the dice turn ends in local mode', () => {
      const cachedState = { turnScore: 100, keptDice: [], currentRoll: [], turnKey: 'local:1:0:x2:modernized' };
      localStorage.setItem('tutto_dice_turn_state', JSON.stringify(cachedState));

      render(<Game />);

      act(() => {
        vi.advanceTimersByTime(100);
      });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      // Simulate store having a liveTurnState (from dice rolls during this turn)
      act(() => {
        useGameStore.setState({ liveTurnState: makeDiceSnapshot({ turnScore: 100 }) });
      });

      expect(useGameStore.getState().liveTurnState).not.toBeNull();

      // Verify the store's setLiveTurnState clears it once the turn resolves.
      act(() => {
        useGameStore.getState().setLiveTurnState(null);
      });

      expect(useGameStore.getState().liveTurnState).toBeNull();
    });
  });

  describe('Online Reconnect Dice Resume', () => {
    beforeEach(() => {
      localStorage.clear();
      useGameStore.setState({
        mode: 'online',
        isOnline: true,
        currentPlayerIndex: 0,
        currentCard: 'x2',
        diceMode: 'digital',
        myName: 'Alice',
        players: [makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 })],
        liveTurnState: null,
        justReconnected: false,
      });
    });

    it('auto-opens DiceGame and shows the resume toast when reconnecting mid-roll on my turn', () => {
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        liveTurnState: makeDiceSnapshot({ turnScore: 200 }),
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockAddToast).toHaveBeenCalledWith('game.resumingDiceGame');
    });

    it('refuses a chain snapshot that predates a mid-chain draw', () => {
      // The relayed snapshot carries no turn key (the server strips it), so
      // re-stamping it with the current one asserts it belongs to the current
      // card. The ~300ms snapshot debounce means a draw can land while the
      // last pushed snapshot still describes the card BEFORE it — resuming
      // that one hands its six kept dice and its accumulated total to a card
      // the player never played, letting them bank a chain they did not earn.
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        currentCard: 'Kniffel',
        ruleset: 'classic',
        liveTurnState: {
          turnScore: 2000,
          keptDice: [1, 2, 3, 4, 5, 6].map(v => ({ id: `d${v}`, val: v })),
          currentRoll: [],
          kniffelProgress: [],
          tuttosThisTurn: 1,
          cardsThisTurn: ['300'], // the chain still ends on the PREVIOUS card
          plusMinusScores: [],
          chainTuttoCount: 1,
        },
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(mockAddToast).not.toHaveBeenCalledWith('game.resumingDiceGame');
      expect(localStorage.getItem('tutto_dice_turn_state')).toBeNull();
    });

    it('still resumes a chain snapshot that does describe the current card', () => {
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        currentCard: 'Kniffel',
        ruleset: 'classic',
        liveTurnState: {
          turnScore: 2000,
          keptDice: [], currentRoll: [], kniffelProgress: [], tuttosThisTurn: 0,
          cardsThisTurn: ['300', 'Kniffel'],
          plusMinusScores: [], chainTuttoCount: 1,
        },
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockAddToast).toHaveBeenCalledWith('game.resumingDiceGame');
    });

    it('does not show the resume UI when the reconnect is not resumable (e.g. a spectator)', () => {
      const mockAddToast = vi.fn();
      // Reconnecting as a spectator (not the active player) — nothing to resume.
      useGameStore.setState({
        addToast: mockAddToast,
        myName: 'Bob',
        justReconnected: true,
        liveTurnState: null,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(mockAddToast).not.toHaveBeenCalledWith('game.resumingDiceGame');
    });

    it('only shows the resume UI once per reconnect episode, even if liveTurnState changes again while justReconnected is still true', () => {
      // Simulates DiceGame's own onStateChange firing ~300ms after it mounts to
      // resume (see DiceGame.tsx), which updates liveTurnState again before the
      // store's next gameState round-trip has had a chance to clear
      // justReconnected.
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        liveTurnState: makeDiceSnapshot({ turnScore: 200 }),
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });
      expect(mockAddToast).toHaveBeenCalledTimes(1);

      act(() => {
        useGameStore.setState({ liveTurnState: makeDiceSnapshot({ turnScore: 250 }) });
        vi.advanceTimersByTime(100);
      });

      // Still only the one toast — justReconnected hasn't changed, only liveTurnState.
      expect(mockAddToast).toHaveBeenCalledTimes(1);
    });
    it('does not show the resume UI when the active player reconnects but diceMode is physical', () => {
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        // It IS my turn and there IS a live state — but dice mode is physical, so
        // no digital DiceGame to resume.
        liveTurnState: makeDiceSnapshot({ turnScore: 200 }),
        diceMode: 'physical',
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(mockAddToast).not.toHaveBeenCalledWith('game.resumingDiceGame');
    });

    it('does not show the resume UI when the active player reconnects but liveTurnState is null (turn not yet started)', () => {
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        // It IS my turn in digital mode, but there is no in-flight dice state to
        // restore — nothing mid-roll.
        liveTurnState: null,
        diceMode: 'digital',
        justReconnected: true,
      });

      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(mockAddToast).not.toHaveBeenCalledWith('game.resumingDiceGame');
    });

    it('fires the resume toast for each successive reconnect episode in the same session', () => {
      // Verifies that onlineReconnectHandledRef is correctly reset between
      // episodes so a second reconnect is not silently swallowed.
      const mockAddToast = vi.fn();
      useGameStore.setState({
        addToast: mockAddToast,
        liveTurnState: makeDiceSnapshot({ turnScore: 200 }),
        justReconnected: true,
      });

      const { unmount } = render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });
      expect(mockAddToast).toHaveBeenCalledTimes(1);

      // Simulate the store's self-clear after the next gameState event.
      act(() => {
        useGameStore.setState({ justReconnected: false });
        vi.advanceTimersByTime(100);
      });

      unmount();

      // Second reconnect episode: fresh mount, flag set again.
      useGameStore.setState({ justReconnected: true });
      render(<Game />);
      act(() => { vi.advanceTimersByTime(100); });

      expect(mockAddToast).toHaveBeenCalledTimes(2);
    });
  });

  describe('undo while the dice panel is open', () => {
    // The panel covers the screen but the controls behind it stay mounted and
    // focusable (no focus trap, no inert) — so Undo was reachable by Tab from
    // behind it. Undoing hands the turn back to the PREVIOUS player while the
    // current one's dice panel is still up, and their roll then commits onto
    // whoever undo just made current.
    beforeEach(() => {
      // The panel must only ever be open because THIS test opened it — the
      // reconnect-resume path above reopens it from a cached snapshot.
      localStorage.clear();
      useGameStore.setState({
        diceMode: 'digital',
        currentCard: 'x2',
        round: 2,
        previousCard: '300',
        previousScore: 500,
        previousPlayerName: 'Alice',
        previousWasBust: false,
        finished: false,
        justReconnected: false,
        liveTurnState: null,
      });
    });

    afterEach(() => {
      localStorage.clear();
    });

    const undoButton = () => screen.getByText('game.controls.undo').closest('button') as HTMLButtonElement;

    it('offers undo while the panel is closed', () => {
      render(<Game />);
      expect(undoButton()).toBeEnabled();
    });

    it('withdraws undo for as long as the panel is open, and offers it again after', () => {
      render(<Game />);

      fireEvent.click(screen.getByText('game.controls.rollDice'));
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(undoButton()).toBeDisabled();

      // The mocked DiceGame never completes, so the panel is closed the way an
      // externally advanced turn closes it: the turn moves to someone else.
      // Host, so this client may still undo once it is no longer its turn
      // (an earlier test used to leave isHost: true behind for this one).
      act(() => {
        useGameStore.setState({ isOnline: true, isHost: true, myName: 'Bob', currentPlayerIndex: 0 });
      });
      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(undoButton()).toBeEnabled();
    });
  });

  describe('undo eligibility', () => {
    const undoButton = () => screen.getByText('game.controls.undo').closest('button') as HTMLButtonElement;

    // Bug: hasUndoableTurn used to check only previousCard/previousPlayerName
    // being non-null, not whether that player was still in the roster. A left
    // (or kicked, or reconnect-timed-out) previous player left Undo enabled
    // for a click calculateUndo would then silently refuse — canUndoState
    // (shared with calculateUndo's own guard) closes that gap.
    it('disables undo when the previous player left the roster', () => {
      useGameStore.setState({
        currentCard: 'x2',
        currentPlayerIndex: 0,
        players: [makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 })],
        previousCard: '300',
        previousScore: 500,
        previousPlayerName: 'Bob', // no longer in players
        finished: false,
      });
      render(<Game />);
      expect(undoButton()).toBeDisabled();
    });
  });

  describe('the Stop card controls while the dice panel is open', () => {
    // Same exposure as Undo above: the panel covers the screen but the
    // controls behind it stay mounted and reachable. A classic chain that
    // draws a Stop inside DiceGame flips the store card to 'Stop' while the
    // panel stays up showing the forfeit summary, which DiceGame commits
    // itself — a live Continue behind it commits the turn a second time,
    // without that summary. Whether that button renders is pinned in
    // GameControls.test.tsx: jsdom never finishes a framer-motion exit
    // animation, so the controls block the flip to Stop swaps in never
    // mounts here at all, and this level can only assert the commit.
    beforeEach(() => {
      // The panel must only ever be open because THIS test opened it.
      localStorage.clear();
      useGameStore.setState({
        // Online, because the Stop auto-continue only arms itself under
        // isOnline && isMyTurn (Game.tsx) — offline there is no timer to catch
        // and the "commits nothing" assertion below could never fail.
        isOnline: true,
        ruleset: 'classic',
        diceMode: 'digital',
        currentCard: '300',
        justReconnected: false,
        liveTurnState: null,
      });
    });

    afterEach(() => {
      // Store state is not reset here: the outer beforeEach already restores
      // ruleset/isOnline for every test, and resetting here runs before RTL
      // unmounts Game, so the update would land outside act().
      localStorage.clear();
    });

    it('offers a committing Continue on a Stop card while the panel is closed', () => {
      useGameStore.setState({ currentCard: 'Stop' });
      render(<Game />);

      fireEvent.click(screen.getByRole('button', { name: /game.controls.continue/i }));
      expect(mockNextTurn).toHaveBeenCalledTimes(1);
    });

    it('commits nothing from behind the panel when a chain draws a Stop', () => {
      render(<Game />);

      fireEvent.click(screen.getByText('game.controls.rollDice'));
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      // DiceGame drew the Stop mid-chain: the card flips underneath, the
      // panel stays up and keeps the summary it is about to commit.
      act(() => { useGameStore.setState({ currentCard: 'Stop' }); });
      // Past the auto-continue Game.tsx would arm for a Stop it owns — the
      // open panel is the only thing keeping that timer from being scheduled.
      act(() => { vi.advanceTimersByTime(STOP_CARD_AUTO_CONTINUE_MS); });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });
  });

  describe('keyboard shortcuts', () => {
    // Earlier tests in this file (reconnect-resume) can leave justReconnected/
    // liveTurnState set on the shared store, which would auto-open the dice
    // modal on mount here — reset them so each test starts from a clean slate.
    beforeEach(() => {
      useGameStore.setState({ justReconnected: false, liveTurnState: null });
    });

    it('Space opens the dice-roll modal in digital mode', () => {
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      fireEvent.keyDown(window, { key: ' ' });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
    });

    it('Escape does not close the dice-roll modal — it auto-rolls immediately and cannot be backed out of', () => {
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('clicking the backdrop does not close the dice-roll modal', () => {
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      // The shared ModalShell backdrop: it carries no onDismiss for this
      // panel, so the click is a no-op rather than a way out of a turn.
      fireEvent.click(screen.getByTestId('modal-backdrop'));
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('keeps the dice backdrop underneath the gameplay HUD layers', () => {
      // The pre-ModalShell backdrop sat at z-50, below the toasts (z-150),
      // the emoji reactions (z-100) and the corner buttons (z-100) — the
      // "Resuming your dice game..." toast fires exactly when this panel
      // opens, and reactions land mid-roll. ModalShell's default z-200
      // backdrop buried all of them, so this panel carries the variant that
      // restores the old layer. jsdom computes no stacking, hence the pin
      // on the class itself.
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(screen.getByTestId('modal-backdrop')).toHaveClass('modal-backdrop-under-hud');
    });

    it('the open dice panel is announced as a modal dialog', () => {
      // It was the one full-screen overlay in the app that was not a
      // ModalShell: no dialog role, no aria-modal, so nothing told assistive
      // tech a dialog had opened and Tab walked straight into the page behind.
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);

      expect(document.querySelector('[aria-modal="true"]')).toBeNull();

      fireEvent.click(screen.getByText('game.controls.rollDice'));

      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(dialog).toContainElement(screen.getByTestId('mock-dice-game'));
    });

    it('names the dice panel after the card being played', () => {
      // aria-modal with no name announces a bare "dialog". A direct label
      // rather than a referenced heading, because the panel's own <h2> is
      // swapped out for the summary and the drawn-card reveal — there is no id
      // that is always there to point at.
      useGameStore.setState({ diceMode: 'digital', currentCard: 'Plus_Minus' });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      expect(screen.getByRole('dialog')).toHaveAccessibleName('dice.title - Plus/Minus');
    });

    it('escape does not dismiss the dice panel', () => {
      // Once opened it auto-rolls immediately; there is no backing out of a
      // turn already in progress (the backdrop click above is refused for the
      // same reason).
      useGameStore.setState({ diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);
      fireEvent.click(screen.getByText('game.controls.rollDice'));

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
    });

    it('Enter submits the physical-mode score input as Next Turn', () => {
      useGameStore.setState({ diceMode: 'physical', currentCard: '200' });
      render(<Game />);

      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      fireEvent.change(scoreInput, { target: { value: '350' } });
      fireEvent.keyDown(window, { key: 'Enter' });

      expect(mockNextTurn).toHaveBeenCalledWith(350, true);
    });

    it('Space answers Yes for a physical-mode Yes/No card (Kniffel)', () => {
      useGameStore.setState({ diceMode: 'physical', currentCard: 'Kniffel' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' });
      expect(mockNextTurn).toHaveBeenCalledWith(0, true);
    });

    it('Space continues past a Stop card', () => {
      useGameStore.setState({ diceMode: 'physical', currentCard: 'Stop' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' });
      expect(mockNextTurn).toHaveBeenCalledWith(0, false);
    });

    it('opens Roll Dice via Space in digital mode even for a Yes/No card (digital always shows Roll Dice)', () => {
      useGameStore.setState({ diceMode: 'digital', currentCard: 'Kniffel' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('ignores the shortcut when it is not the player\'s turn', () => {
      useGameStore.setState({ diceMode: 'physical', currentCard: '200', myName: 'Bob' });
      render(<Game />);

      fireEvent.keyDown(window, { key: 'Enter' });
      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('Space does not commit a Stop card while the dice modal is open (classic mid-chain Stop)', () => {
      // A classic chain drew a Stop inside DiceGame: the store card flips to
      // 'Stop' while the modal stays up showing the forfeit summary, which
      // DiceGame itself commits (with the chain summary). The dice overlay
      // sets no aria-modal — DiceGame's own shortcuts must keep working — so
      // Game's Space/Enter binding stays live and used to commit the turn a
      // second time, without the summary.
      useGameStore.setState({ ruleset: 'classic', diceMode: 'digital', currentCard: 'x2' });
      render(<Game />);

      fireEvent.keyDown(window, { key: ' ' }); // opens the dice modal
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      act(() => { useGameStore.setState({ currentCard: 'Stop' }); });
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: ' ' });
      expect(mockNextTurn).not.toHaveBeenCalled();
      // No ruleset reset here: beforeEach already restores 'modernized', and
      // setting it while Game is still mounted updates state outside act().
    });

    it('ignores the shortcut while focus is inside the score input', () => {
      useGameStore.setState({ diceMode: 'physical', currentCard: '200' });
      render(<Game />);

      const scoreInput = screen.getByPlaceholderText('game.controls.scorePlaceholder');
      scoreInput.focus();
      fireEvent.keyDown(window, { key: 'Enter' });

      expect(mockNextTurn).not.toHaveBeenCalled();
    });

    it('ignores the shortcut while a confirm dialog (e.g. Leave Game) is open, instead of answering a Yes/No card behind it', () => {
      // GameControls is NOT mocked in this file, so this exercises the real
      // ConfirmModal it opens — window.confirm used to make this safe for
      // free (a blocking native dialog swallows all page keyboard input);
      // ConfirmModal doesn't, so without a guard this keypress bubbled
      // straight through to the global shortcut below and answered "Yes" on
      // the Kniffel card while the "leave game?" dialog was still showing.
      useGameStore.setState({ diceMode: 'physical', currentCard: 'Kniffel', isOnline: true, isHost: false });
      render(<Game />);

      fireEvent.click(screen.getByText('game.controls.leaveGame'));
      expect(screen.getByText('game.controls.leaveGameConfirm')).toBeInTheDocument();

      fireEvent.keyDown(window, { key: ' ' });

      expect(mockNextTurn).not.toHaveBeenCalled();
      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(screen.getByText('game.controls.leaveGameConfirm')).toBeInTheDocument();
    });
  });

  describe('pre-game stats snapshot', () => {
    let originalFetch: typeof fetch;
    beforeAll(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('fetches and stores a pre-game stats snapshot for online games', async () => {
      const setPreGameStats = vi.fn();
      global.fetch = vi.fn(() => Promise.resolve(mockFetchJson(
        { highestTurnScore: 1500, fastestWinTurns: 8, fastestLossTurns: null },
      )));

      useGameStore.setState({ isOnline: true, deviceId: 'device-1', setPreGameStats });
      render(<Game />);

      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      // The id rides the header, never the URL — see deviceStatsRequest.
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/stats/device?mode=normalized',
        expect.objectContaining({
          headers: { 'x-tutto-device': 'device-1' },
          signal: expect.any(AbortSignal),
        }),
      );
      expect(setPreGameStats).toHaveBeenCalledWith({
        highestTurnScore: 1500, fastestWinTurns: 8, fastestLossTurns: null,
        highestFeuerwerkTurnScore: null, highestX2TurnScore: null,
        mostCardsInTurn: null, highestForfeitedTurnScore: null,
      });
    });

    it('carries the two classic records into the snapshot', async () => {
      // The device bucket keeps 9 records (RECORD_COLUMNS); PreGameStats
      // declared 5, and the four it dropped included BOTH of the classic-only
      // ones -- mostCardsInTurn and highestForfeitedTurnScore, the records
      // only a chained turn can set. They are fetched, merged and displayed
      // everywhere else; the end screen alone had nothing to compare against,
      // so a classic player's best chain was never announced.
      const setPreGameStats = vi.fn();
      global.fetch = vi.fn(() => Promise.resolve(mockFetchJson(
        { mostCardsInTurn: 4, highestForfeitedTurnScore: 1900 },
      )));

      useGameStore.setState({ isOnline: true, deviceId: 'device-1', setPreGameStats });
      render(<Game />);

      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(setPreGameStats).toHaveBeenCalledWith(expect.objectContaining({
        mostCardsInTurn: 4, highestForfeitedTurnScore: 1900,
      }));
    });

    it('skips the snapshot for a custom game, and clears any left over from an earlier one', async () => {
      // The snapshot exists only to detect a new personal record, and a custom
      // game never claims one — so there is nothing to fetch. Clearing still
      // has to happen: a snapshot kept from an earlier game in the same
      // session would be diffed against this game's numbers.
      const setPreGameStats = vi.fn();
      global.fetch = vi.fn(() => Promise.resolve(mockFetchJson({ highestTurnScore: 1500 })));

      useGameStore.setState({
        isOnline: true, deviceId: 'device-1', setPreGameStats,
        winningScore: 1000,
      });
      render(<Game />);

      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(global.fetch).not.toHaveBeenCalled();
      expect(setPreGameStats).toHaveBeenCalledWith(null);
    });

    it('includes highestFeuerwerkTurnScore/highestX2TurnScore in the pre-game stats snapshot when present', async () => {
      const setPreGameStats = vi.fn();
      global.fetch = vi.fn(() => Promise.resolve(mockFetchJson({
        highestTurnScore: 1500, fastestWinTurns: 8, fastestLossTurns: null,
        highestFeuerwerkTurnScore: 700, highestX2TurnScore: 900,
      })));

      useGameStore.setState({ isOnline: true, deviceId: 'device-1', setPreGameStats });
      render(<Game />);

      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(setPreGameStats).toHaveBeenCalledWith({
        highestTurnScore: 1500, fastestWinTurns: 8, fastestLossTurns: null,
        highestFeuerwerkTurnScore: 700, highestX2TurnScore: 900,
        mostCardsInTurn: null, highestForfeitedTurnScore: null,
      });
    });

    it('does not fetch pre-game stats for local games', () => {
      const setPreGameStats = vi.fn();
      global.fetch = vi.fn();

      useGameStore.setState({ isOnline: false, deviceId: 'device-1', setPreGameStats });
      render(<Game />);

      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('emoji reaction bar', () => {
    it('shows the reaction bar for online games and sends the clicked emoji', () => {
      const sendReaction = vi.fn();
      useGameStore.setState({ isOnline: true, sendReaction });
      render(<Game />);

      fireEvent.click(screen.getByText('🔥'));
      expect(sendReaction).toHaveBeenCalledWith('🔥');
    });

    it('hides the reaction bar for local games', () => {
      useGameStore.setState({ isOnline: false });
      render(<Game />);

      expect(screen.queryByText('🔥')).not.toBeInTheDocument();
    });
  });

  describe('haptic feedback', () => {
    it('vibrates once when it becomes my turn in an online game', () => {
      useGameStore.setState({
        isOnline: true,
        myName: 'Bob',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 }),
          makePlayer({ name: 'Bob', socketId: 'socket2', position: 2 }),
        ],
      });
      render(<Game />);
      expect(vibrateYourTurn).not.toHaveBeenCalled();

      act(() => {
        useGameStore.setState({ currentPlayerIndex: 1 });
      });

      expect(vibrateYourTurn).toHaveBeenCalledTimes(1);
    });

    it('does not vibrate on mount even if it is already my turn', () => {
      useGameStore.setState({ isOnline: true, myName: 'Alice', currentPlayerIndex: 0 });
      render(<Game />);

      expect(vibrateYourTurn).not.toHaveBeenCalled();
    });

    it('does not vibrate for a turn change in a local (non-online) game', () => {
      useGameStore.setState({
        isOnline: false,
        myName: 'Bob',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 }),
          makePlayer({ name: 'Bob', socketId: 'socket2', position: 2 }),
        ],
      });
      render(<Game />);

      act(() => {
        useGameStore.setState({ currentPlayerIndex: 1 });
      });

      expect(vibrateYourTurn).not.toHaveBeenCalled();
    });

    it('vibrates every second for as long as the turn timer reads 10s or under', () => {
      useGameStore.setState({
        isOnline: true, myName: 'Alice', currentPlayerIndex: 0, turnTimeRemaining: 15,
      });
      render(<Game />);
      expect(vibrateTurnUrgent).not.toHaveBeenCalled();

      act(() => {
        useGameStore.setState({ turnTimeRemaining: 10 });
      });
      expect(vibrateTurnUrgent).toHaveBeenCalledTimes(1);

      act(() => {
        useGameStore.setState({ turnTimeRemaining: 9 });
      });
      expect(vibrateTurnUrgent).toHaveBeenCalledTimes(2);

      act(() => {
        useGameStore.setState({ turnTimeRemaining: 8 });
      });
      expect(vibrateTurnUrgent).toHaveBeenCalledTimes(3);
    });

    it('does not vibrate turn-timer urgency for a spectator (not my turn)', () => {
      useGameStore.setState({
        isOnline: true,
        myName: 'Bob',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 }),
          makePlayer({ name: 'Bob', socketId: 'socket2', position: 2 }),
        ],
        turnTimeRemaining: 15,
      });
      render(<Game />);

      act(() => {
        useGameStore.setState({ turnTimeRemaining: 10 });
      });

      expect(vibrateTurnUrgent).not.toHaveBeenCalled();
    });

    it('renders win streak badge when winStreak >= 3', () => {
      useGameStore.setState({
        isOnline: true,
        myName: 'Alice',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1, winStreak: 4 }),
        ],
      });
      render(<Game />);
      expect(screen.getAllByText('🔥 4').length).toBeGreaterThan(0);
    });

    it('does not render win streak badge when winStreak < 3', () => {
      useGameStore.setState({
        isOnline: true,
        myName: 'Alice',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1, winStreak: 2 }),
        ],
      });
      render(<Game />);
      expect(screen.queryByText('🔥 2')).not.toBeInTheDocument();
    });

    it('exposes the host/win-streak emoji badges to screen readers via visually-hidden text (COMP-ISSUE-10)', () => {
      useGameStore.setState({
        isOnline: true,
        myName: 'Alice',
        hostId: 'socket1',
        currentPlayerIndex: 0,
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1, winStreak: 4 }),
        ],
      });
      render(<Game />);
      expect(screen.getAllByText('game.host').length).toBeGreaterThan(0);
      expect(screen.getAllByText(/game.winStreakTitle/).length).toBeGreaterThan(0);
    });
  });

  describe('re-render scope', () => {
    it('does not re-render when an unrelated store slice (toasts) changes', () => {
      let renderCount = 0;
      render(
        <Profiler id="game" onRender={() => { renderCount += 1; }}>
          <Game />
        </Profiler>
      );

      const countAfterMount = renderCount;

      act(() => {
        useGameStore.setState({ toasts: [{ id: 1, message: 'unrelated' }] });
      });

      expect(renderCount).toBe(countAfterMount);
    });

    it('takes the dice panel down in the same commit the turn moves away', () => {
      // The panel is a modal over the whole screen. Closing it from an effect
      // means committing it once more first — on a turn that already belongs
      // to somebody else — and only taking it down on the pass after that.
      useGameStore.setState({
        diceMode: 'digital',
        players: [
          makePlayer({ name: 'Alice', socketId: 'socket1', position: 1 }),
          makePlayer({ name: 'Bob', socketId: 'socket2', position: 2 }),
        ],
      });

      let renderCount = 0;
      render(
        <Profiler id="game" onRender={() => { renderCount += 1; }}>
          <Game />
        </Profiler>
      );
      fireEvent.click(screen.getByText(/game.controls.rollDice/i));
      expect(screen.getByTestId('mock-dice-game')).toBeInTheDocument();

      const countAfterOpen = renderCount;
      act(() => {
        useGameStore.setState({ currentPlayerIndex: 1 });
      });

      expect(screen.queryByTestId('mock-dice-game')).not.toBeInTheDocument();
      expect(renderCount).toBe(countAfterOpen + 1);
    });

    it('does re-render when a field it actually reads (currentCard) changes', () => {
      let renderCount = 0;
      render(
        <Profiler id="game" onRender={() => { renderCount += 1; }}>
          <Game />
        </Profiler>
      );

      const countAfterMount = renderCount;

      act(() => {
        useGameStore.setState({ currentCard: '300' });
      });

      expect(renderCount).toBeGreaterThan(countAfterMount);
    });
  });
});
