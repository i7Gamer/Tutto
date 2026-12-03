import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { usePhysicalChain, readPhysicalChainCache } from './usePhysicalChain';
import { PHYSICAL_TURN_STATE_KEY, buildTurnKey } from '../utils/diceTurnState';
import { MAX_CHAIN_CARDS } from '../types';
import type { CardType, DiceSnapshot, Ruleset } from '../types';
import { blockStorage, restoreStorage } from '../testing/storageStubs';
import { nonNull } from '../testing/factories';

// The turn this suite plays in, and its cache key. Anything stamped with a
// different key belongs to a different turn.
const ROOM = 'R1';
const ROUND = 2;
const SEAT = 1;
const RULESET: Ruleset = 'classic';
const keyFor = (card: CardType) => buildTurnKey(ROOM, ROUND, SEAT, card, RULESET);

// The card a draw is made FROM, which recordDraw now has to be told rather
// than reading off its own ref: the draw is asynchronous (online the server
// deals it), so by the time recordDraw runs the ref names the card that was
// just drawn. Same value defaultArgs mounts with.
const DRAWN_FROM = '200' as CardType;

const defaultArgs = {
  enabled: true,
  roomId: ROOM,
  round: ROUND,
  currentPlayerIndex: SEAT,
  currentCard: '200' as CardType,
  ruleset: RULESET,
  scoreInput: '',
};

const mount = (overrides: Partial<typeof defaultArgs & { onSnapshot: (s: DiceSnapshot | null) => void }> = {}) =>
  renderHook(
    (props) => usePhysicalChain(props),
    { initialProps: { ...defaultArgs, ...overrides } },
  );

const readCache = () => JSON.parse(localStorage.getItem(PHYSICAL_TURN_STATE_KEY) ?? 'null');

const writeCache = (entry: unknown) =>
  localStorage.setItem(PHYSICAL_TURN_STATE_KEY, JSON.stringify(entry));

const validEntry = (overrides = {}) => ({
  turnKey: keyFor('200'),
  cards: [{ card: '200', completed: false }],
  plusMinusScores: [],
  awaitingChoice: false,
  scoreInput: '350',
  ...overrides,
});

describe('readPhysicalChainCache', () => {
  beforeEach(() => localStorage.clear());

  it('returns the entry stamped for exactly this turn', () => {
    writeCache(validEntry());
    expect(readPhysicalChainCache(keyFor('200'))).toEqual({
      turnKey: keyFor('200'),
      cards: [{ card: '200', completed: false }],
      plusMinusScores: [],
      awaitingChoice: false,
      scoreInput: '350',
    });
  });

  it('evicts an entry stamped for another turn rather than resuming into this one', () => {
    writeCache(validEntry({ turnKey: keyFor('300') }));
    expect(readPhysicalChainCache(keyFor('200'))).toBeNull();
    expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
  });

  it.each([
    ['a non-object', '"nope"'],
    ['a missing turnKey', JSON.stringify({ cards: [{ card: '200', completed: false }], plusMinusScores: [], awaitingChoice: false })],
    ['unparseable JSON', '{not json'],
  ])('evicts %s', (_label, raw) => {
    localStorage.setItem(PHYSICAL_TURN_STATE_KEY, raw);
    expect(readPhysicalChainCache(keyFor('200'))).toBeNull();
    expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
  });

  it.each([
    ['an empty card list', { cards: [] }],
    ['a malformed card entry', { cards: [{ card: 'NotACard', completed: false }] }],
    ['a card list past the chain cap', { cards: Array.from({ length: MAX_CHAIN_CARDS + 1 }, () => ({ card: '200', completed: true })) }],
    ['a malformed running-total list', { plusMinusScores: [1000, -1] }],
    ['a non-boolean choice flag', { awaitingChoice: 'yes' }],
  ])('evicts %s — the chain fields are load-bearing for undo', (_label, overrides) => {
    writeCache(validEntry(overrides));
    expect(readPhysicalChainCache(keyFor('200'))).toBeNull();
    expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
  });

  it.each([
    ['not a string', 42],
    ['not digits', '12a'],
    ['longer than any real score', '12345678'],
  ])('keeps the chain and drops a score input that is %s — it is merely retypable', (_label, scoreInput) => {
    writeCache(validEntry({ scoreInput }));
    const restored = readPhysicalChainCache(keyFor('200'));
    expect(restored?.cards).toEqual([{ card: '200', completed: false }]);
    expect(restored?.scoreInput).toBe('');
  });
});

