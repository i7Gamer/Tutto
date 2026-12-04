import { localStore } from '../utils/storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildTurnKey, buildTurnSlotKey, PHYSICAL_TURN_STATE_KEY, type TurnPlayerKey } from '../utils/diceTurnState';
import { MAX_CHAIN_CARDS } from '../types';
import { isChainScoreList, isTurnCardList } from '../utils/turnShapes';
import { parseScoreInput } from '../utils/diceTurnControls';
import { MAX_SCORE_MAGNITUDE } from '../utils/configValidation';
import type { CardType, DiceSnapshot, Ruleset, TurnCardPlayed, TurnEnd, TurnSummary, TurnCardOutcome } from '../types';
import { copyTurnCardOutcomes, isTurnCardOutcomeList } from '../utils/turnOutcomes';
import { KNIFFEL_SCORE, PLUS_MINUS_SCORE } from '../utils/coreGameEngine';
import { applyTuttoBonus } from '../utils/diceLogic';

/*
 * The PHYSICAL_TURN_STATE_KEY cache — the counterpart of DICE_TURN_STATE_KEY
 * for digital turns. With real dice the app owns only the card draws and the
 * running total the player typed, so that is exactly what must survive a
 * reload or reconnect: the chain's cards, the Plus/Minus successes, whether
 * the bank-or-draw choice was open, and the score input. Stamped with the
 * same turn key the digital cache uses (latest drawn card included), so a
 * stale chain can never resume into a different turn; game-lifecycle
 * boundaries clear it via clearTurnCaches (see diceTurnState.ts).
 */

interface PhysicalChainState {
  cards: TurnCardPlayed[];
  outcomes?: TurnCardOutcome[];
  // See TurnSummary.plusMinusScores: the running total the player held as each
  // Plus/Minus was answered Yes. With real dice that total is what they have
  // typed so far, which Game keeps current across the whole chain.
  plusMinusScores: number[];
}

interface PhysicalChainCache extends PhysicalChainState {
  turnKey: string;
  awaitingChoice: boolean;
  scoreInput: string;
}

// The running total is digits the player typed — anything longer than a real
// Tutto score (or not digits at all) is a corrupted entry, not a score.
// Derived from MAX_SCORE_MAGNITUDE (rather than a separate 7) so this cache's
// own plausibility check can never fall out of step with the shared ceiling
// parseScoreInput clamps to — a magnitude bump there would otherwise leave a
// stale, too-short length cap here silently truncating valid entries.
const MAX_SCORE_INPUT_LENGTH = String(MAX_SCORE_MAGNITUDE).length;
const SCORE_INPUT_SHAPE = /^\d*$/;

// The chain fields are load-bearing (undo, per-card counters) and validated
// all-or-nothing; the score input is merely retypable, so it is sanitized
// field-wise in readPhysicalChainCache instead of taking the chain down.
type PhysicalChainCacheShape = Omit<PhysicalChainCache, 'scoreInput'> & { scoreInput?: unknown };

const isPlausibleScoreInput = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= MAX_SCORE_INPUT_LENGTH && SCORE_INPUT_SHAPE.test(v);

/**
 * How many tuttos a card is known to have taken to complete, for the floor
 * below. A Kleeblatt needs two; Feuerwerk needs none — that card is completed
 * by BANKING, which happens on the null that ends it. Every other card
 * completes on exactly one tutto and takes the default.
 */
const TUTTOS_PER_COMPLETION: Partial<Record<CardType, number>> = {
  Kleeblatt: 2,
  Feuerwerk: 0,
};
const DEFAULT_TUTTOS_PER_COMPLETION = 1;
const fixedAwardFor = (card: CardType | null) =>
  card === 'Plus_Minus' ? PLUS_MINUS_SCORE : card === 'Kniffel' ? KNIFFEL_SCORE : null;

