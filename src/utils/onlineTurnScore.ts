import type { CardType } from '../types';
import { MAX_SCORE_MAGNITUDE } from './configValidation';
import { KNIFFEL_SCORE, PLUS_MINUS_SCORE } from './coreGameEngine';
import { applyTuttoBonus, checkValidityAndScore } from './diceLogic';
import { TOTAL_DICE } from './turnShapes';

export const KLEEBLATT_TUTTOS = 2;

// All ones maximize a single six-dice cycle, including when scoring dice are
// kept across separate rolls. Use the same scoring function as digital play.
const MAX_SINGLE_CYCLE = checkValidityAndScore(
  Array.from({ length: TOTAL_DICE }, () => 1), null, [],
).score;

export const boundedOnlineScore = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SCORE_MAGNITUDE;

const cardCeiling = (card: CardType, carry: number): number => {
  if (card === 'Stop') return carry;
  if (card === 'Kniffel') return carry + KNIFFEL_SCORE;
  if (card === 'Plus_Minus') return carry + PLUS_MINUS_SCORE;
  if (card === 'Kleeblatt') return carry + KLEEBLATT_TUTTOS * MAX_SINGLE_CYCLE;
  // Feuerwerk may keep refilling all six dice. Its physical format cannot
  // report how many cycles happened; do not invent a lower flat cap.
  if (card === 'Feuerwerk') return MAX_SCORE_MAGNITUDE;
  // A classic physical bank can include the bonus without a completion flag
  // (the physical Draw transition is what supplies the flag for these cards).
  // Classic x2 doubles the whole carried total as well as the new dice.
  return applyTuttoBonus(carry + MAX_SINGLE_CYCLE, card);
};

// The input controls use the same ceiling before they spend a card or bank a
// typed total. The server still checks the whole range from its own ledger.
export const onlineDiceTotalCeiling = (card: CardType, carry: number): number =>
  Math.min(MAX_SCORE_MAGNITUDE, cardCeiling(card, carry));

/** A necessary range for a declared total, not evidence that dice were rolled. */
export const isOnlineDiceTotalInRange = (card: CardType, carry: number, total: unknown): total is number =>
  boundedOnlineScore(total) && total >= carry && total <= onlineDiceTotalCeiling(card, carry);