describe('usePhysicalChain', () => {
  beforeEach(() => localStorage.clear());

  describe('while disabled (not a classic physical turn)', () => {
    it('restores nothing and writes nothing', () => {
      writeCache(validEntry());
      const { result } = mount({ enabled: false, scoreInput: '900' });

      expect(result.current.hasChain()).toBe(false);
      expect(result.current.awaitingChoice).toBe(false);
      // The entry is left exactly as it was — untouched, not evicted.
      expect(readCache()).toEqual(validEntry());
    });
  });

  describe('restoring a turn in progress', () => {
    it('resumes the chain, the choice flag and the typed total', () => {
      writeCache(validEntry({
        cards: [{ card: '200', completed: true }, { card: 'Kniffel', completed: false }],
        plusMinusScores: [1200],
        awaitingChoice: true,
      }));
      const { result } = mount();

      expect(result.current.hasChain()).toBe(true);
      expect(result.current.awaitingChoice).toBe(true);
      expect(result.current.buildSummary('banked', true)).toEqual({
        cards: [{ card: '200', completed: true }, { card: 'Kniffel', completed: true }],
        tuttoCount: 2,
        plusMinusScores: [1200],
        ended: 'banked',
      });
    });

    it('keeps the bank minimum unknown for a restored numbered card without an outcome journal', () => {
      writeCache(validEntry({
        cards: [{ card: '300', completed: true }, { card: '200', completed: false }],
        scoreInput: '850',
      }));
      const { result } = mount({ scoreInput: '850' });

      expect(result.current.hasChain()).toBe(true);
      expect(result.current.getBankRequirement('200')).toEqual({ kind: 'minimum', total: null });
    });

    it('starts fresh (and evicts) when the entry belongs to another turn', () => {
      writeCache(validEntry({ turnKey: keyFor('600') }));
      const { result } = mount();

      expect(result.current.hasChain()).toBe(false);
      expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
    });
  });

  describe('recording what the turn did', () => {
    it('completeCurrentCard marks the card done, opens the choice and records the Plus/Minus', () => {
      // The typed total is the chain's running score, and Game adds this
      // card's own +1000 only after this call — so what gets recorded is what
      // the player held when the card resolved, which is what the engine
      // replays the ±1000 against.
      const { result } = mount({ currentCard: 'Plus_Minus', scoreInput: '1800' });

      act(() => result.current.completeCurrentCard(true));

      expect(result.current.awaitingChoice).toBe(true);
      expect(result.current.hasChain()).toBe(true);
      expect(result.current.buildSummary('banked', true)).toMatchObject({
        cards: [{ card: 'Plus_Minus', completed: true }],
        plusMinusScores: [1800],
      });
      expect(readCache()).toMatchObject({ turnKey: keyFor('Plus_Minus'), awaitingChoice: true });
    });

    it('reads a blank running total as zero rather than NaN', () => {
      // Nothing typed yet is a real state: the Yes can be the turn's first act.
      const { result } = mount({ currentCard: 'Plus_Minus' });
      act(() => result.current.completeCurrentCard(true));
      expect(result.current.buildSummary('banked', true).plusMinusScores).toEqual([0]);
    });

    it('does not record a Kniffel among the Plus/Minus successes', () => {
      const { result } = mount({ currentCard: 'Kniffel', scoreInput: '2000' });
      act(() => result.current.completeCurrentCard(false));
      expect(result.current.buildSummary('banked', true).plusMinusScores).toEqual([]);
    });

    it('recordDraw stamps the POST-draw key itself, before the prop catches up', () => {
      // The write recordDraw makes is the one that matters: the store already
      // holds the drawn card, but this render's prop still names the old one,
      // so stamping with the render's key would leave the entry describing a
      // turn slot that has already moved on — and a reload in that window
      // resumes into the wrong card.
      //
      // Nothing here re-runs the write-through effect (awaitingChoice is
      // already false, so setting it false again changes no dependency), which
      // is what makes recordDraw's own write observable. An earlier version of
      // this test called completeCurrentCard first and re-rendered inside the
      // same act(): the effect then rewrote the entry under the new key and
      // the assertion passed no matter what recordDraw had done.
      const { result } = mount();

      act(() => result.current.recordDraw('Kniffel', DRAWN_FROM, 0));

      expect(readCache().turnKey).toBe(keyFor('Kniffel'));
      expect(readCache().cards).toEqual([
        { card: '200', completed: true },
        { card: 'Kniffel', completed: false },
      ]);
    });

    it('appends the drawn card and closes the choice once the prop catches up', () => {
      const { result, rerender } = mount();

      act(() => result.current.completeCurrentCard(false));
      act(() => {
        result.current.recordDraw('Kniffel', DRAWN_FROM, 0);
        rerender({ ...defaultArgs, currentCard: 'Kniffel' });
      });

      expect(result.current.awaitingChoice).toBe(false);
      expect(result.current.buildSummary('banked', false).cards).toEqual([
        { card: '200', completed: true },
        { card: 'Kniffel', completed: false },
      ]);
      expect(readCache().turnKey).toBe(keyFor('Kniffel'));
    });

    it('keeps the origin card and validated total when props move before the reply', () => {
      // The draw is asynchronous — online the SERVER deals the card — so by
      // the time recordDraw runs, the store and this hook's own currentCard
      // ref have already moved on to the drawn card. Reading the ref, as this
      // used to, recorded the drawn card as the card it was drawn from: every
      // chain's first card was replaced by its second.
      const { result, rerender } = mount({ scoreInput: '350' });
      rerender({ ...defaultArgs, currentCard: 'Kniffel', scoreInput: '900' });

      act(() => result.current.recordDraw('Kniffel', DRAWN_FROM, 350));

      expect(result.current.buildSummary('banked', false).cards).toEqual([
        { card: '200', completed: true },
        { card: 'Kniffel', completed: false },
      ]);
      expect(readCache().outcomes.slice(0, 1)).toEqual([
        { card: '200', scoreBefore: 0, scoreAfter: 350, tuttos: 1 },
      ]);
    });

    it('records a draw even before any chain action — the current card is the chain so far', () => {
      const { result } = mount();
      act(() => result.current.recordDraw('600', DRAWN_FROM, 0));
      expect(result.current.buildSummary('banked', false).cards).toEqual([
        { card: '200', completed: true },
        { card: '600', completed: false },
      ]);
    });
  });

  describe('the chain cap', () => {
    it('allows a draw while the chain is short of MAX_CHAIN_CARDS', () => {
      const { result } = mount();
      expect(result.current.canDrawAnotherCard()).toBe(true);
    });

    it('refuses once the chain has reached it — every validator rejects a longer one wholesale', () => {
      writeCache(validEntry({
        cards: Array.from({ length: MAX_CHAIN_CARDS }, () => ({ card: '200', completed: true })),
      }));
      const { result } = mount();
      expect(result.current.canDrawAnotherCard()).toBe(false);
    });
  });

  describe('telling the server what the chain is doing', () => {
    // With real dice the app streams no live snapshot at all (Game wires
    // onStateChange for digital only), so the server saw `liveTurnState:
    // null` for every physical turn — and advanceTurnOnTimeout, which decides
    // "was this classic?" by whether the snapshot carries a chain, committed
    // an AFK classic physical turn through the modernized path: a bust it
    // never rolled, every earlier card's counter thrown away, all three
    // classic records lost, and no summary for undo to put the cards back.
    it('emits the chain, dice-less, as the turn progresses', () => {
      const seen: (DiceSnapshot | null)[] = [];
      const { result } = mount({ onSnapshot: (s) => seen.push(s), scoreInput: '2000' });

      act(() => { result.current.completeCurrentCard(false); });

      const snapshot = nonNull(seen[seen.length - 1]);
      expect(snapshot.cardsThisTurn, 'the chain so far').toEqual(['200']);
      expect(snapshot.turnScore, 'the typed running total is what a timeout forfeits').toBe(2000);
      expect(snapshot.lastCardCompleted, 'they answered Yes; the choice is open').toBe(true);
      // No dice to report — the whole point of physical mode. The spectator
      // panel gates both dice rows on length, so it shows the total instead.
      expect(snapshot.keptDice).toEqual([]);
      expect(snapshot.currentRoll).toEqual([]);
    });

    it('carries every card once the chain grows', () => {
      const seen: (DiceSnapshot | null)[] = [];
      const { result } = mount({ onSnapshot: (s) => seen.push(s), scoreInput: '2000' });

      act(() => { result.current.completeCurrentCard(false); });
      act(() => { result.current.recordDraw('400', DRAWN_FROM, 2000); });

      const snapshot = nonNull(seen[seen.length - 1]);
      expect(snapshot.cardsThisTurn).toEqual(['200', '400']);
      expect(snapshot.lastCardCompleted, 'the new card has not been played yet').toBe(false);
    });

    it('clears the server-side snapshot when the turn commits', () => {
      const seen: (DiceSnapshot | null)[] = [];
      const onSnapshot = (s: DiceSnapshot | null) => seen.push(s);
      const { result, rerender } = mount({ onSnapshot, scoreInput: '2000' });
      act(() => { result.current.completeCurrentCard(false); });

      // Exactly how Game commits: clearChain, then the typed total is reset
      // (handleNextTurn / handleYesNo both do the pair).
      act(() => { result.current.clearChain(); });
      rerender({ ...defaultArgs, onSnapshot, scoreInput: '' });

      expect(seen[seen.length - 1], 'a committed turn leaves nothing live').toBeNull();
    });

    it('stays silent when this is not a classic physical turn', () => {
      const seen: (DiceSnapshot | null)[] = [];
      const { result } = mount({ onSnapshot: (s) => seen.push(s), enabled: false, scoreInput: '2000' });

      act(() => { result.current.completeCurrentCard(false); });

      expect(seen, 'digital streams its own snapshot from DiceGame').toEqual([]);
    });
  });

  describe('buildSummary', () => {
    it('counts a completed Kleeblatt as two tuttos and an unresolved card as none', () => {
      writeCache(validEntry({
        cards: [{ card: '200', completed: true }, { card: 'Kleeblatt', completed: false }],
      }));
      const { result } = mount();

      expect(result.current.buildSummary('banked', true).tuttoCount).toBe(3);
      expect(result.current.buildSummary('null', false).tuttoCount).toBe(1);
    });

    it('counts no tutto for a completed Feuerwerk — that card completes ON a null', () => {
      // Every other completion implies a tutto, which is what makes completed
      // cards the floor. Feuerwerk is the exception: it is completed by
      // banking, and banking happens on the null that ends it. Digital counts
      // the clears it actually made (DiceGame's chain counter), so a floor
      // that invented one here would out-count the same turn played digitally.
      writeCache(validEntry({
        cards: [{ card: '200', completed: true }, { card: 'Feuerwerk', completed: false }],
      }));
      const { result } = mount();

      expect(result.current.buildSummary('banked', true).tuttoCount).toBe(1);
    });

    it('carries a forfeited total for a turn that did not bank, and never for one that did', () => {
      const { result } = mount();
      expect(result.current.buildSummary('null', false, 700)).toMatchObject({ forfeitedScore: 700 });
      expect(result.current.buildSummary('stopCard', false, 700)).toMatchObject({ forfeitedScore: 700 });
      expect(result.current.buildSummary('banked', true, 700).forfeitedScore).toBeUndefined();
      expect(result.current.buildSummary('null', false, 0).forfeitedScore).toBeUndefined();
    });

    it.each([['Kniffel', 'null'], ['Plus_Minus', 'null'], ['Stop', 'stopCard']] as const)(
      'forfeits only the journaled carry when an abandoned %s cannot add points',
      (card, ended) => {
        const carry = 500;
        const typed = 850;
        const { result, rerender } = mount({ scoreInput: String(carry) });
        act(() => result.current.recordDraw(card, DRAWN_FROM, carry));
        rerender({ ...defaultArgs, currentCard: card, scoreInput: String(typed) });

        const summary = result.current.buildSummary(ended, false, typed);
        expect(summary.forfeitedScore).toBe(carry);
        expect(summary.outcomes?.at(-1)).toEqual({ card, scoreBefore: carry, scoreAfter: carry, tuttos: 0 });
      },
    );

    it.each([['above', 850, 850], ['below', 350, 500]] as const)(
      'forfeits the larger amount when the typed score on a numbered bust is %s the carry',
      (_direction, typed, expectedLoss) => {
        const carry = 500;
        const { result, rerender } = mount({ scoreInput: String(carry) });
        act(() => result.current.recordDraw('300', DRAWN_FROM, carry));
        rerender({ ...defaultArgs, currentCard: '300', scoreInput: String(typed) });

        const summary = result.current.buildSummary('null', false, typed);
        expect(summary.forfeitedScore).toBe(expectedLoss);
        expect(summary.outcomes?.at(-1)).toEqual({ card: '300', scoreBefore: carry, scoreAfter: expectedLoss, tuttos: 0 });
      },
    );

    it('drops only the last Plus/Minus deduction when banking without completing that card', () => {
      const { result, rerender } = mount({ scoreInput: '500' });
      act(() => result.current.recordDraw('Plus_Minus', DRAWN_FROM, 500));
      rerender({ ...defaultArgs, currentCard: 'Plus_Minus', scoreInput: '500' });
      act(() => result.current.completeCurrentCard(true));
      rerender({ ...defaultArgs, currentCard: 'Plus_Minus', scoreInput: '1500' });
      act(() => result.current.recordDraw('Plus_Minus', 'Plus_Minus', 1500));
      act(() => result.current.completeCurrentCard(true));

      expect(result.current.buildSummary('banked', true).plusMinusScores).toEqual([500, 1500]);
      const summary = result.current.buildSummary('banked', false);
      expect(summary.plusMinusScores).toEqual([500]);
      expect(summary.cards).toEqual([
        { card: '200', completed: true },
        { card: 'Plus_Minus', completed: true },
        { card: 'Plus_Minus', completed: false },
      ]);
    });

    it('describes just the current card before any chain action', () => {
      const { result } = mount({ currentCard: '600' });
      expect(result.current.buildSummary('null', false)).toEqual({
        cards: [{ card: '600', completed: false }],
        outcomes: [{ card: '600', scoreBefore: 0, scoreAfter: 0, tuttos: 0 }],
        tuttoCount: 0,
        plusMinusScores: [],
        ended: 'null',
      });
    });

    // Bug: completeCurrentCard (a special card's Yes) flags the chain
    // awaitingChoice=true before the player decides to bank or draw. If the
    // score box is then cleared and Next Turn pressed — the bank-or-draw
    // choice's own "bank" action, with nothing typed — Game.tsx used to pass
    // that stale awaitingChoice straight through as lastCompleted, so a
    // caller could ask this for `ended: 'null', lastCompleted: true` even
    // though completing a card is what BANKS its award. This is the single
    // choke point that must refuse the contradiction regardless of what any
    // caller passes.
    it('never marks the last card completed when the turn ends null, whatever the caller asks for', () => {
      writeCache(validEntry({
        cards: [{ card: 'Kniffel', completed: true }], // completeCurrentCard already flagged it
      }));
      const { result } = mount();

      const summary = result.current.buildSummary('null', true, 0);
      expect(summary.cards).toEqual([{ card: 'Kniffel', completed: false }]);
      expect(summary.tuttoCount).toBe(0);
    });
  });

  describe('the cached entry follows the turn', () => {
    it('keeps up with what the player types, even with no chain action yet', () => {
      const { rerender } = mount();
      rerender({ ...defaultArgs, scoreInput: '450' });
      expect(readCache()).toMatchObject({ turnKey: keyFor('200'), scoreInput: '450' });
    });

    it('holds nothing when there is neither a chain nor a typed total', () => {
      // A total typed and then cleared (or committed) must not leave a
      // synthetic single-card entry behind.
      const { rerender } = mount({ scoreInput: '450' });
      expect(readCache()).not.toBeNull();

      rerender({ ...defaultArgs, scoreInput: '' });

      expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
    });

    it('is dropped when the turn moves on, so it cannot leak into the next one', () => {
      const { result, rerender } = mount();
      act(() => result.current.completeCurrentCard(false));
      expect(readCache()).not.toBeNull();

      rerender({ ...defaultArgs, currentPlayerIndex: SEAT + 1, currentCard: '300' });

      expect(result.current.hasChain()).toBe(false);
      expect(result.current.awaitingChoice).toBe(false);
      expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
    });

    it('survives a card change WITHIN the same turn — that is a chain draw, not a new turn', () => {
      const { result, rerender } = mount();
      act(() => result.current.completeCurrentCard(false));
      act(() => result.current.recordDraw('Kniffel', DRAWN_FROM, 0));

      rerender({ ...defaultArgs, currentCard: 'Kniffel' });

      expect(result.current.hasChain()).toBe(true);
      expect(readCache().cards).toHaveLength(2);
    });

    it('clearChain wipes the chain, the choice and the entry', () => {
      const { result } = mount();
      act(() => result.current.completeCurrentCard(true));

      act(() => result.current.clearChain());

      expect(result.current.hasChain()).toBe(false);
      expect(result.current.awaitingChoice).toBe(false);
      expect(localStorage.getItem(PHYSICAL_TURN_STATE_KEY)).toBeNull();
    });
  });

  describe('with storage refusing to cooperate', () => {
    afterEach(() => restoreStorage());

    it('still records the chain — losing persistence must not cost the turn', () => {
      blockStorage('localStorage');
      const { result } = mount();

      act(() => result.current.completeCurrentCard(true));

      expect(result.current.hasChain()).toBe(true);
      expect(result.current.awaitingChoice).toBe(true);
      expect(result.current.buildSummary('banked', true).plusMinusScores).toEqual([0]);
    });
  });
});