const isPlausibleCache = (v: unknown): v is PhysicalChainCacheShape => {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  if (typeof c.turnKey !== 'string') return false;
  // The shared shape check allows an empty list; an entry with no cards is not
  // a turn worth resuming, so that one is this cache's own rule.
  if (!isTurnCardList(c.cards) || c.cards.length === 0) return false;
  if (!isChainScoreList(c.plusMinusScores)) return false;
  if (typeof c.awaitingChoice !== 'boolean') return false;
  if (c.outcomes !== undefined && (!isTurnCardOutcomeList(c.outcomes) || c.outcomes.length !== c.cards.length)) return false;
  return true;
};

/**
 * Reads the cached physical turn if it belongs to this turn (the stable key
 * or an explicitly supplied legacy key); anything else (malformed chain, or stamped for another turn) is evicted so
 * it can never resurface — the same contract as readRestorableTurn in
 * diceTurnRestore.ts.
 * A garbled score input alone falls back to empty rather than evicting the
 * chain with it. Exported so Game.tsx can seed its scoreInput state from the
 * same entry the hook restores the chain from.
 */
export const readPhysicalChainCache = (turnKey: string, legacyTurnKey?: string): PhysicalChainCache | null => {
  try {
    const parsed: unknown = JSON.parse(localStore.read(PHYSICAL_TURN_STATE_KEY) ?? 'null');
    if (!isPlausibleCache(parsed) || (parsed.turnKey !== turnKey && parsed.turnKey !== legacyTurnKey)) {
      localStore.remove(PHYSICAL_TURN_STATE_KEY);
      return null;
    }
    return {
      turnKey: parsed.turnKey,
      cards: parsed.cards,
      ...(parsed.outcomes ? { outcomes: copyTurnCardOutcomes(parsed.outcomes) } : {}),
      plusMinusScores: parsed.plusMinusScores,
      awaitingChoice: parsed.awaitingChoice,
      scoreInput: isPlausibleScoreInput(parsed.scoreInput) ? parsed.scoreInput : '',
    };
  } catch {
    localStore.remove(PHYSICAL_TURN_STATE_KEY);
    return null;
  }
};

interface UsePhysicalChainArgs {
  // Classic rules with physical dice — everything is inert otherwise: nothing
  // restores, nothing is written.
  enabled: boolean;
  roomId: string | null;
  round: number;
  turnPlayer: TurnPlayerKey;
  legacyTurnKey?: string;
  currentCard: CardType | null;
  ruleset: Ruleset;
  // Persisted alongside the chain so the typed running total survives too.
  scoreInput: string;
  /**
   * Relays the chain to the room, the way DiceGame's onStateChange relays the
   * dice (Game wires that one for digital only, which is why a physical turn
   * used to stream nothing at all).
   *
   * It matters because the server decides whether a timed-out turn was CLASSIC
   * by whether the live snapshot carries a chain. With none, an AFK classic
   * physical turn was committed through the modernized path: charged a bust it
   * never rolled, every earlier card's counter discarded, all three classic
   * records lost, and previousTurnSummary left null so undo handed back the
   * wrong card and never returned the rest to the deck.
   */
  onSnapshot?: (snapshot: DiceSnapshot | null) => void;
}

/**
 * The classic physical-dice chain: with real dice the app owns only the card
 * draws, so Game.tsx records the chain here — which cards were played, how
 * many Plus/Minus succeeded, and whether a special card's Yes is waiting for
 * the bank-or-draw decision. The chain lives in a ref (nothing renders its
 * contents) and every change is written through to localStorage under the
 * current turn key, so a reload or reconnect resumes the turn exactly where
 * it stood instead of forgetting everything but the current card.
 */
