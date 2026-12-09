/** @vitest-environment node */
import { describe, expect, it } from 'vitest';
import { DEFAULT_WINNING_SCORE, MAX_SCORE_MAGNITUDE } from '../src/utils/configValidation';
import { applyTuttoBonus, checkValidityAndScore } from '../src/utils/diceLogic';
import { buildDeviceStatsPayload } from '../src/utils/statsPayloads';
import { DIE_FACES, TOTAL_DICE } from '../src/utils/turnShapes';
import type { CardType, TurnSummary } from '../src/types';
import { applyOnlineGameAction } from './gameActionAuthority';
import { isOnlineDiceTotalInRange } from '../src/utils/onlineTurnScore';
import { createRoom } from './rooms';
import { makeServerPlayer } from './socketTestHarness';

const host = 'host';
const actor = 'actor';
const completeOnes = checkValidityAndScore(Array.from({ length: TOTAL_DICE }, () => 1), null, []).score;

const legalRoom = (card: CardType, ruleset: 'modernized' | 'classic', priorScore = 0) => {
  const room = createRoom(host);
  Object.assign(room.state, {
    currentCard: card, status: 'playing', currentPlayerIndex: 1, ruleset,
    players: [makeServerPlayer('Host', { socketId: host }), makeServerPlayer('Actor', { socketId: actor, score: priorScore })],
  });
  room.dealtThisTurn = [card];
  return room;
};

describe('online score domain', () => {
  it('bounds one dice cycle even when the dice are kept in separate scoring selections', () => {
    // Enumerate each unordered legal selection, then maximize all partitions
    // of total kept dice. This also catches drift if the shared rules change.
    const bestSelection = Array<number>(TOTAL_DICE + 1).fill(0);
    const enumerate = (kept: number[], firstFace: number) => {
      if (kept.length) {
        const result = checkValidityAndScore(kept, null, []);
        if (result.valid) bestSelection[kept.length] = Math.max(bestSelection[kept.length], result.score);
      }
      if (kept.length === TOTAL_DICE) return;
      for (let face = firstFace; face <= DIE_FACES; face++) enumerate([...kept, face], face);
    };
    enumerate([], 1);
    const bestCycle = Array<number>(TOTAL_DICE + 1).fill(0);
    for (let count = 1; count <= TOTAL_DICE; count++) {
      for (let selection = 1; selection <= count; selection++) {
        bestCycle[count] = Math.max(bestCycle[count], bestCycle[count - selection] + bestSelection[selection]);
      }
    }

    expect(Math.max(...bestCycle)).toBe(completeOnes);
  });

  const carry = 1_100;
  const cardBounds: [CardType, number, number][] = [
    ['600', 0, applyTuttoBonus(completeOnes, '600')],
    ['x2', 0, applyTuttoBonus(completeOnes, 'x2')],
    ['x2', carry, applyTuttoBonus(carry + completeOnes, 'x2')],
    ['Kleeblatt', carry, carry + completeOnes * 2],
    ['Feuerwerk', carry, MAX_SCORE_MAGNITUDE],
  ];
  it.each(cardBounds)('admits the legal %s upper bound for carry %d, not the next integer', (card, running, max) => {
    expect(isOnlineDiceTotalInRange(card, running, max)).toBe(true);
    expect(isOnlineDiceTotalInRange(card, running, max + 1)).toBe(false);
  });

  it('retains a legal modernized x2 total in the finished device record', () => {
    const bank = applyTuttoBonus(completeOnes, 'x2');
    const room = legalRoom('x2', 'modernized', DEFAULT_WINNING_SCORE - bank);
    expect(applyOnlineGameAction(room, { type: 'commit', score: bank, success: true }, actor)).toBe(true);
    expect(room.state.finished).toBe(true);
    const stats = buildDeviceStatsPayload(room.state.players, 'Actor', 1, room.state.round);
    expect(stats).toMatchObject({ totalScore: DEFAULT_WINNING_SCORE, highestTurnScore: bank, highestX2TurnScore: bank });
  });

  it.each(['x2', '600'] as const)('preserves a physical bank of the computed %s total without a Draw flag', card => {
    const bank = applyTuttoBonus(completeOnes, card);
    const summary: TurnSummary = {
      cards: [{ card, completed: false }],
      outcomes: [{ card, scoreBefore: 0, scoreAfter: bank, tuttos: 0 }],
      tuttoCount: 0, plusMinusScores: [], ended: 'banked',
    };
    const room = legalRoom(card, 'classic');
    expect(applyOnlineGameAction(room, { type: 'commit', score: bank, success: true, summary }, actor)).toBe(true);
    expect(room.state.players[1].score).toBe(bank);
  });

  it.each([
    { mode: 'physical', reported: 0 },
    { mode: 'digital', reported: completeOnes * 2 },
  ])('preserves a $mode Classic Kleeblatt timing/score format', ({ reported }) => {
    const card = 'Kleeblatt';
    const summary: TurnSummary = {
      cards: [{ card, completed: true }],
      outcomes: [{ card, scoreBefore: 0, scoreAfter: reported, tuttos: 2 }],
      tuttoCount: 2, plusMinusScores: [], ended: 'banked',
    };
    const room = legalRoom(card, 'classic');
    expect(applyOnlineGameAction(room, { type: 'commit', score: reported, success: true, summary }, actor)).toBe(true);
    expect(room.state.players[1].score).toBe(DEFAULT_WINNING_SCORE);
    expect(room.state.players[1].timesKleeblattCompleted).toBe(1);
  });

  it.each(['Kniffel', 'Plus_Minus'] as const)('keeps the synthetic physical Yes for the fixed %s award', card => {
    const room = legalRoom(card, 'modernized');
    expect(applyOnlineGameAction(room, { type: 'commit', score: 0, success: true }, actor)).toBe(true);
    expect(room.state.players[1].score).toBe(card === 'Kniffel' ? 2000 : 1000);
  });
});