export const usePhysicalChain = ({ enabled, roomId, round, turnPlayer, currentCard, ruleset, legacyTurnKey, scoreInput, onSnapshot }: UsePhysicalChainArgs) => {
  const currentTurnKey = buildTurnKey(roomId, round, turnPlayer, currentCard, ruleset);

  // Read once, during the first render — the same mount-time restore pattern
  // as DiceGame's digital cache.
  const [restored] = useState(() => (enabled ? readPhysicalChainCache(currentTurnKey, legacyTurnKey) : null));
  const chainRef = useRef<PhysicalChainState | null>(
    restored ? { cards: restored.cards, outcomes: restored.outcomes, plusMinusScores: restored.plusMinusScores } : null,
  );
  const [awaitingChoice, setAwaitingChoice] = useState(restored?.awaitingChoice ?? false);

  // Reset when the turn slot changes — a leftover chain from the previous
  // turn must never leak into the next one. The choice flag resets at render
  // time (stale-render correction pattern); the ref and the cache clear in an
  // effect, gated so the mount run cannot wipe what was just restored.
  const turnSlot = buildTurnSlotKey(round, turnPlayer);
  const [prevTurnSlot, setPrevTurnSlot] = useState(turnSlot);
  if (turnSlot !== prevTurnSlot) {
    setPrevTurnSlot(turnSlot);
    if (awaitingChoice) setAwaitingChoice(false);
  }
  const slotRef = useRef(turnSlot);
  useEffect(() => {
    if (slotRef.current === turnSlot) return;
    slotRef.current = turnSlot;
    chainRef.current = null;
    localStore.remove(PHYSICAL_TURN_STATE_KEY);
  }, [turnSlot]);

  // Read through refs so the mutators stay referentially stable across
  // keystrokes and card changes (the Stop-card auto-continue effect depends
  // on them); callbacks and effects always see the current values.
  const scoreInputRef = useRef(scoreInput);
  useEffect(() => { scoreInputRef.current = scoreInput; });

  const enabledRef = useRef(enabled);
  useEffect(() => { enabledRef.current = enabled; });

  const onSnapshotRef = useRef(onSnapshot);
  useEffect(() => { onSnapshotRef.current = onSnapshot; });

  const currentCardRef = useRef(currentCard);
  useEffect(() => { currentCardRef.current = currentCard; });

  // The chain so far, or — before any chain action this turn — just the
  // current card, still unresolved.
  //
  // `seedCard` overrides which card that is, for the one caller that can no
  // longer trust the ref: recordDraw. The ref tracks the card in play, and the
  // draw that calls recordDraw MOVES it — online the card is now dealt by the
  // server, so the draw is a round trip, and by the time it answers React has
  // long since re-rendered on the new card and refreshed the ref. Seeding a
  // brand-new chain off the ref then recorded the drawn card as the card it
  // was drawn FROM, so the first card of every chain was lost.
  const chainOrCurrentCard = useCallback((seedCard?: CardType | null): PhysicalChainState => {
    const seed = seedCard === undefined ? currentCardRef.current : seedCard;
    return chainRef.current ?? {
      cards: seed ? [{ card: seed, completed: false }] : [],
      outcomes: seed ? [{ card: seed, scoreBefore: 0, scoreAfter: 0, tuttos: 0 }] : [],
      plusMinusScores: [],
    };
  }, []);

  const writeCache = useCallback((turnKey: string, awaiting: boolean) => {
    if (!enabledRef.current) return;
    // Before any chain action the entry still records the unresolved current
    // card, so a total typed on the FIRST card survives a reload too.
    const chain = chainOrCurrentCard();
    if (chain.cards.length === 0) return;
    // Special-card completion records its fixed award before Game's input
    // rerenders. Keep the live bank and journal atomic during that window.
    const currentOutcome = chain.outcomes?.at(-1);
    const fixedAwardCompleted = awaiting && currentOutcome &&
      (currentOutcome.card === 'Plus_Minus' || currentOutcome.card === 'Kniffel');
    const snapshotScore = fixedAwardCompleted ? currentOutcome.scoreAfter : parseScoreInput(scoreInputRef.current);
    const cache: PhysicalChainCache = {
      turnKey,
      cards: chain.cards,
      ...(chain.outcomes ? { outcomes: copyTurnCardOutcomes(chain.outcomes) } : {}),
      plusMinusScores: chain.plusMinusScores,
      awaitingChoice: awaiting,
      scoreInput: scoreInputRef.current,
    };
    localStore.write(PHYSICAL_TURN_STATE_KEY, JSON.stringify(cache));

    // Emitted from here rather than from each mutator: writeCache is the one
    // funnel every chain change already goes through — the two mutators call
    // it directly (a draw of the same card type moves neither state nor key,
    // so no effect would run) and the write-through effect covers the rest.
    // A second emit site is a site that can be forgotten.
    //
    // Dice-less by construction: with real dice the app owns only the draws
    // and the typed total. The spectator panel gates both dice rows on
    // length, so it renders the running total and the chain position instead
    // of an empty board.
    onSnapshotRef.current?.({
      turnScore: snapshotScore,
      keptDice: [],
      currentRoll: [],
      kniffelProgress: [],
      tuttosThisTurn: 0,
      cardsThisTurn: chain.cards.map(c => c.card),
      ...(chain.outcomes ? { cardOutcomes: chain.outcomes.map((outcome, index) => ({
        ...outcome,
        ...(index === chain.outcomes!.length - 1 ? { scoreAfter: snapshotScore } : {}),
      })) } : {}),
      plusMinusScores: [...chain.plusMinusScores],
      chainTuttoCount: chain.cards.reduce(
        (n, c) => n + (c.completed ? (TUTTOS_PER_COMPLETION[c.card] ?? DEFAULT_TUTTOS_PER_COMPLETION) : 0), 0),
      // The bank-or-draw choice, which no dice count can express — see
      // DiceSnapshot.lastCardCompleted.
      lastCardCompleted: awaiting,
    });
  }, [chainOrCurrentCard]);

  // Keeps the cached entry in step with what the player types between the
  // explicit writes below (the mutators write immediately because a draw of
  // the same card type changes neither state nor key, so no effect would run).
  useEffect(() => {
    if (!enabled) return;
    // No chain action and nothing typed = nothing worth keeping. Removing
    // (not just skipping) means a commit-then-cleared input leaves no
    // synthetic single-card entry behind.
    if (!chainRef.current && scoreInput === '') {
      localStore.remove(PHYSICAL_TURN_STATE_KEY);
      // Symmetry with the cache: nothing worth resuming is nothing worth
      // broadcasting either. This is the state a committed turn lands in
      // (clearChain, then Game resets the input), so it is also the belt to
      // clearChain's braces.
      onSnapshotRef.current?.(null);
      return;
    }
    writeCache(currentTurnKey, awaitingChoice);
  }, [enabled, currentTurnKey, awaitingChoice, scoreInput, writeCache]);

  // A special card's Yes: the card is completed (Plus/Minus also counts its
  // success) and the bank-or-draw choice opens. Does NOT commit the turn.
  const completeCurrentCard = useCallback((isPlusMinus: boolean) => {
    const source = chainOrCurrentCard();
    // The previous Draw already recorded the carry into this fixed card.
    // An input edit from the exiting controls cannot change that boundary.
    // Without an outcome journal (older saves), keep the entered carry.
    const outcome = chainRef.current?.outcomes?.at(-1);
    const scoreBeforeCard = outcome && outcome.card === currentCard
      ? outcome.scoreBefore : parseScoreInput(scoreInputRef.current);
    const scoreAfterCard = scoreBeforeCard + (isPlusMinus ? PLUS_MINUS_SCORE : KNIFFEL_SCORE);
    chainRef.current = {
      cards: source.cards.map((c, i) => (i === source.cards.length - 1 ? { ...c, completed: true } : c)),
      outcomes: source.outcomes?.map((outcome, i) => i === source.cards.length - 1
        ? { ...outcome, scoreAfter: scoreAfterCard, tuttos: DEFAULT_TUTTOS_PER_COMPLETION }
        : { ...outcome }),
      plusMinusScores: isPlusMinus ? [...source.plusMinusScores, scoreBeforeCard] : source.plusMinusScores,
    };
    setAwaitingChoice(true);
    writeCache(currentTurnKey, true);
    return scoreAfterCard;
  }, [chainOrCurrentCard, currentCard, currentTurnKey, writeCache]);

  // Continuing means the current card's goal was reached; the drawn card
  // joins the chain unresolved. Stamped with the POST-draw key — the store
  // already holds the new card, this render's prop just hasn't caught up.
  //
  // `drawnFrom` is the card the chain is being continued from, read by the
  // caller BEFORE it asked for the draw. Required rather than optional: the
  // draw is asynchronous now (the server deals the card), so the ref this used
  // to seed off has already moved on to `drawn` by the time this runs — see
  // chainOrCurrentCard.
  // bank is the total validated before the request, not a later read of the
  // score box after the reply (which may follow a re-render on the new card).
  const recordDraw = useCallback((drawn: CardType, drawnFrom: CardType, bank: number) => {
    const source = chainOrCurrentCard(drawnFrom);
    chainRef.current = {
      cards: [...source.cards.map((c, i) => (i === source.cards.length - 1 ? { ...c, completed: true } : c)), { card: drawn, completed: false }],
      outcomes: source.outcomes ? [
        ...source.outcomes.map((outcome, i) => i === source.cards.length - 1
          ? { ...outcome, scoreAfter: bank, tuttos: TUTTOS_PER_COMPLETION[outcome.card] ?? DEFAULT_TUTTOS_PER_COMPLETION }
          : { ...outcome }),
        { card: drawn, scoreBefore: bank, scoreAfter: bank, tuttos: 0 },
      ] : undefined,
      plusMinusScores: source.plusMinusScores,
    };
    setAwaitingChoice(false);
    writeCache(buildTurnKey(roomId, round, turnPlayer, drawn, ruleset), false);
  }, [chainOrCurrentCard, roomId, round, turnPlayer, ruleset, writeCache]);

  // Whether any chain action happened this turn — read fresh at call time, so
  // commit callbacks (e.g. the Stop auto-continue) never see a stale value.
  const hasChain = useCallback(() => chainRef.current !== null, []);

  // Whether the chain may take one more card. Checked by Game BEFORE
  // drawCardMidTurn mutates the deck: every validator that carries a chain
  // (this hook's cache, the pushed snapshot, the turn summary) refuses
  // anything past MAX_CHAIN_CARDS wholesale — a draw beyond it would either
  // desync chain and deck (if recordDraw refused after the deck moved) or
  // get the whole turn thrown away on the next restore.
  const canDrawAnotherCard = useCallback((): boolean =>
    chainOrCurrentCard().cards.length < MAX_CHAIN_CARDS, [chainOrCurrentCard]);

  // As in canonicalTurnSummary, a completed number card needs at least its
  // bonus plus the carried total; x2 needs at least double the carry. The fixed
  // Yes/No cards add exactly their award. An older multi-card cache without
  // outcomes has no reliable carry, so only its known lower bound is checked.
  const getDrawScoreRequirement = useCallback((card: CardType) => {
    const source = chainOrCurrentCard(card);
    const outcome = source.outcomes?.at(-1);
    const carry = outcome?.scoreBefore ?? 0;
    const fixedAward = fixedAwardFor(card);
    if (fixedAward !== null) {
      return {
        minimum: carry + fixedAward,
        exact: outcome !== undefined || source.cards.length === 1,
      };
    }
    // Completing an x2 means scoring before doubling, even with no carry.
    // Twice a positive integer is at least two; this does not validate dice.
    const minimumBeforeBonus = card === 'x2' ? Math.max(1, carry) : carry;
    return { minimum: applyTuttoBonus(minimumBeforeBonus, card), exact: false };
  }, [chainOrCurrentCard]);

  // A pre-journal multi-card save has no authoritative carry to compare.
  // A fresh or single-card turn necessarily started at zero.
  const getRecordedScoreCarry = useCallback((card: CardType): number | null => {
    const source = chainOrCurrentCard(card);
    const tail = source.outcomes?.at(-1);
    if (tail?.card === card) return tail.scoreBefore;
    return source.cards.length === 1 && source.cards[0].card === card ? 0 : null;
  }, [chainOrCurrentCard]);

  const getBankRequirement = useCallback((card: CardType | null) => {
    const chain = chainRef.current;
    const outcome = chain?.outcomes?.at(-1);
    const carry = outcome && outcome.card === card ? outcome.scoreBefore : null;
    const award = fixedAwardFor(card);
    if (award === null) return { kind: 'minimum' as const, total: carry };
    // A repeat of the same card still needs its own Yes. Older saves can
    // prove the answer without recording an exact carry to validate.
    const tail = chain?.cards.at(-1);
    if (!tail?.completed || tail.card !== card) return { kind: 'unanswered' as const };
    return { kind: 'exact' as const, total: carry === null ? null : carry + award };
  }, []);

  // What this classic physical turn did, card by card — the digital
  // counterpart is built inside DiceGame. With real dice the tutto count is
  // unknowable; completed cards are its floor (each continuation implies one,
  // a completed Kleeblatt implies two, a completed Feuerwerk implies none —
  // see TUTTOS_PER_COMPLETION). Digital counts the tuttos it actually saw, so
  // this is a floor under that number and never above it.
  const buildSummary = useCallback((ended: TurnEnd, lastCompleted: boolean, forfeitedScore = 0): TurnSummary => {
    const source = chainOrCurrentCard();
    // Completing a card is what BANKS its award — a chain that ends 'null'
    // banked nothing, so its last card can never also be "completed", no
    // matter what the caller passes. Without this, clearing the score box
    // after a special card's Yes (its bank-or-draw choice still open) and
    // pressing Next Turn passed the stale awaitingChoice=true straight
    // through as lastCompleted, recording a Kniffel that was simultaneously
    // busted AND completed AND worth a tutto for a turn that banked 0.
    const lastCardCompleted = ended === 'null' ? false : lastCompleted;
    const cards = source.cards.map((c, i) =>
      i === source.cards.length - 1 ? { ...c, completed: lastCardCompleted } : { ...c });
    const tail = source.cards.at(-1);
    const carry = source.outcomes?.at(-1)?.scoreBefore;
    // An abandoned fixed card (or Stop) cannot add points. Other busts
    // may lose newly rolled points, but never less than the previous carry.
    const loss = carry !== undefined && tail && (fixedAwardFor(tail.card) !== null || tail.card === 'Stop')
      ? carry : Math.max(carry ?? 0, forfeitedScore);
    const droppedPlusMinus = !lastCardCompleted && tail?.card === 'Plus_Minus' && tail.completed;
    return {
      cards,
      ...(source.outcomes ? { outcomes: source.outcomes.map((outcome, i) => i === cards.length - 1
        ? { ...outcome,
          scoreAfter: ended === 'banked' ? parseScoreInput(scoreInputRef.current) : loss,
          tuttos: lastCardCompleted ? (TUTTOS_PER_COMPLETION[outcome.card] ?? DEFAULT_TUTTOS_PER_COMPLETION) : 0,
        } : { ...outcome }) } : {}),
      tuttoCount: cards.reduce((n, c) => n + (c.completed ? (TUTTOS_PER_COMPLETION[c.card] ?? DEFAULT_TUTTOS_PER_COMPLETION) : 0), 0),
      plusMinusScores: droppedPlusMinus ? source.plusMinusScores.slice(0, -1) : [...source.plusMinusScores],
      ended,
      ...(ended !== 'banked' && loss > 0 ? { forfeitedScore: loss } : {}),
    };
  }, [chainOrCurrentCard]);

  // The turn committed (banked, forfeited, or Stop-resolved) — nothing about
  // it may survive into the next one.
  const clearChain = useCallback(() => {
    chainRef.current = null;
    setAwaitingChoice(false);
    localStore.remove(PHYSICAL_TURN_STATE_KEY);
    // The turn is committed, so nothing about it is live any more — the same
    // null every other commit path hands the store (see gameSlice.nextTurn).
    if (enabledRef.current) onSnapshotRef.current?.(null);
  }, []);

  return useMemo(() => ({
    awaitingChoice, hasChain, canDrawAnotherCard, getDrawScoreRequirement, getBankRequirement, getRecordedScoreCarry,
    completeCurrentCard, recordDraw, buildSummary, clearChain,
  }), [awaitingChoice, hasChain, canDrawAnotherCard, getDrawScoreRequirement, getBankRequirement, getRecordedScoreCarry,
    completeCurrentCard, recordDraw, buildSummary, clearChain]);
};
