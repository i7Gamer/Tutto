/** @vitest-environment node */
import { describe, it, expect } from 'vitest';
import { getLeaders, shuffleArray, buildDeck, calculateNextTurn, calculateUndo, canUndoState, computeRankedPlayers, hasPlayableDeck, PLUS_MINUS_SCORE, applyPlusMinusScores } from './coreGameEngine';
import { buildGlobalStatsPayload } from './statsPayloads';
// The consumer of the recorded amounts: what the activity log will actually
// print for an entry is what makes "no amounts here" right or wrong.
import { summarizeDeductions } from './deductionSummary';
import { makeDiceSnapshot, makePlayer as makeFullPlayer, makeGameState, nonNull } from '../testing/factories';
import type { CardType, CoreGameState, NextTurnResult, Player, TurnSummary } from '../types';

// Thin, name-first adapter over the shared factory — keeps every existing
// `makePlayer('Alice', { score: 500 })` call site unchanged while returning a
// real, fully-typed Player (every counter zeroed) instead of a hand-rolled
// partial literal.
const makePlayer = (name: string, overrides: Partial<Player> = {}): Player =>
  makeFullPlayer({ name, ...overrides });

// This file's own default state (currentCard/cards/initialCards), layered on
// top of the shared factory's full CoreGameState — built fresh per call (like
// makeGameState itself) so no two tests share a players/cards array.
//
// Every state this file builds has an active player (calculateNextTurn
// requires `CoreGameState & { currentPlayerIndex: number }`; calculateUndo
// only needs plain CoreGameState, and a non-null number satisfies that too),
// so the return type always intersects in `{ currentPlayerIndex: number }`
// rather than leaving it to whatever the overrides happen to mention — an
// override that touches unrelated fields must not fall back to the
// interface's nullable declared type for the one it left alone.
const makeState = <T extends Partial<CoreGameState> = Record<string, never>>(overrides?: T) =>
  ({
    ...makeGameState({ currentCard: '200', cards: ['200', '200'], initialCards: { '200': 5 } }),
    ...overrides,
  }) as CoreGameState & { currentPlayerIndex: number } & T;

describe('coreGameEngine', () => {
  describe('hasPlayableDeck', () => {
    it('returns false for undefined, empty, or all-zero decks', () => {
      expect(hasPlayableDeck(undefined)).toBe(false);
      expect(hasPlayableDeck({})).toBe(false);
      expect(hasPlayableDeck({ Stop: 0, Kleeblatt: 0 })).toBe(false);
    });

    it('rejects a Stop-only deck but accepts it with a single playable card', () => {
      expect(hasPlayableDeck({ Stop: 4 })).toBe(false);
      expect(hasPlayableDeck({ Stop: 4, x2: 1 })).toBe(true);
    });

    it('returns true as soon as a non-Stop card type has a positive count', () => {
      expect(hasPlayableDeck({ Stop: 0, '200': 1 })).toBe(true);
    });
  });

  describe('shuffleArray', () => {
    it('returns an array of the same length with same elements', () => {
      const arr = [1, 2, 3, 4, 5];
      const shuffled = shuffleArray(arr);
      expect(shuffled.length).toBe(arr.length);
      expect([...shuffled].sort()).toEqual([...arr].sort());
      expect(shuffled).not.toBe(arr); // should be a new array
    });
  });

  describe('computeRankedPlayers', () => {
    it('assigns sequential positions when all scores differ', () => {
      const result = computeRankedPlayers([
        makePlayer('C', { score: 3000 }), makePlayer('A', { score: 10000 }), makePlayer('B', { score: 5000 })
      ]);
      expect(result.map(p => p.position)).toEqual([1, 2, 3]);
      expect(result[0].name).toBe('A');
    });

    it('assigns same position to tied players and skips the next rank (1224 competition ranking)', () => {
      const result = computeRankedPlayers([
        makePlayer('A', { score: 10000 }), makePlayer('B', { score: 10000 }), makePlayer('C', { score: 5000 })
      ]);
      expect(result[0].position).toBe(1);
      expect(result[1].position).toBe(1);
      expect(result[2].position).toBe(3);
    });

    it('returns a new array of copied objects, not the originals', () => {
      const players = [makePlayer('A', { score: 100 })];
      const result = computeRankedPlayers(players);
      expect(result).not.toBe(players);
      expect(result[0]).not.toBe(players[0]);
    });
  });

  describe('getLeaders', () => {
    it('returns an empty array if no players', () => {
      expect(getLeaders([])).toEqual([]);
    });

    it('returns the player with the highest score', () => {
      const players = [makePlayer('A', { score: 100 }), makePlayer('B', { score: 200 })];
      expect(getLeaders(players)).toEqual([makePlayer('B', { score: 200 })]);
    });

    it('returns multiple players if there is a tie for the highest score', () => {
      const players = [
        makePlayer('A', { score: 200 }),
        makePlayer('B', { score: 200 }),
        makePlayer('C', { score: 100 })
      ];
      expect(getLeaders(players)).toEqual([
        makePlayer('A', { score: 200 }),
        makePlayer('B', { score: 200 })
      ]);
    });
  });

  describe('applyPlusMinusScores', () => {
    it('leaves scores unchanged when there is no valid acting seat', () => {
      expect(applyPlusMinusScores([], 0, 0, 'classic')).toEqual([]);
      for (const index of [-1, 2, 0.5]) {
        expect(applyPlusMinusScores([1000, 2000], index, 0, 'classic')).toEqual([1000, 2000]);
      }
    });

    it('does not deduct opponents when the classic acting seat has passed them', () => {
      expect(applyPlusMinusScores([1000, 1500], 0, 1000, 'classic')).toEqual([1000, 1500]);
    });

    it('returns a copy and floors classic opponent deductions at zero', () => {
      const scores = [400, 0];
      const result = applyPlusMinusScores(scores, 1, 0, 'classic');

      expect(result).toEqual([0, 0]);
      expect(result).not.toBe(scores);
      expect(scores).toEqual([400, 0]);
    });

    it('deducts every classic opponent co-leader', () => {
      expect(applyPlusMinusScores([2000, 2000, 1000, 0], 3, 0, 'classic'))
        .toEqual([1000, 1000, 1000, 0]);
    });

    it('uses the acting score before the card to find classic co-leaders while leaving own score unchanged', () => {
      expect(applyPlusMinusScores([1000, 2000, 0], 0, 1000, 'classic'))
        .toEqual([1000, 1000, 0]);
    });

    it('does not deduct when the acting player is already a modernized leader', () => {
      expect(applyPlusMinusScores([2000, 2000, 0], 0, 1000, 'modernized'))
        .toEqual([2000, 2000, 0]);
    });

    it('deducts all modernized opponent leaders without a floor', () => {
      expect(applyPlusMinusScores([400, 400, 0], 2, 5000, 'modernized'))
        .toEqual([-600, -600, 0]);
    });
  });

  describe('buildDeck', () => {
    it('builds a deck excluding cards with zero count', () => {
      const initialCards = { '200': 5, 'Stop': 0, 'Kleeblatt': 1 };
      const deck = buildDeck(initialCards);
      expect(deck.length).toBe(6);
      expect(deck.includes('Stop')).toBe(false);
      expect(deck.filter(c => c === 'Kleeblatt').length).toBe(1);
      expect(deck.filter(c => c === '200').length).toBe(5);
    });

    describe('smoothing algorithm — separation of duplicates', () => {
      it('never produces a cluster larger than 3, across many random shuffles', () => {
        // buildDeck draws randomly among still-eligible card types (a type
        // that just finished a run of 3 is ineligible, and a type whose
        // remaining copies would no longer fit is force-placed), so no run can
        // exceed 3 identical adjacent cards — this is a guaranteed invariant,
        // not a probability. Repeating the check many times verifies
        // correctness across different random draws rather than hoping we get
        // lucky.
        const initialCards = {
          '200': 5, '300': 5, '400': 5, '500': 5, '600': 5,
          'Kniffel': 10, 'Plus_Minus': 5, 'x2': 5,
          'Feuerwerk': 5, 'Kleeblatt': 5, 'Stop': 5
        };

        for (let run = 0; run < 20; run++) {
          const deck = buildDeck(initialCards);
          let maxCluster = 1;
          for (let i = 1; i < deck.length; i++) {
            let cluster = 1;
            while (i < deck.length && deck[i] === deck[i - 1]) {
              cluster++;
              i++;
            }
            maxCluster = Math.max(maxCluster, cluster);
          }
          expect(maxCluster).toBeLessThanOrEqual(3);
        }
      });

      it('produces a valid distribution (correct card counts)', () => {
        const initialCards = {
          '200': 5, '300': 3, 'Kniffel': 10, 'x2': 4, 'Stop': 2
        };
        const deck = buildDeck(initialCards);

        expect(deck.length).toBe(24);
        expect(deck.filter(c => c === '200').length).toBe(5);
        expect(deck.filter(c => c === '300').length).toBe(3);
        expect(deck.filter(c => c === 'Kniffel').length).toBe(10);
        expect(deck.filter(c => c === 'x2').length).toBe(4);
        expect(deck.filter(c => c === 'Stop').length).toBe(2);
      });

      it('handles the high-frequency card case (10x) with good spreading', () => {
        // 10 of 15 cards (~67%) is still comfortably enough non-Kniffel cards
        // (5) to keep every run within the MAX_CLUSTER=3 limit — the
        // forced-placement rule enforces that invariant unconditionally, so
        // this is deterministic (this exact case previously slipped through a
        // shuffle-then-patch heuristic about 1 in 5 times).
        const initialCards = { 'Kniffel': 10, '200': 5 };
        const deck = buildDeck(initialCards);

        let maxCluster = 1;
        for (let i = 1; i < deck.length; i++) {
          let cluster = 1;
          while (i < deck.length && deck[i] === deck[i - 1]) {
            cluster++;
            i++;
          }
          maxCluster = Math.max(maxCluster, cluster);
        }
        expect(maxCluster).toBeLessThanOrEqual(3);
      });

      it('still allows clusters of exactly 3 rather than over-smoothing below the limit', () => {
        // MAX_CLUSTER=3 is a ceiling, not a target — the constrained draw should
        // happily produce a run of 3 identical cards when the numbers call for
        // it, not needlessly break things up into smaller runs out of caution.
        // With Kniffel this dominant it reliably forms a run of exactly 3 on
        // essentially every call; looping guards against a one-off tie-break fluke.
        const initialCards = { 'Kniffel': 10, '200': 5 };
        let sawClusterOfThree = false;

        for (let run = 0; run < 10 && !sawClusterOfThree; run++) {
          const deck = buildDeck(initialCards);
          for (let i = 0; i < deck.length && !sawClusterOfThree; i++) {
            let cluster = 1;
            let j = i;
            while (j + 1 < deck.length && deck[j + 1] === deck[j]) { cluster++; j++; }
            if (cluster === 3) sawClusterOfThree = true;
          }
        }

        expect(sawClusterOfThree).toBe(true);
      });

      it('does not front-load the most plentiful card type', () => {
        // A most-plentiful-first greedy would open EVERY deck with the 10-count
        // type; the count-weighted draw makes the first card follow the card
        // distribution instead (P(all 50 openings identical) < 1e-19), so decks
        // must not all start with the same type — mid-game reshuffles used to
        // predictably lead with a burst of the most common card.
        const initialCards = { 'Stop': 10, '200': 5, '300': 5, 'x2': 5 };
        const firstCards = new Set<string>();
        for (let run = 0; run < 50; run++) {
          firstCards.add(buildDeck(initialCards)[0]);
        }
        expect(firstCards.size).toBeGreaterThan(1);
      });

      it('returns a new array each time (different shuffle)', () => {
        const initialCards = { '200': 5, '300': 5, '400': 5 };
        const deck1 = buildDeck(initialCards);
        const deck2 = buildDeck(initialCards);

        // Arrays should be different objects
        expect(deck1).not.toBe(deck2);
        // Content order should (almost certainly) be different
        expect(deck1).not.toEqual(deck2);
      });

      it('works with single card type (edge case)', () => {
        const initialCards = { '200': 1 };
        const deck = buildDeck(initialCards);
        expect(deck).toEqual(['200']);
      });

      it('works with two different card types', () => {
        const initialCards = { '200': 3, '300': 2 };
        const deck = buildDeck(initialCards);
        expect(deck.length).toBe(5);
        expect(deck.filter(c => c === '200').length).toBe(3);
        expect(deck.filter(c => c === '300').length).toBe(2);
      });

      it('terminates with correct counts instead of hanging when no arrangement can satisfy MAX_CLUSTER', () => {
        // One dominant card type with only a single card of another type: no
        // arrangement can keep every run <= 3, so every type eventually becomes
        // "blocked" and the fallback (place the most plentiful type anyway)
        // kicks in. Card counts must still come out correct even though
        // clustering can't be fully resolved.
        const initialCards = { '200': 90, '300': 1 };
        const deck = buildDeck(initialCards);

        expect(deck.length).toBe(91);
        expect(deck.filter(c => c === '200').length).toBe(90);
        expect(deck.filter(c => c === '300').length).toBe(1);
      });

      it('handles many different card types (real game scenario)', () => {
        const initialCards = {
          '200': 5, '300': 5, '400': 5, '500': 5, '600': 5,
          'Kniffel': 5, 'Plus_Minus': 5, 'x2': 5,
          'Feuerwerk': 5, 'Kleeblatt': 5, 'Stop': 5
        };
        const deck = buildDeck(initialCards);

        // Verify total count and no clusters larger than 3
        expect(deck.length).toBe(55);

        let maxCluster = 1;
        for (let i = 1; i < deck.length; i++) {
          let cluster = 1;
          while (i < deck.length && deck[i] === deck[i - 1]) {
            cluster++;
            i++;
          }
          maxCluster = Math.max(maxCluster, cluster);
        }
        expect(maxCluster).toBeLessThanOrEqual(3);
      });
    });
  });

  describe('buildGlobalStatsPayload', () => {
    it('correctly aggregates stats from multiple players', () => {
      const finalPlayers = [
        makePlayer('Alice', {
          timesPlusMinusCompleted: 1, timesPlusMinusFailed: 1,
          timesKniffelCompleted: 1, timesKniffelFailed: 0,
          timesSkipped: 2, timesFeuerwerkReceived: 1,
          timesKleeblattFailed: 1, timesKleeblattCompleted: 0,
          timesx2Received: 2, totalTurns: 5, score: 3000,
          feuerwerkPointsScored: 500, x2PointsScored: 800,
          feuerwerkBusts: 1, x2Busts: 1, busts: 2
        }),
        makePlayer('Bob', {
          timesPlusMinusCompleted: 0, timesPlusMinusFailed: 0,
          timesKniffelCompleted: 0, timesKniffelFailed: 0,
          timesSkipped: 0, timesFeuerwerkReceived: 0,
          timesKleeblattFailed: 0, timesKleeblattCompleted: 0,
          timesx2Received: 0, totalTurns: 3, score: 1000,
          feuerwerkPointsScored: 0, x2PointsScored: 0,
          feuerwerkBusts: 0, x2Busts: 0, busts: 1
        })
      ];

      const payload = buildGlobalStatsPayload(finalPlayers, 120, true, 7);

      expect(payload).toEqual({
        gamesPlayed: 1,
        totalPlaytime: 120,
        totalPlusMinus: 2,
        totalKniffel: 1,
        totalStop: 2,
        totalFeuerwerk: 1,
        totalKleeblatt: 1,
        totalKleeblattCompleted: 0,
        totalx2: 2,
        totalTurns: 8,
        totalScore: 4000,
        totalPlusMinusCompleted: 1,
        totalKniffelCompleted: 1,
        totalFeuerwerkPoints: 500,
        totalx2Points: 800,
        totalFeuerwerkBusts: 1,
        totalx2Busts: 1,
        totalBusts: 3,
        highestTurnScore: 0,
        fastestWinTurns: 5,
        fastestLossTurns: 3,
        isDefaultGame: true,
        totalPlayersSum: 2,
        mostPlayersInGame: 2,
        totalRoundsSum: 7,
        longestGameRounds: 7,
        highestFeuerwerkTurnScore: 0,
        highestX2TurnScore: 0,
        totalTuttos: 0,
        mostCardsInTurn: null,
        highestForfeitedTurnScore: null
      });
    });

    it('reports the player count, round count, and the game-wide highest Feuerwerk/x2 turn scores', () => {
      const finalPlayers = [
        makePlayer('Alice', { highestFeuerwerkTurnScore: 300, highestX2TurnScore: 100 }),
        makePlayer('Bob', { highestFeuerwerkTurnScore: 150, highestX2TurnScore: 600 }),
        makePlayer('Cara', { highestFeuerwerkTurnScore: 0, highestX2TurnScore: 0 })
      ];

      const payload = buildGlobalStatsPayload(finalPlayers, 60, true, 12);

      expect(payload.totalRoundsSum).toBe(12);
      expect(payload.longestGameRounds).toBe(12);
      expect(payload.totalPlayersSum).toBe(3);
      expect(payload.mostPlayersInGame).toBe(3);
      expect(payload.highestFeuerwerkTurnScore).toBe(300);
      expect(payload.highestX2TurnScore).toBe(600);
    });

    // The classic records travel a different route from the counters above:
    // tuttos accumulate, the other two are game-wide maxima that stay null
    // until somebody actually has one. Every case below puts the winning value
    // somewhere other than first, so an inverted comparison cannot pass by
    // accidentally keeping the value it started with.
    describe('classic records', () => {
      it('sums the tuttos and takes the maximum of the per-player records', () => {
        const finalPlayers = [
          makePlayer('Alice', { totalTuttos: 3, mostCardsInTurn: 4, highestForfeitedTurnScore: 300 }),
          makePlayer('Bob', { totalTuttos: 1, mostCardsInTurn: 7, highestForfeitedTurnScore: 1200 }),
          makePlayer('Cara', { totalTuttos: 0, mostCardsInTurn: 2, highestForfeitedTurnScore: 900 }),
        ];

        const payload = buildGlobalStatsPayload(finalPlayers, 90, true, 4);

        expect(payload.totalTuttos).toBe(4);
        expect(payload.mostCardsInTurn).toBe(7);
        expect(payload.highestForfeitedTurnScore).toBe(1200);
      });

      it('a player with no classic record does not erase one that another player has', () => {
        // The record-less player is listed FIRST: the maxima start at null, so
        // an absent value that is allowed through seeds them with undefined,
        // and every later comparison against undefined is false — the real
        // record behind it would never land.
        const finalPlayers = [
          makePlayer('Alice'),
          makePlayer('Bob', { totalTuttos: 5, mostCardsInTurn: 3, highestForfeitedTurnScore: 750 }),
        ];

        const payload = buildGlobalStatsPayload(finalPlayers, 90, true, 4);

        expect(payload.totalTuttos).toBe(5);      // absent counts as 0, not NaN
        expect(payload.mostCardsInTurn).toBe(3);
        expect(payload.highestForfeitedTurnScore).toBe(750);
      });

      it('reports null only when nobody has the record at all', () => {
        const payload = buildGlobalStatsPayload([makePlayer('Alice'), makePlayer('Bob')], 90, true, 4);

        expect(payload.totalTuttos).toBe(0);
        expect(payload.mostCardsInTurn).toBeNull();
        expect(payload.highestForfeitedTurnScore).toBeNull();
      });

      it('does not credit a "fastest loss" to a player who never took a turn', () => {
        // A game can end mid-round — a completed Kleeblatt wins instantly, and
        // Kleeblatt is in the default deck — leaving players later in the turn
        // order on totalTurns: 0. Reporting that as a 0-turn loss is a record
        // nobody played: sanitize.ts now DROPS a non-positive fastestLossTurns
        // value rather than clamping it up to 1, but the payload must still
        // keep it out (as null) rather than lean on that drop happening later.
        const payload = buildGlobalStatsPayload(
          [makePlayer('Alice', { score: 6000, totalTurns: 4 }), makePlayer('Bob', { score: 0, totalTurns: 0 })],
          90, true, 4,
        );

        expect(payload.fastestLossTurns).toBeNull();
      });

      it('still reports the fastest loss of a player who did take turns', () => {
        const payload = buildGlobalStatsPayload(
          [
            makePlayer('Alice', { score: 6000, totalTurns: 4 }),
            makePlayer('Bob', { score: 0, totalTurns: 0 }),
            makePlayer('Carol', { score: 500, totalTurns: 3 }),
          ],
          90, true, 4,
        );

        expect(payload.fastestLossTurns).toBe(3);
      });

      it('treats a recorded zero as a record, not as "never happened"', () => {
        // Forfeiting a turn worth nothing is a real record of 0 — reported as
        // 0, while null means the player never forfeited at all.
        const payload = buildGlobalStatsPayload(
          [makePlayer('Alice', { highestForfeitedTurnScore: 0, mostCardsInTurn: 1 })],
          90, true, 4,
        );

        expect(payload.highestForfeitedTurnScore).toBe(0);
        expect(payload.mostCardsInTurn).toBe(1);
      });
    });
  });

  // Direct unit tests for the shared turn engine. Previously this logic was
  // only covered indirectly through the (now removed) useGameLogic /
  // useOnlineGame hooks; these tests exercise calculateNextTurn / calculateUndo
  // — the functions the live zustand store actually calls.
  describe('calculateNextTurn', () => {
    it('adds the score to the current player and advances to the next player', () => {
      const result = calculateNextTurn(makeState(), 500, true);
      expect(result.players[0].score).toBe(500);
      expect(result.players[0].totalTurns).toBe(1);
      expect(result.isGameOver).toBe(false);
      expect(result.nextIndex).toBe(1);
      expect(result.drawnCard).toBe('200');
    });

    it('treats non-finite scoreInput (NaN/Infinity) as 0 instead of corrupting the score (regression for ENGINE-BUG-1)', () => {
      // `scoreInput || 0` only catches falsy inputs (0, NaN, ""), so a truthy
      // but non-finite value like Infinity used to flow straight into the
      // player's score unguarded.
      const nanResult = calculateNextTurn(makeState(), NaN, true);
      expect(nanResult.players[0].score).toBe(0);

      const infResult = calculateNextTurn(makeState(), Infinity, true);
      expect(infResult.players[0].score).toBe(0);
    });

    it('counts a 0-point result on a regular card as a bust', () => {
      const result = calculateNextTurn(makeState(), 0, false);
      expect(result.players[0].busts).toBe(1);
      expect(result.players[0].totalTurns).toBe(1);
    });

    it('a successful turn is not a bust', () => {
      const result = calculateNextTurn(makeState(), 500, true);
      expect(result.players[0].busts).toBe(0);
    });

    it('Stop card is skipped, not a bust', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Stop' }), 0, false);
      expect(result.players[0].timesSkipped).toBe(1);
      expect(result.players[0].busts).toBe(0);
    });

    it.each(['Plus_Minus', 'Kniffel', 'Kleeblatt'] as const)(
      'failing the Yes/No card %s does not count as a bust',
      (card) => {
        const result = calculateNextTurn(makeState({ currentCard: card }), 0, false);
        expect(result.players[0].totalTurns).toBe(1);
        expect(result.players[0].busts).toBe(0);
      }
    );

    it('Kleeblatt success wins the game, clears winningScore, and sets nextIndex null', () => {
      // Both players start at 0 and winningScore defaults to 6000 — the winner's
      // score is set to winningScore, not incremented by the rolled dice score.
      const result = calculateNextTurn(makeState({ currentCard: 'Kleeblatt' }), 0, true);
      expect(result.players[0].score).toBe(6000);
      expect(result.players[0].timesKleeblattCompleted).toBe(1);
      expect(result.isGameOver).toBe(true);
      expect(result.nextIndex).toBeNull();
    });

    it('Kleeblatt success gives the winner strictly more than every other player, even above winningScore', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 5500 }), makePlayer('Bob', { score: 6200 })],
        currentPlayerIndex: 0,
        currentCard: 'Kleeblatt',
      });
      const result = calculateNextTurn(state, 0, true);
      expect(result.players[0].score).toBe(6201); // Bob's 6200 + 1, not the 6000 floor
      expect(result.players[0].score).toBeGreaterThan(result.players[1].score);
    });

    it('Kleeblatt success never lowers the winner\'s own score', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 7000 }), makePlayer('Bob', { score: 100 })],
        currentPlayerIndex: 0,
        currentCard: 'Kleeblatt',
      });
      const result = calculateNextTurn(state, 0, true);
      expect(result.players[0].score).toBe(7000); // kept, not reset down to winningScore
    });

    it('Kleeblatt success sets isRoundEnd so the chart captures the final scores', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Kleeblatt' }), 0, true);
      expect(result.isRoundEnd).toBe(true);
    });

    it('Kleeblatt failure increments timesKleeblattFailed and continues', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Kleeblatt' }), 0, false);
      expect(result.players[0].timesKleeblattFailed).toBe(1);
      expect(result.isGameOver).toBe(false);
    });

    describe('Plus_Minus card', () => {
      it('Plus_Minus: leader with exactly 1000 pts goes to 0 when non-leader succeeds', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 1000 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 1,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(0);    // Alice: 1000 - 1000 = 0
        expect(result.players[0].times1000PointsDeducted).toBe(1);
        expect(result.players[1].score).toBe(1000); // Bob: 0 + 1000
        expect(result.players[1].timesPlusMinusCompleted).toBe(1);
        expect(result.previousLeaders).toEqual([expect.objectContaining({ name: 'Alice', score: 1000 })]);
      });

      it('undo restores leader from 0 back to exactly 1000 after Plus_Minus', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 0, times1000PointsDeducted: 1 }), makePlayer('Bob', { score: 1000, totalTurns: 1, timesPlusMinusCompleted: 1 })],
          currentPlayerIndex: 0,
          round: 2,
          previousCard: 'Plus_Minus',
          previousScore: 1000,
          previousLeaders: [makePlayer('Alice', { score: 1000 })],
          previousPlayerName: 'Bob',
        });
        const result = nonNull(calculateUndo(state));
        expect(result.isRoundEndUndo).toBe(true);
        expect(result.players[0].score).toBe(1000); // Alice restored to exactly 1000
        expect(result.players[0].times1000PointsDeducted).toBe(0);
        expect(result.players[1].score).toBe(0);    // Bob loses his 1000
        expect(result.players[1].timesPlusMinusCompleted).toBe(0);
      });

      it('Plus_Minus success by a non-leader deducts 1000 from the single leader', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 1,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(1000); // Alice 2000 - 1000
        expect(result.players[0].times1000PointsDeducted).toBe(1);
        expect(result.players[1].score).toBe(1000); // Bob 0 + 1000
        expect(result.players[1].timesPlusMinusCompleted).toBe(1);
        expect(result.previousLeaders).toEqual([expect.objectContaining({ name: 'Alice', score: 2000 })]);
      });

      it('Plus_Minus can take the leader into negative score', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 400 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 1,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(-600); // 400 - 1000
        expect(result.players[0].times1000PointsDeducted).toBe(1);
      });

      it('Plus_Minus success by the current leader deducts from no one', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 0,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(3000); // 2000 + 1000, no self-deduction
        expect(result.previousLeaders).toBeNull();
      });

      it('Plus_Minus deducts from multiple leaders with tied scores', () => {
        const state = makeState({
          players: [
            makePlayer('Alice', { score: 3000 }),
            makePlayer('Bob', { score: 3000 }),
            makePlayer('Charlie', { score: 1000 })
          ],
          currentPlayerIndex: 2,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(2000); // Alice 3000 - 1000
        expect(result.players[1].score).toBe(2000); // Bob 3000 - 1000
        expect(result.players[0].times1000PointsDeducted).toBe(1);
        expect(result.players[1].times1000PointsDeducted).toBe(1);
        expect(result.players[2].score).toBe(2000); // Charlie 1000 + 1000
        expect(result.players[2].timesPlusMinusCompleted).toBe(1);
        expect(result.previousLeaders).toEqual([
          expect.objectContaining({ name: 'Alice', score: 3000 }),
          expect.objectContaining({ name: 'Bob', score: 3000 })
        ]);
      });

      it('Plus_Minus does not deduct when everyone has 0 points (no leader)', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 0 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 0,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(1000); // Alice 0 + 1000
        expect(result.players[1].score).toBe(0); // Bob untouched (is a "leader" himself)
        expect(result.players[0].timesPlusMinusCompleted).toBe(1);
        expect(result.previousLeaders).toBeNull(); // No deduction occurred
      });

      it('Plus_Minus does not deduct when the card holder is one of multiple leaders', () => {
        const state = makeState({
          players: [
            makePlayer('Alice', { score: 2000 }),
            makePlayer('Bob', { score: 2000 }),
            makePlayer('Charlie', { score: 0 })
          ],
          currentPlayerIndex: 0, // Alice is a leader
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(3000); // Alice 2000 + 1000, not deducted
        expect(result.players[1].score).toBe(2000); // Bob untouched (is a leader)
        expect(result.players[0].timesPlusMinusCompleted).toBe(1);
        expect(result.previousLeaders).toBeNull(); // No deduction occurred
      });

      it('Plus_Minus with low leader score can result in negative score', () => {
        const state = makeState({
          players: [
            makePlayer('Alice', { score: 400 }),
            makePlayer('Bob', { score: 200 }),
            makePlayer('Charlie', { score: 0 })
          ],
          currentPlayerIndex: 2, // Charlie plays Plus_Minus
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(-600); // Alice 400 - 1000
        expect(result.players[0].times1000PointsDeducted).toBe(1);
        expect(result.players[2].score).toBe(1000); // Charlie 0 + 1000
        expect(result.previousLeaders).toEqual([expect.objectContaining({ name: 'Alice', score: 400 })]);
      });

      it('Plus_Minus with multiple low leaders can result in negative scores for all', () => {
        const state = makeState({
          players: [
            makePlayer('Alice', { score: 300 }),
            makePlayer('Bob', { score: 300 }),
            makePlayer('Charlie', { score: 100 })
          ],
          currentPlayerIndex: 2, // Charlie plays Plus_Minus
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);
        expect(result.players[0].score).toBe(-700); // Alice 300 - 1000
        expect(result.players[1].score).toBe(-700); // Bob 300 - 1000
        expect(result.players[0].times1000PointsDeducted).toBe(1);
        expect(result.players[1].times1000PointsDeducted).toBe(1);
        expect(result.players[2].score).toBe(1100); // Charlie 100 + 1000
        expect(result.previousLeaders).toEqual([
          expect.objectContaining({ name: 'Alice', score: 300 }),
          expect.objectContaining({ name: 'Bob', score: 300 })
        ]);
      });
    });

    it('Plus_Minus failure increments timesPlusMinusFailed', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Plus_Minus' }), 0, false);
      expect(result.players[0].timesPlusMinusFailed).toBe(1);
    });

    it('Kniffel success scores 2000', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Kniffel' }), 0, true);
      expect(result.players[0].score).toBe(2000);
      expect(result.players[0].timesKniffelCompleted).toBe(1);
    });

    it('Kniffel failure scores nothing and increments timesKniffelFailed', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Kniffel' }), 0, false);
      expect(result.players[0].score).toBe(0);
      expect(result.players[0].timesKniffelFailed).toBe(1);
    });

    // A special card is worth its fixed value or nothing — the dice rolled
    // toward one never score on their own. That is the engine's rule, so it
    // holds whatever score the caller hands over: the success path already
    // overrode it, but a FAILURE used to bank the caller's number.
    describe('a failed special card banks nothing, whatever score was passed', () => {
      for (const card of ['Kniffel', 'Plus_Minus', 'Kleeblatt'] as const) {
        it(card, () => {
          const result = calculateNextTurn(makeState({ currentCard: card }), 500, false);
          expect(result.players[0].score).toBe(0);
          expect(result.previousScore).toBe(0);
          expect(result.historyEntry.score).toBe(0);
        });
      }

      it('leaves the ordinary scoring cards alone', () => {
        const result = calculateNextTurn(makeState({ currentCard: '200' }), 500, false);
        expect(result.players[0].score).toBe(500);
      });
    });

    it('tracks x2 received and points scored', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'x2' }), 500, true);
      expect(result.players[0].timesx2Received).toBe(1);
      expect(result.players[0].x2PointsScored).toBe(500);
    });

    it('tracks an x2 bust', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'x2' }), 0, false);
      expect(result.players[0].x2Busts).toBe(1);
      expect(result.players[0].busts).toBe(1);
      expect(result.players[0].x2PointsScored).toBe(0);
    });

    it('tracks Feuerwerk received, points and busts', () => {
      const scored = calculateNextTurn(makeState({ currentCard: 'Feuerwerk' }), 1500, false);
      expect(scored.players[0].feuerwerkPointsScored).toBe(1500);
      expect(scored.players[0].timesFeuerwerkReceived).toBe(1);

      const busted = calculateNextTurn(makeState({ currentCard: 'Feuerwerk' }), 0, false);
      expect(busted.players[0].feuerwerkBusts).toBe(1);
    });

    it('records the highest turn score', () => {
      const result = calculateNextTurn(makeState(), 1200, true);
      expect(result.players[0].highestTurnScore).toBe(1200);
    });

    it('records the highest Feuerwerk turn score', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Feuerwerk' }), 800, true);
      expect(result.players[0].highestFeuerwerkTurnScore).toBe(800);
    });

    it('records the highest x2 turn score', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'x2' }), 900, true);
      expect(result.players[0].highestX2TurnScore).toBe(900);
    });

    it('does not update highestFeuerwerkTurnScore/highestX2TurnScore for unrelated card types', () => {
      const result = calculateNextTurn(makeState({ currentCard: '200' }), 200, true);
      expect(result.players[0].highestFeuerwerkTurnScore).toBeUndefined();
      expect(result.players[0].highestX2TurnScore).toBeUndefined();
    });

    it('keeps the higher of two Feuerwerk turn scores rather than overwriting with a lower one', () => {
      const state = makeState({
        currentCard: 'Feuerwerk',
        players: [makePlayer('Alice', { highestFeuerwerkTurnScore: 500 }), makePlayer('Bob')],
      });
      const result = calculateNextTurn(state, 300, true);
      expect(result.players[0].highestFeuerwerkTurnScore).toBe(500);
    });

    it('keeps the higher of two x2 turn scores rather than overwriting with a lower one', () => {
      const state = makeState({
        currentCard: 'x2',
        players: [makePlayer('Alice', { highestX2TurnScore: 600 }), makePlayer('Bob')],
      });
      const result = calculateNextTurn(state, 250, true);
      expect(result.players[0].highestX2TurnScore).toBe(600);
    });

    // Deliberate design choice: highestFeuerwerkTurnScore/highestX2TurnScore
    // update on turnScore alone, the same way the card-agnostic
    // highestTurnScore already does (see the block above it in
    // calculateNextTurn) — neither is gated on `wasBust`. A future refactor
    // that "fixes" this by adding a bust gate would silently change behavior,
    // so it's pinned down here explicitly.
    it('still records a Feuerwerk/x2 turn score even when the turn is a bust', () => {
      const feuerwerkResult = calculateNextTurn(makeState({ currentCard: 'Feuerwerk' }), 450, false);
      expect(feuerwerkResult.players[0].feuerwerkBusts).toBe(1);
      expect(feuerwerkResult.players[0].highestFeuerwerkTurnScore).toBe(450);

      const x2Result = calculateNextTurn(makeState({ currentCard: 'x2' }), 550, false);
      expect(x2Result.players[0].x2Busts).toBe(1);
      expect(x2Result.players[0].highestX2TurnScore).toBe(550);
    });

    it('returns a brand new players array and player objects (so React detects changes)', () => {
      const state = makeState();
      const result = calculateNextTurn(state, 200, true);
      expect(result.players).not.toBe(state.players);
      expect(result.players[0]).not.toBe(state.players[0]);
    });

    describe('win condition', () => {
      it('does not end the game until the round completes', () => {
        const result = calculateNextTurn(makeState({ currentPlayerIndex: 0 }), 6500, false);
        expect(result.isGameOver).toBe(false);
        expect(result.nextIndex).toBe(1);
      });

      it('ends the game when the sole leader is at/above the winning score at round end', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 6500 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 1,
        });
        const result = calculateNextTurn(state, 0, false);
        expect(result.isRoundEnd).toBe(true);
        expect(result.isGameOver).toBe(true);
        expect(result.nextIndex).toBeNull();
      });

      it('ends the game when the sole leader is exactly at the winning score', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 6000 }), makePlayer('Bob', { score: 0 })],
          currentPlayerIndex: 1,
        });
        expect(calculateNextTurn(state, 0, false).isGameOver).toBe(true);
      });

      it('does not end the game on a tie at the winning score', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 6000 }), makePlayer('Bob', { score: 6000 })],
          currentPlayerIndex: 1,
        });
        const result = calculateNextTurn(state, 0, false);
        expect(result.isRoundEnd).toBe(true);
        expect(result.isGameOver).toBe(false);
        expect(result.nextRound).toBe(2);
      });
    });

    it('rebuilds and reshuffles the deck when it is exhausted', () => {
      const result = calculateNextTurn(makeState({ cards: [] }), 500, true);
      expect(result.drawnCard).toBe('200');
      expect(result.newDeck.length).toBe(4); // initialCards { '200': 5 } minus the drawn one
    });
  });

  describe('calculateUndo', () => {
    it('returns null when there is no previous card', () => {
      expect(calculateUndo(makeState({ previousCard: null }))).toBeNull();
    });

    it('returns null when the previous card was Stop (cannot be undone)', () => {
      expect(calculateUndo(makeState({ previousCard: 'Stop' }))).toBeNull();
    });

    it('returns null (never corrupts a different player) when the player who took the previous turn is no longer in the roster', () => {
      // Bug: a non-active player who took the immediately-preceding turn could
      // be removed (leave/kick/reconnect-timeout) without clearing previous*
      // bookkeeping. Undo used to compute the previous player as
      // "currentPlayerIndex - 1" against the CURRENT (shrunk) roster, so it
      // silently landed on and corrupted whoever now occupies that slot instead
      // of refusing. With Bob (who played the previous turn) gone, only Alice
      // and Charlie remain; Charlie is now at index 1 — "index - 1" arithmetic
      // would wrongly target Alice.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Charlie', { score: 500, totalTurns: 1 })],
        currentPlayerIndex: 1, // Charlie's turn; Bob (removed) played before them
        previousCard: '200',
        previousScore: 500,
        previousPlayerName: 'Bob',
      });
      expect(calculateUndo(state)).toBeNull();
    });

    it('finds the previous player by name even when the roster shifted around them (removal before their seat)', () => {
      // Original order was [Zoe, Alice, Bob]; Zoe (idx 0) left, shifting Alice to
      // idx 0 and Bob to idx 1. Alice — still present — took the previous turn
      // and must be found by name at her NEW index, not by "currentPlayerIndex - 1".
      const state = makeState({
        players: [makePlayer('Alice', { score: 300, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1, // Bob's turn now
        previousCard: '200',
        previousScore: 300,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result).not.toBeNull();
      expect(result.nextIndex).toBe(0);
      expect(result.players[0].score).toBe(0);
      expect(result.players[0].totalTurns).toBe(0);
    });

    it('reverts score, turn ownership, totalTurns and busts', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 0, totalTurns: 1, busts: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        currentCard: 'Stop',
        previousCard: '200',
        previousScore: 0,
        previousWasBust: true,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.nextIndex).toBe(0);
      expect(result.players[0].totalTurns).toBe(0);
      expect(result.players[0].busts).toBe(0);
      expect(result.drawnCard).toBe('200');
    });

    it('reverses Feuerwerk busts, points and received count (Bug 1)', () => {
      const state = makeState({
        players: [makePlayer('Alice', { totalTurns: 1, busts: 1, feuerwerkBusts: 1, timesFeuerwerkReceived: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'Feuerwerk',
        previousScore: 0,
        previousWasBust: true,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].feuerwerkBusts).toBe(0);
      expect(result.players[0].timesFeuerwerkReceived).toBe(0);
      expect(result.players[0].busts).toBe(0);
      expect(result.players[0].totalTurns).toBe(0);
    });

    it('reverses x2 busts, points and received count (Bug 1)', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 500, totalTurns: 1, timesx2Received: 1, x2PointsScored: 500 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'x2',
        previousScore: 500,
        previousWasBust: false,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].x2PointsScored).toBe(0);
      expect(result.players[0].timesx2Received).toBe(0);
      expect(result.players[0].score).toBe(0);
    });

    it('reverses an x2 BUST — decrements busts and x2Busts alongside the other x2 counters', () => {
      // The test above only covers undoing a *successful* x2 turn (previousWasBust:
      // false). A bust also increments the generic `busts` counter and the x2-specific
      // `x2Busts` counter (coreGameEngine.ts: wasBust branch), so undo must reverse
      // those too, not just timesx2Received/x2PointsScored.
      const state = makeState({
        players: [makePlayer('Alice', {
          score: 0, totalTurns: 1, timesx2Received: 1, x2PointsScored: 0,
          busts: 1, x2Busts: 1,
        }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'x2',
        previousScore: 0,
        previousWasBust: true,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].busts).toBe(0);
      expect(result.players[0].x2Busts).toBe(0);
      expect(result.players[0].timesx2Received).toBe(0);
      expect(result.players[0].x2PointsScored).toBe(0);
      expect(result.players[0].totalTurns).toBe(0);
    });

    it('only touches Feuerwerk stats based on previousCard, not currentCard (Bug 2)', () => {
      // Previous player played '200'; the card now showing is Feuerwerk.
      const state = makeState({
        players: [makePlayer('Alice', { score: 300, totalTurns: 1, timesFeuerwerkReceived: 0 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        currentCard: 'Feuerwerk',
        previousCard: '200',
        previousScore: 300,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].timesFeuerwerkReceived).toBe(0); // untouched
    });

    it('restores leaders from the Plus_Minus snapshot and bounds the undo correctly', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 1000, times1000PointsDeducted: 1 }), makePlayer('Bob', { score: 1000, totalTurns: 1, timesPlusMinusCompleted: 1 })],
        currentPlayerIndex: 0, // round 2, Alice's turn again — undo Bob's Plus_Minus
        round: 2,
        previousCard: 'Plus_Minus',
        previousScore: 1000,
        previousLeaders: [makePlayer('Alice', { score: 2000 })],
        previousPlayerName: 'Bob',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.isRoundEndUndo).toBe(true);
      expect(result.nextIndex).toBe(1); // wrapped back to Bob
      expect(result.players[0].score).toBe(2000); // Alice restored
      expect(result.players[0].times1000PointsDeducted).toBe(0);
      expect(result.players[1].score).toBe(0); // Bob loses his 1000
      expect(result.players[1].timesPlusMinusCompleted).toBe(0);
    });

    it('reverts Plus_Minus when multiple leaders were deducted, restores all of them', () => {
      const state = makeState({
        players: [
          makePlayer('Alice', { score: 2000, times1000PointsDeducted: 1 }),
          makePlayer('Bob', { score: 2000, times1000PointsDeducted: 1 }),
          makePlayer('Charlie', { score: 2000, totalTurns: 1, timesPlusMinusCompleted: 1 })
        ],
        currentPlayerIndex: 0, // round 2, undo Charlie's Plus_Minus
        round: 2,
        previousCard: 'Plus_Minus',
        previousScore: 1000,
        previousLeaders: [
          makePlayer('Alice', { score: 3000 }),
          makePlayer('Bob', { score: 3000 })
        ],
        previousPlayerName: 'Charlie',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].score).toBe(3000); // Alice restored
      expect(result.players[1].score).toBe(3000); // Bob restored
      expect(result.players[2].score).toBe(1000); // Charlie loses his 1000
      expect(result.players[0].times1000PointsDeducted).toBe(0);
      expect(result.players[1].times1000PointsDeducted).toBe(0);
      expect(result.players[2].timesPlusMinusCompleted).toBe(0);
    });

    it('reverts successful Plus_Minus that did not deduct (card holder was a leader)', () => {
      const state = makeState({
        players: [
          makePlayer('Alice', { score: 3000, totalTurns: 1, timesPlusMinusCompleted: 1 }),
          makePlayer('Bob', { score: 2000 })
        ],
        currentPlayerIndex: 1,
        previousCard: 'Plus_Minus',
        previousScore: 1000,
        previousLeaders: null, // No deduction occurred
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].score).toBe(2000); // Alice loses her 1000
      expect(result.players[1].score).toBe(2000); // Bob untouched
      expect(result.players[0].timesPlusMinusCompleted).toBe(0);
    });

    it('reverts Plus_Minus when leader was taken to negative score', () => {
      const state = makeState({
        players: [
          makePlayer('Alice', { score: -600, times1000PointsDeducted: 1 }),
          makePlayer('Bob', { score: 1000, totalTurns: 1, timesPlusMinusCompleted: 1 })
        ],
        currentPlayerIndex: 0, // round 2, undo Bob's Plus_Minus
        round: 2,
        previousCard: 'Plus_Minus',
        previousScore: 1000,
        previousLeaders: [makePlayer('Alice', { score: 400 })],
        previousPlayerName: 'Bob',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.isRoundEndUndo).toBe(true);
      expect(result.players[0].score).toBe(400); // Alice restored to positive
      expect(result.players[0].times1000PointsDeducted).toBe(0);
      expect(result.players[1].score).toBe(0); // Bob loses his 1000
      expect(result.players[1].timesPlusMinusCompleted).toBe(0);
    });

    it('reverts Plus_Minus with multiple leaders taken to negative', () => {
      const state = makeState({
        players: [
          makePlayer('Alice', { score: -700, times1000PointsDeducted: 1 }),
          makePlayer('Bob', { score: -700, times1000PointsDeducted: 1 }),
          makePlayer('Charlie', { score: 1100, totalTurns: 1, timesPlusMinusCompleted: 1 })
        ],
        currentPlayerIndex: 0, // round 2, undo Charlie's Plus_Minus
        round: 2,
        previousCard: 'Plus_Minus',
        previousScore: 1000,
        previousLeaders: [
          makePlayer('Alice', { score: 300 }),
          makePlayer('Bob', { score: 300 })
        ],
        previousPlayerName: 'Charlie',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].score).toBe(300); // Alice restored
      expect(result.players[1].score).toBe(300); // Bob restored
      expect(result.players[2].score).toBe(100); // Charlie loses his 1000
      expect(result.players[0].times1000PointsDeducted).toBe(0);
      expect(result.players[1].times1000PointsDeducted).toBe(0);
      expect(result.players[2].timesPlusMinusCompleted).toBe(0);
    });

    it('decrements timesPlusMinusFailed when undoing a failed Plus_Minus', () => {
      const state = makeState({
        players: [makePlayer('Alice', { totalTurns: 1, timesPlusMinusFailed: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'Plus_Minus',
        previousScore: 0,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].timesPlusMinusFailed).toBe(0);
    });

    it('puts the undone cards back on top of the deck', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 500, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        currentCard: 'Stop',
        cards: ['600'],
        previousCard: '200',
        previousScore: 500,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.newDeck).toEqual(['Stop', '600']);
      expect(result.drawnCard).toBe('200');
    });

    it('does not inject null into newDeck when undoing while currentCard is null (regression for ENGINE-BUG-5)', () => {
      // currentCard can be null (e.g. a momentarily exhausted deck) without the
      // game being finished — `[currentCard as CardType, ...cards]` used to cast
      // right past that null and push it into the deck array.
      const state = makeState({
        players: [makePlayer('Alice', { score: 500, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        currentCard: null,
        cards: ['200', '600'],
        previousCard: '200',
        previousScore: 500,
        previousPlayerName: 'Alice',
        finished: false,
      });
      const result = nonNull(calculateUndo(state));
      expect(result.newDeck).toEqual(['200', '600']);
      expect(result.newDeck).not.toContain(null);
    });

    // The turn being DISCARDED by the undo has taken cards off the deck too:
    // in a classic chain every tutto reveals another one (drawCardMidTurn
    // shifts it off `cards` and makes it currentCard), so by the time the host
    // presses Undo mid-chain the deck is missing the whole chain — not just
    // the card in play. liveTurnState.cardsThisTurn is the only record of it.
    describe("the current player's in-progress chain", () => {
      // Two cards left under whatever the in-progress chain has to put back,
      // so the ORDER of the restored cards is observable and not just their
      // presence. A factory, not a shared const: every state gets its own.
      const deckBelow = (): CardType[] => ['600', 'Kleeblatt'];

      // Alice's turn is the undoable one; Bob is mid-chain on `currentCard`.
      const midChainState = (
        cardsThisTurn: CardType[] | undefined,
        currentCard: CardType | null = '400',
        previousTurnSummary: TurnSummary | null = null,
      ) => ({
        ...makeState({
          players: [makePlayer('Alice', { score: 500, totalTurns: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          currentCard,
          cards: deckBelow(),
          previousCard: '200',
          previousScore: 500,
          previousPlayerName: 'Alice',
          previousTurnSummary,
        }),
        liveTurnState: cardsThisTurn ? makeDiceSnapshot({ cardsThisTurn }) : null,
      });

      it('puts back exactly the card in play when the chain is only one card long', () => {
        const result = nonNull(calculateUndo(midChainState(['400'])));
        expect(result.newDeck).toEqual(['400', '600', 'Kleeblatt']);
        expect(result.drawnCard).toBe('200');
      });

      it('puts every card the current player already drew back on top, in draw order', () => {
        const result = nonNull(calculateUndo(midChainState(['Kniffel', 'x2', '400'])));
        expect(result.newDeck).toEqual(['Kniffel', 'x2', '400', '600', 'Kleeblatt']);
        expect(result.drawnCard).toBe('200');
      });

      it('restores the previous turn\'s chain and the in-progress one together', () => {
        const result = nonNull(calculateUndo(midChainState(
          ['Kniffel', 'x2', '400'],
          '400',
          {
            cards: [
              { card: 'Plus_Minus', completed: true },
              { card: '300', completed: true },
              { card: '200', completed: true },
            ],
            tuttoCount: 3,
            plusMinusScores: [],
            ended: 'banked',
          },
        )));
        // Alice's chain re-deals its first card and stacks the rest, then
        // Bob's whole chain, then what was left of the deck.
        expect(result.drawnCard).toBe('Plus_Minus');
        expect(result.newDeck).toEqual(['300', '200', 'Kniffel', 'x2', '400', '600', 'Kleeblatt']);
      });

      it('falls back to the card in play when the live chain does not end on it', () => {
        // liveTurnState is a snapshot relayed from another client and can lag
        // a draw (or belong to a turn the store has moved past); a list that
        // does not end on currentCard describes some other moment, and
        // trusting it would push the WRONG cards into the deck.
        const result = nonNull(calculateUndo(midChainState(['Kniffel', 'x2'])));
        expect(result.newDeck).toEqual(['400', '600', 'Kleeblatt']);
      });

      it('injects nothing when there is no card in play, live chain or not', () => {
        const result = nonNull(calculateUndo(midChainState(['Kniffel'], null)));
        expect(result.newDeck).toEqual(['600', 'Kleeblatt']);
      });

      it('is unchanged for a modernized turn, which carries no live chain', () => {
        const result = nonNull(calculateUndo(midChainState(undefined)));
        expect(result.newDeck).toEqual(['400', '600', 'Kleeblatt']);
      });
    });

    it('returns null when undoing on round 1, player 0', () => {
      const state = makeState({
        players: [makePlayer('Alice', { totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 0,
        round: 1,
        previousCard: '200',
        previousScore: 0,
        previousPlayerName: 'Bob',
      });
      const result = calculateUndo(state);
      expect(result).toBeNull();
    });

    it('restores highestTurnScore', () => {
      const state = makeState({
        players: [makePlayer('Alice', { highestTurnScore: 2000 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: '200',
        previousScore: 1000,
        previousHighestTurnScore: 1000,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].highestTurnScore).toBe(1000);
    });

    it('restores highestFeuerwerkTurnScore and highestX2TurnScore', () => {
      const state = makeState({
        players: [
          makePlayer('Alice', { highestFeuerwerkTurnScore: 900, highestX2TurnScore: 700 }),
          makePlayer('Bob'),
        ],
        currentPlayerIndex: 1,
        previousCard: 'Feuerwerk',
        previousScore: 300,
        previousHighestFeuerwerkTurnScore: 600,
        previousHighestX2TurnScore: 700,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].highestFeuerwerkTurnScore).toBe(600);
      expect(result.players[0].highestX2TurnScore).toBe(700);
    });

    it('leaves a record the seat never had undefined, not zero, after undo', () => {
      // A player starts with no records ("no value yet" is undefined, per
      // playerStats.ts), and the engine only ever writes a record that BEATS
      // the previous one — never a 0. So a 0 in the pre-turn snapshot means
      // there was no record, and undo must put back exactly that: a fresh
      // player whose first (busted) turn is undone is a fresh player again.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: '200',
        previousScore: 0,
        previousWasBust: true,
        previousHighestTurnScore: 0,
        previousHighestFeuerwerkTurnScore: 0,
        previousHighestX2TurnScore: 0,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].highestTurnScore).toBeUndefined();
      expect(result.players[0].highestFeuerwerkTurnScore).toBeUndefined();
      expect(result.players[0].highestX2TurnScore).toBeUndefined();
    });

    it('reverses Kleeblatt failure', () => {
      const state = makeState({
        players: [makePlayer('Alice', { timesKleeblattFailed: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'Kleeblatt',
        previousScore: 0,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].timesKleeblattFailed).toBe(0);
    });

    it('returns null after a Kleeblatt win — the instant game-over cannot be undone', () => {
      // A real Kleeblatt completion ends the game: calculateNextTurn returns
      // isGameOver with nextIndex null, and the store sets finished=true and
      // currentPlayerIndex=null. Undo must refuse this state — the winner's
      // score was SET to a computed value (not incremented), so an additive
      // undo would corrupt it.
      const win = calculateNextTurn(
        makeState({ currentCard: 'Kleeblatt' }),
        0,
        true,
      );
      expect(win.isGameOver).toBe(true);

      const result = calculateUndo(makeState({
        players: win.players,
        currentPlayerIndex: win.nextIndex, // null
        currentCard: null,
        previousCard: win.previousCard,
        previousScore: win.previousScore,
        previousPlayerName: win.previousPlayerName,
        finished: true,
      }));
      expect(result).toBeNull();
    });

    it('returns null when the game is finished, regardless of other fields', () => {
      // Every OTHER guard must pass so `finished` is the only reason this is
      // refused: previousPlayerName in the roster (default makeState() leaves
      // it null, which the `!previousPlayerName` guard alone already refuses —
      // that made this test pass even with the `finished` check deleted).
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: '200',
        previousScore: 300,
        previousPlayerName: 'Alice',
        finished: true,
      });
      expect(calculateUndo(state)).toBeNull();
    });

    it('decrements timesKniffelCompleted when undoing a successful Kniffel (previousScore 2000)', () => {
      const state = makeState({
        players: [makePlayer('Alice', { timesKniffelCompleted: 1, score: 2000, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'Kniffel',
        previousScore: 2000,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].timesKniffelCompleted).toBe(0);
      expect(result.players[0].timesKniffelFailed).toBe(0);
      expect(result.players[0].score).toBe(0);
    });

    it('decrements timesKniffelFailed when undoing a failed Kniffel', () => {
      const state = makeState({
        players: [makePlayer('Alice', { timesKniffelFailed: 1, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: 'Kniffel',
        previousScore: 0,
        previousPlayerName: 'Alice',
      });
      const result = nonNull(calculateUndo(state));
      expect(result.players[0].timesKniffelFailed).toBe(0);
      expect(result.players[0].timesKniffelCompleted).toBe(0);
      expect(result.players[0].score).toBe(0);
    });

    // A special card's outcome used to be re-derived from previousScore
    // (=== the card's fixed value means "completed"). That reading is wrong
    // for a FAILED card whose turn happened to be worth exactly that value:
    // the already-zero completed counter was decremented (clamped, so a
    // no-op) and the failure stayed recorded forever. calculateNextTurn
    // records the outcome now, so undo reads it instead of guessing.
    describe('the previous turn\'s outcome is read, not inferred from its score', () => {
      it('reverses a FAILED Plus_Minus whose turn scored exactly PLUS_MINUS_SCORE as a failure', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 1000, totalTurns: 1, timesPlusMinusFailed: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: 'Plus_Minus',
          previousScore: 1000,
          previousWasSuccess: false,
          previousPlayerName: 'Alice',
        });
        const result = nonNull(calculateUndo(state));
        expect(result.players[0].timesPlusMinusFailed).toBe(0);
        expect(result.players[0].timesPlusMinusCompleted).toBe(0);
      });

      it('reverses a FAILED Kniffel whose turn scored exactly KNIFFEL_SCORE as a failure', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000, totalTurns: 1, timesKniffelFailed: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: 'Kniffel',
          previousScore: 2000,
          previousWasSuccess: false,
          previousPlayerName: 'Alice',
        });
        const result = nonNull(calculateUndo(state));
        expect(result.players[0].timesKniffelFailed).toBe(0);
        expect(result.players[0].timesKniffelCompleted).toBe(0);
      });

      it('still reverses a COMPLETED one as a completion', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 1000, totalTurns: 1, timesPlusMinusCompleted: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: 'Plus_Minus',
          previousScore: 1000,
          previousWasSuccess: true,
          previousPlayerName: 'Alice',
        });
        const result = nonNull(calculateUndo(state));
        expect(result.players[0].timesPlusMinusCompleted).toBe(0);
        expect(result.players[0].timesPlusMinusFailed).toBe(0);
      });

      it('falls back to the score comparison for a save/push predating the recorded outcome', () => {
        // No previousWasSuccess at all — the only thing that distinguishes an
        // old entry from a recorded `false`. Those were committed under the
        // score comparison, so that is what reverses them.
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000, totalTurns: 1, timesKniffelCompleted: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: 'Kniffel',
          previousScore: 2000,
          previousPlayerName: 'Alice',
        });
        const result = nonNull(calculateUndo(state));
        expect(result.players[0].timesKniffelCompleted).toBe(0);
        expect(result.players[0].timesKniffelFailed).toBe(0);
      });
    });
  });

  describe('canUndoState', () => {
    it('is false when the previous player is no longer in the roster (Undo would silently no-op)', () => {
      // Same scenario calculateUndo already refuses (prevIndex === -1): Bob
      // played the previous turn but left/was kicked before this player's own
      // turn, so there is nobody to revert the turn onto. The UI's eligibility
      // check must see this coming, not merely find out from a null result
      // after the Undo button was already clicked.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Charlie', { score: 500, totalTurns: 1 })],
        currentPlayerIndex: 1,
        previousCard: '200',
        previousScore: 500,
        previousPlayerName: 'Bob',
      });
      expect(canUndoState(state)).toBe(false);
    });

    it('is true for a normal, undoable previous turn', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 300, totalTurns: 1 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        previousCard: '200',
        previousScore: 300,
        previousPlayerName: 'Alice',
      });
      expect(canUndoState(state)).toBe(true);
    });

    // The eligibility check and calculateUndo's own early-outs must never
    // disagree — a mismatch either enables an Undo button that silently
    // no-ops (canUndoState true, calculateUndo null) or hides one that would
    // have worked. Exercised across every guard calculateUndo has: no
    // previous card, a bare Stop, a missing/absent previous player, a
    // finished game, and the round-wrap boundary (prevIndex >= currentIndex,
    // both with and without a round to unwind).
    it('agrees with calculateUndo on whether a turn is undoable, across every guard', () => {
      const samples: CoreGameState[] = [
        makeState({ previousCard: null }),
        makeState({ previousCard: 'Stop' }),
        makeState({
          players: [makePlayer('Alice'), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: 'Stop',
          previousTurnSummary: { cards: [{ card: 'Stop', completed: false }], tuttoCount: 0, plusMinusScores: [], ended: 'stopCard' },
          previousPlayerName: 'Alice',
        }),
        makeState({
          players: [makePlayer('Alice'), makePlayer('Bob')],
          currentPlayerIndex: 1,
          previousCard: '200',
          previousScore: 300,
          previousPlayerName: 'Alice',
        }),
        makeState({
          players: [makePlayer('Alice'), makePlayer('Charlie')],
          currentPlayerIndex: 1,
          previousCard: '200',
          previousPlayerName: 'Bob', // left the roster
        }),
        makeState({
          currentPlayerIndex: 1,
          previousCard: '200',
          previousPlayerName: 'Alice',
          finished: true,
        }),
        makeState({
          // prevIndex (0) >= currentPlayerIndex (0): a round wrap, but round
          // is already 1 so there is no earlier round to unwind into.
          players: [makePlayer('Alice', { totalTurns: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 0,
          round: 1,
          previousCard: '200',
          previousPlayerName: 'Alice',
        }),
        makeState({
          // Same wrap, but round 2 exists to unwind into.
          players: [makePlayer('Alice', { totalTurns: 1 }), makePlayer('Bob')],
          currentPlayerIndex: 0,
          round: 2,
          previousCard: '200',
          previousPlayerName: 'Alice',
        }),
      ];

      for (const state of samples) {
        expect(canUndoState(state)).toBe(calculateUndo(state) !== null);
      }
    });
  });

  describe('calculateNextTurn records the turn outcome for undo', () => {
    it('reports success for a completed special card', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Plus_Minus' }), 0, true);
      expect(result.previousWasSuccess).toBe(true);
    });

    it('reports failure for a failed one, whatever score it was committed with', () => {
      const result = calculateNextTurn(makeState({ currentCard: 'Plus_Minus' }), 1000, false);
      expect(result.previousWasSuccess).toBe(false);
    });

    it('reports the outcome of a classic chain too', () => {
      const summary: TurnSummary = { cards: [{ card: '200', completed: true }], tuttoCount: 1, plusMinusScores: [], ended: 'banked' };
      const result = calculateNextTurn(makeState({ currentCard: '200' }), 500, true, summary);
      expect(result.previousWasSuccess).toBe(true);
    });
  });

  // End-to-end sequence: plays two turns in order, then undoes, verifying
  // the deduction and undo chain works correctly for the "leader with less
  // than 1000 points" case the user reported.
  describe('Plus_Minus end-to-end sequence', () => {
    it('beginning of game: leader with 400 pts gets deducted to -600 when another player completes Plus_Minus', () => {
      // Turn 1: Alice plays a 400-card and scores 400.
      const t1 = calculateNextTurn(
        makeState({ currentCard: '400', cards: ['Plus_Minus', '200'], initialCards: { '200': 5, 'Plus_Minus': 1 } }),
        400, true
      );
      expect(t1.players[0].score).toBe(400); // Alice leads
      expect(t1.drawnCard).toBe('Plus_Minus');

      // Turn 2: Bob draws Plus_Minus and completes it.
      const t2 = calculateNextTurn(makeState({
        players: t1.players,
        currentPlayerIndex: nonNull(t1.nextIndex),   // Bob (index 1)
        currentCard: t1.drawnCard,
        round: t1.nextRound,
        winningScore: 6000,
        cards: t1.newDeck,
        initialCards: { '200': 5 },
        previousCard: t1.previousCard,
        previousScore: t1.previousScore,
        previousLeaders: t1.previousLeaders,
      }), 0, true);

      // Alice (400) should now be at -600; Bob should have +1000
      expect(t2.players[0].score).toBe(-600);
      expect(t2.players[0].times1000PointsDeducted).toBe(1);
      expect(t2.players[1].score).toBe(1000);
      expect(t2.previousLeaders).toEqual([expect.objectContaining({ name: 'Alice', score: 400 })]);

      // Undo Turn 2: Alice must be restored to 400, Bob back to 0.
      const u2 = nonNull(calculateUndo(makeState({
        players: t2.players,
        currentPlayerIndex: t2.nextIndex,   // Alice again (index 0), round 2
        currentCard: t2.drawnCard,
        round: t2.nextRound,
        winningScore: 6000,
        cards: t2.newDeck,
        initialCards: { '200': 5 },
        previousCard: t2.previousCard,
        previousScore: t2.previousScore,
        previousLeaders: t2.previousLeaders,
        previousWasBust: t2.previousWasBust,
        previousHighestTurnScore: t2.previousHighestTurnScore,
        previousPlayerName: t2.previousPlayerName,
      })));

      expect(u2.players[0].score).toBe(400);  // Alice restored
      expect(u2.players[0].times1000PointsDeducted).toBe(0);
      expect(u2.players[1].score).toBe(0);    // Bob loses his 1000
      expect(u2.players[1].timesPlusMinusCompleted).toBe(0);
    });

    it('both physical dice (nextTurn(0,true)) and digital dice (nextTurn(score,true)) paths produce the same result for Plus_Minus', () => {
      const baseState = makeState({
        players: [makePlayer('Alice', { score: 400 }), makePlayer('Bob')],
        currentPlayerIndex: 1,
        currentCard: 'Plus_Minus',
      });

      // Physical: handleYesNo(true) → nextTurn(0, true)
      const physical = calculateNextTurn(baseState, 0, true);

      // Digital: handleDiceComplete(diceScore, true) → nextTurn(diceScore, true)
      // The engine overrides the dice score to 1000 internally for Plus_Minus.
      const digital = calculateNextTurn(baseState, 750, true);

      expect(physical.players[0].score).toBe(-600);
      expect(digital.players[0].score).toBe(-600);
      expect(physical.players[1].score).toBe(1000);
      expect(digital.players[1].score).toBe(1000);
    });

    // The modernized counterpart of the classic chain case: a runner-up less
    // than 1000 behind who completes Plus/Minus on two of their own turns in
    // a row. The first success overtakes the leader, so the second one finds
    // this player leading and takes nothing off anybody.
    it('two consecutive Plus_Minus wins from less than 1000 behind deduct the leader exactly once', () => {
      const turn = (players: Player[], currentPlayerIndex: number) => calculateNextTurn(
        makeState({ players, currentPlayerIndex, currentCard: 'Plus_Minus' }),
        0, true,
      );

      // Alice 2500, Bob leads with 3000 — a 500-point gap.
      const first = turn([makePlayer('Alice', { score: 2500 }), makePlayer('Bob', { score: 3000 })], 0);
      expect(first.players[0].score).toBe(3500);
      expect(first.players[1].score).toBe(2000);
      expect(first.players[1].times1000PointsDeducted).toBe(1);

      // Alice's next turn: she is the leader now, so nobody is deducted.
      const second = turn(first.players, 0);
      expect(second.players[0].score).toBe(4500);
      expect(second.players[1].score).toBe(2000);
      expect(second.players[1].times1000PointsDeducted).toBe(1);
      expect(second.historyEntry.deductedPlayers).toBeUndefined();
      expect(second.previousLeaders).toBeNull();
    });
  });

  describe('History Log Entry Generation', () => {
    it('generates a correct historyEntry for a Stop card (skip)', () => {
      const state = makeState({ currentCard: 'Stop' });
      const result = calculateNextTurn(state, 0, false);
      expect(result.historyEntry).toBeDefined();
      expect(result.historyEntry.type).toBe('skip');
      expect(result.historyEntry.playerName).toBe('Alice');
      expect(result.historyEntry.card).toBe('Stop');
      expect(result.historyEntry.score).toBe(0);
      expect(result.historyEntry.round).toBe(1);
      expect(result.historyEntry.id).toBe('1-Alice-1');
    });

    it('generates a correct historyEntry for a bust', () => {
      const state = makeState({ currentCard: 'x2' });
      const result = calculateNextTurn(state, 0, false);
      expect(result.historyEntry.type).toBe('bust');
      expect(result.historyEntry.playerName).toBe('Alice');
      expect(result.historyEntry.card).toBe('x2');
      expect(result.historyEntry.score).toBe(0);
    });

    it('generates a correct historyEntry for a successful turn', () => {
      const state = makeState({ currentCard: '300' });
      const result = calculateNextTurn(state, 500, true);
      expect(result.historyEntry.type).toBe('success');
      expect(result.historyEntry.playerName).toBe('Alice');
      expect(result.historyEntry.card).toBe('300');
      expect(result.historyEntry.score).toBe(500);
    });

    it('generates deductedPlayers when Plus_Minus resolves and player is not the leader', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 400 }), makePlayer('Bob', { score: 0 })],
        currentPlayerIndex: 1, // Bob
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(state, 0, true);
      expect(result.historyEntry.type).toBe('success');
      expect(result.historyEntry.playerName).toBe('Bob');
      expect(result.historyEntry.score).toBe(1000);
      expect(result.historyEntry.deductedPlayers).toEqual(['Alice']);
    });

    it('does not generate deductedPlayers when Plus_Minus resolves and player is already the leader', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 400 }), makePlayer('Bob', { score: 0 })],
        currentPlayerIndex: 0, // Alice (leader)
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(state, 0, true);
      expect(result.historyEntry.type).toBe('success');
      expect(result.historyEntry.playerName).toBe('Alice');
      expect(result.historyEntry.score).toBe(1000);
      expect(result.historyEntry.deductedPlayers).toBeUndefined();
    });

    it('generates a correct historyEntry for Kniffel success and failure', () => {
      const stateSuccess = makeState({ currentCard: 'Kniffel' });
      const resultSuccess = calculateNextTurn(stateSuccess, 0, true);
      expect(resultSuccess.historyEntry.type).toBe('success');
      expect(resultSuccess.historyEntry.score).toBe(2000);

      const stateFail = makeState({ currentCard: 'Kniffel' });
      const resultFail = calculateNextTurn(stateFail, 0, false);
      expect(resultFail.historyEntry.type).toBe('fail');
      expect(resultFail.historyEntry.score).toBe(0);
    });

    it('generates a correct historyEntry for Kleeblatt success and failure', () => {
      const stateSuccess = makeState({ currentCard: 'Kleeblatt' });
      const resultSuccess = calculateNextTurn(stateSuccess, 0, true);
      expect(resultSuccess.historyEntry.type).toBe('success');
      expect(resultSuccess.historyEntry.score).toBe(0);

      const stateFail = makeState({ currentCard: 'Kleeblatt' });
      const resultFail = calculateNextTurn(stateFail, 0, false);
      expect(resultFail.historyEntry.type).toBe('fail');
      expect(resultFail.historyEntry.score).toBe(0);
    });

    // Bug: server/turnTimers.ts commits a "decided but never confirmed"
    // modernized turn (Stop & Score / a turn-ending tutto whose auto-continue
    // never fired) as isSuccess=true, turnScore=0 — which the engine could
    // only read as a genuine success worth 0 points, printing "scored 0 pts"
    // for a turn whose points were actually forfeited to the clock. The 5th
    // `isTimeout` parameter tells the engine this commit came from the
    // server's turn timer, so it can log it honestly instead.
    it('generates a "timeout" historyEntry for a modernized decided-before-timeout turn, not "success"', () => {
      const state = makeState({ currentCard: '300' });
      const result = calculateNextTurn(state, 0, true, undefined, true);
      expect(result.historyEntry.type).toBe('timeout');
      expect(result.historyEntry.score).toBe(0);
    });

    // isTimeout must not relabel a genuine bust or a Stop skip — it only
    // covers the one case that would otherwise default to 'success'.
    it('a plain server timeout on an undecided card is still a "bust", not "timeout" wording', () => {
      const state = makeState({ currentCard: '300' });
      const result = calculateNextTurn(state, 0, false, undefined, true);
      expect(result.historyEntry.type).toBe('bust');
    });

    it('a server timeout on a Stop card is still "skip", not "timeout" wording', () => {
      const state = makeState({ currentCard: 'Stop' });
      const result = calculateNextTurn(state, 0, false, undefined, true);
      expect(result.historyEntry.type).toBe('skip');
    });

    it('a server timeout on an unanswered special card is still "fail", not "timeout" wording', () => {
      const state = makeState({ currentCard: 'Kniffel' });
      const result = calculateNextTurn(state, 0, false, undefined, true);
      expect(result.historyEntry.type).toBe('fail');
    });
  });

  describe('classic turn summaries (calculateNextTurn with turnSummary)', () => {
    const summary = (overrides: Partial<TurnSummary> = {}): TurnSummary => ({
      cards: [{ card: '300', completed: true }],
      tuttoCount: 1,
      plusMinusScores: [],
      ended: 'banked',
      ...overrides,
    });

    it('takes the client-computed score verbatim and owns per-card counters', () => {
      // Chain: 300 bonus (tutto) → Kniffel (straight) → banked. The client
      // computed 300+dice+2000 = 2800; the engine must not add anything.
      const result = calculateNextTurn(
        makeState({ currentCard: 'Kniffel' }),
        2800, true,
        summary({
          cards: [{ card: '300', completed: true }, { card: 'Kniffel', completed: true }],
          tuttoCount: 2,
        }),
      );
      const alice = result.players[0];
      expect(alice.score).toBe(2800);
      expect(alice.timesKniffelCompleted).toBe(1);
      expect(alice.totalTurns).toBe(1);
      expect(alice.busts).toBe(0);
      expect(result.historyEntry.type).toBe('success');
      expect(result.historyEntry.card).toBe('300');           // first chain card
      expect(result.historyEntry.cards).toEqual(['300', 'Kniffel']);
      expect(result.historyEntry.score).toBe(2800);
      expect(result.previousTurnSummary).toMatchObject({ tuttoCount: 2, ended: 'banked' });
    });

    it('a null forfeits everything: score 0, one bust, per-card counters still recorded', () => {
      const result = calculateNextTurn(
        makeState({ currentCard: 'x2' }),
        0, false,
        summary({
          cards: [{ card: '600', completed: true }, { card: 'x2', completed: false }],
          ended: 'null',
        }),
      );
      const alice = result.players[0];
      expect(alice.score).toBe(0);
      expect(alice.busts).toBe(1);
      expect(alice.timesx2Received).toBe(1);
      // No per-card bust attribution in classic:
      expect(alice.x2Busts).toBe(0);
      expect(result.historyEntry.type).toBe('bust');
      expect(result.historyEntry.cards).toEqual(['600', 'x2']);
    });

    // Bug: server/turnTimers.ts reconstructs a chain-ending server timeout as
    // `ended: 'timeout'` specifically so applySummaryCounters does not charge
    // a bust (wasBust reads `ended === 'null'` only) — but the history entry's
    // type was still hardcoded from isSuccess alone ('bust' whenever it was
    // false), so the log printed "X busted on Y" for a turn no bust was ever
    // charged for.
    it('a chain-ending server timeout is a forfeit but not a bust (type timeout)', () => {
      const result = calculateNextTurn(
        makeState({ currentCard: '600' }),
        0, false,
        summary({
          cards: [{ card: '600', completed: false }],
          ended: 'timeout',
        }),
      );
      const alice = result.players[0];
      expect(alice.busts).toBe(0);
      expect(result.historyEntry.type).toBe('timeout');
      expect(result.previousTurnSummary?.ended).toBe('timeout');
    });

    it('a chain-ending Stop card is a forfeit (type bust), counted as skipped but not as a dice bust', () => {
      const result = calculateNextTurn(
        makeState({ currentCard: 'Stop' }),
        0, false,
        summary({
          cards: [{ card: '400', completed: true }, { card: 'Stop', completed: false }],
          ended: 'stopCard',
        }),
      );
      const alice = result.players[0];
      expect(alice.timesSkipped).toBe(1);
      expect(alice.busts).toBe(0);
      expect(result.historyEntry.type).toBe('bust');
      expect(result.previousTurnSummary?.ended).toBe('stopCard');
    });

    // Every case below turns on the same rule: the ±1000s are replayed in the
    // order the chain played them, and at each one the player counts as
    // holding what the chain had earned by that point (plusMinusScores). A
    // player in the lead deducts nobody, so the chain stops taking points the
    // moment it overtakes.
    const twoPlusMinus = (extra = {}) => summary({
      cards: [{ card: 'Plus_Minus', completed: true }, { card: 'Plus_Minus', completed: true }],
      tuttoCount: 2,
      plusMinusScores: [0, 1000],
      ...extra,
    });

    it('records a classic floor transition when a leader starts below zero', () => {
      const result = calculateNextTurn(
        makeState({
          players: [makePlayer('Alice', { score: -400 }), makePlayer('Bob', { score: -500 })],
          currentPlayerIndex: 1,
          currentCard: 'Plus_Minus',
        }),
        1000,
        true,
        summary({
          cards: [{ card: 'Plus_Minus', completed: true }],
          plusMinusScores: [0],
        }),
      );

      expect(result.players[0].score).toBe(0);
      expect(result.players[0].times1000PointsDeducted).toBe(1);
      expect(result.historyEntry.deductedPlayers).toEqual(['Alice']);
      expect(result.historyEntry.deductedAmounts).toEqual([-400]);
    });

    it('atomic Plus/Minus: the chain stops deducting once its own gains take the lead', () => {
      // Bob leads with 1500 and Alice banks two Plus/Minus cards. The first
      // takes Bob to 500 and puts Alice on 1000 — she leads from there, so the
      // second deducts nobody. Resolving both against her PRE-TURN 0 took 2000
      // off a player she had already overtaken.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 1500 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(state, 2000, true, twoPlusMinus());

      const [alice, bob] = result.players;
      expect(alice.score).toBe(2000);
      expect(alice.timesPlusMinusCompleted).toBe(2);
      expect(bob.score).toBe(500);
      expect(bob.times1000PointsDeducted).toBe(1);
      expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
      expect(result.previousLeaders).toEqual([expect.objectContaining({ name: 'Bob', score: 1500 })]);
      expect(result.previousTurnSummary?.deductedPlayers).toEqual(['Bob']);
    });

    it('atomic Plus/Minus: points from EARLIER cards in the chain count toward the lead too', () => {
      // Alice chains a 300 bonus (1800) and then a Plus/Minus. She is already
      // ahead of Bob's 1500 when it resolves, so nobody is deducted — the
      // whole point of carrying the running total rather than a bare count.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 1500 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(
        state, 2800, true,
        summary({
          cards: [{ card: '300', completed: true }, { card: 'Plus_Minus', completed: true }],
          tuttoCount: 2,
          plusMinusScores: [1800],
        }),
      );

      expect(result.players[0].score).toBe(2800);
      expect(result.players[1].score).toBe(1500);
      expect(result.players[1].times1000PointsDeducted).toBe(0);
      expect(result.historyEntry.deductedPlayers).toBeUndefined();
    });

    it('atomic Plus/Minus: keeps deducting while the chain is still behind', () => {
      // Bob is far enough ahead that two of the three successes still find
      // Alice trailing; the third does not.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 3000 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(
        state, 3000, true,
        summary({
          cards: Array.from({ length: 3 }, () => ({ card: 'Plus_Minus', completed: true })),
          tuttoCount: 3,
          plusMinusScores: [0, 1000, 2000],
        }),
      );

      expect(result.players[1].score).toBe(1000);       // 3000 → 2000 → 1000
      expect(result.players[1].times1000PointsDeducted).toBe(2);
      expect(result.previousTurnSummary?.deductedPlayers).toEqual(['Bob', 'Bob']);
    });

    it('atomic Plus/Minus: a deducted score never goes below zero', () => {
      // Official rule: "a player can never have less than 0 points".
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 900 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(
        state, 1000, true,
        summary({ cards: [{ card: 'Plus_Minus', completed: true }], plusMinusScores: [0] }),
      );

      expect(result.players[1].score).toBe(0);
      expect(result.players[1].times1000PointsDeducted).toBe(1);
    });

    // What the 0-floor actually took. The activity log renders these amounts
    // (summarizeDeductions); re-deriving them from PLUS_MINUS_SCORE told a
    // leader on 400 he had lost 1000 while his score dropped by 400.
    describe('atomic Plus/Minus: the recorded amount is what was removed', () => {
      const onePlusMinus = () => summary({
        cards: [{ card: 'Plus_Minus', completed: true }],
        plusMinusScores: [0],
      });

      it('records only what a clamped leader could actually pay', () => {
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob', { score: 400 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(0);
        expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
        expect(result.historyEntry.deductedAmounts).toEqual([400]);
        expect(result.previousTurnSummary?.deductedAmounts).toEqual([400]);
      });

      it('records the full 1000 when the floor never bit', () => {
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob', { score: 1500 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(500);
        expect(result.historyEntry.deductedAmounts).toEqual([1000]);
      });

      it('records one amount per tied co-leader, each clamped on their own score', () => {
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob', { score: 400 }), makePlayer('Carol', { score: 400 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.historyEntry.deductedPlayers).toEqual(['Bob', 'Carol']);
        expect(result.historyEntry.deductedAmounts).toEqual([400, 400]);
      });

      it('stays index-aligned with the names when one player is hit twice', () => {
        // The two lists are consumed in parallel, so a hit must never appear in
        // one and not the other — Bob pays 1000 twice before Alice overtakes.
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob', { score: 3000 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(
          state, 3000, true,
          summary({
            cards: Array.from({ length: 3 }, () => ({ card: 'Plus_Minus', completed: true })),
            tuttoCount: 3,
            plusMinusScores: [0, 1000, 2000],
          }),
        );

        expect(result.previousTurnSummary?.deductedPlayers).toEqual(['Bob', 'Bob']);
        expect(result.previousTurnSummary?.deductedAmounts).toEqual([1000, 1000]);
      });

      it('records no amounts at all when nobody was deducted', () => {
        const runnerUpScore = 2000;
        const state = makeState({
          players: [makePlayer('Alice', { score: 3000 }), makePlayer('Bob', { score: runnerUpScore })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        // The premise, asserted rather than assumed: the roller already led, so
        // the card deducted nobody. Without this the amount assertions below
        // hold for any turn at all — and `previousTurnSummary?.` reads
        // undefined straight through a summary that was never committed.
        expect(result.previousTurnSummary).not.toBeNull();
        expect(result.players[1].score).toBe(runnerUpScore);
        expect(result.players[1].times1000PointsDeducted).toBe(0);
        expect(result.historyEntry.deductedPlayers).toBeUndefined();
        expect(result.previousTurnSummary?.deductedPlayers).toBeUndefined();

        // No names, therefore no amounts — not even an empty list, which the
        // log would carry to every client as a field it has to reason about.
        expect(result.historyEntry.deductedAmounts).toBeUndefined();
        expect(result.previousTurnSummary?.deductedAmounts).toBeUndefined();
      });

      it('leaves the modernized path without amounts — it never clamps', () => {
        // No turnSummary: the house rules let a score go negative, so every hit
        // is the full 1000 and summarizeDeductions' fallback is the right read.
        const leaderScoreBefore = 400;
        const state = makeState({
          players: [makePlayer('Alice', { score: leaderScoreBefore }), makePlayer('Bob')],
          currentPlayerIndex: 1,
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 0, true);

        expect(result.players[0].score).toBe(leaderScoreBefore - PLUS_MINUS_SCORE);
        expect(result.historyEntry.deductedPlayers).toEqual(['Alice']);
        expect(result.historyEntry.deductedAmounts).toBeUndefined();
        // Absent is only CORRECT here because the fallback is the truth: what
        // the log will print must equal what the score actually lost. The
        // toBeUndefined() above says nothing about that on its own.
        expect(summarizeDeductions(result.historyEntry.deductedPlayers!, result.historyEntry.deductedAmounts))
          .toEqual([{ name: 'Alice', amount: leaderScoreBefore - result.players[0].score }]);
      });
    });

    // The runner-up trailing by LESS than 1000: the first deduction alone
    // hands them the lead, and a leader deducts nobody.
    it('atomic Plus/Minus: a second success deducts nobody once the first hands the runner-up the lead', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 2500 }), makePlayer('Bob', { score: 3000 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(state, 2000, true, twoPlusMinus());

      const [alice, bob] = result.players;
      expect(bob.score).toBe(2000);                    // 3000 − 1000, and no second hit
      expect(bob.times1000PointsDeducted).toBe(1);
      expect(alice.score).toBe(4500);                  // 2500 + 2 × 1000
      expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
      expect(result.previousTurnSummary?.deductedPlayers).toEqual(['Bob']);
    });

    // The exact boundary: drawing LEVEL with the leader does not save them.
    // Official rule — every tied leader is deducted; the roller is exempt only
    // from paying it themselves, not from imposing it on the others.
    it('atomic Plus/Minus: a co-leader is still deducted after the chain draws level', () => {
      const state = makeState({
        players: [makePlayer('Alice', { score: 1000 }), makePlayer('Bob', { score: 3000 })],
        currentCard: 'Plus_Minus',
      });
      const result = calculateNextTurn(state, 2000, true, twoPlusMinus());

      // 1st: Alice on 1000 trails 3000 → Bob to 2000. 2nd: Alice's 1000+1000
      // ties Bob's 2000, and a tied Bob pays anyway → 1000.
      expect(result.players[1].score).toBe(1000);
      expect(result.players[1].times1000PointsDeducted).toBe(2);
      expect(result.players[0].score).toBe(3000);       // 1000 + 2 × 1000, never self-deducted
    });

    // The rule the classic path implements and the modernized one deliberately
    // does not: leading TOGETHER with someone still fires the card, taking
    // 1000 off the co-leaders while the roller keeps theirs.
    describe('atomic Plus/Minus: the roller is exempt from paying, not from imposing', () => {
      const onePlusMinus = (scoreBefore = 0) => summary({
        cards: [{ card: 'Plus_Minus', completed: true }],
        plusMinusScores: [scoreBefore],
      });

      it('deducts the co-leader when the roller is one of two tied leaders', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000 }), makePlayer('Bob', { score: 2000 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(1000);      // Bob, the co-leader, pays
        expect(result.players[1].times1000PointsDeducted).toBe(1);
        expect(result.players[0].score).toBe(3000);      // Alice keeps hers, +1000
        expect(result.players[0].times1000PointsDeducted).toBe(0);
        expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
      });

      it('deducts every co-leader in a three-way tie, and nobody below them', () => {
        const state = makeState({
          players: [
            makePlayer('Alice', { score: 2000 }),
            makePlayer('Bob', { score: 2000 }),
            makePlayer('Carol', { score: 2000 }),
            makePlayer('Dave', { score: 1500 }),
          ],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(1000);
        expect(result.players[2].score).toBe(1000);
        expect(result.players[3].score).toBe(1500);      // not a leader, untouched
        expect(result.historyEntry.deductedPlayers).toEqual(['Bob', 'Carol']);
      });

      it('deducts nobody when the roller leads alone', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 3000 }), makePlayer('Bob', { score: 2000 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(2000);
        expect(result.players[1].times1000PointsDeducted).toBe(0);
        expect(result.previousLeaders).toBeNull();
        expect(result.historyEntry.deductedPlayers).toBeUndefined();
      });

      it('records nothing when the tied leaders are all still on zero', () => {
        // Before anyone has scored every player is tied on 0, so they are all
        // "leaders" — but the 0-floor means none of them actually loses a
        // point, and a score that never moved is not a deduction to report in
        // the history or count in the statistics.
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob'), makePlayer('Carol')],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[0].score).toBe(1000);
        expect(result.players[1].score).toBe(0);
        expect(result.players[2].score).toBe(0);
        expect(result.players[1].times1000PointsDeducted).toBe(0);
        expect(result.players[2].times1000PointsDeducted).toBe(0);
        expect(result.previousLeaders).toBeNull();
        expect(result.historyEntry.deductedPlayers).toBeUndefined();
      });

      it('still deducts a co-leader partially when that takes them to the floor', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 600 }), makePlayer('Bob', { score: 600 })],
          currentCard: 'Plus_Minus',
        });
        const result = calculateNextTurn(state, 1000, true, onePlusMinus());

        expect(result.players[1].score).toBe(0);         // 600 − 1000, floored
        expect(result.players[1].times1000PointsDeducted).toBe(1);
        expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
      });

      it('undoes a co-leader deduction back to the exact pre-turn score', () => {
        const state = makeState({
          players: [makePlayer('Alice', { score: 2000 }), makePlayer('Bob', { score: 2000 })],
          currentCard: 'Plus_Minus',
        });
        const played = calculateNextTurn(state, 1000, true, onePlusMinus());

        const undone = nonNull(calculateUndo(makeState({
          players: played.players,
          currentPlayerIndex: played.nextIndex,
          currentCard: played.drawnCard,
          round: played.nextRound,
          winningScore: 6000,
          cards: played.newDeck,
          initialCards: { '200': 5 },
          previousCard: played.previousCard,
          previousScore: played.previousScore,
          previousLeaders: played.previousLeaders,
          previousWasBust: played.previousWasBust,
          previousWasSuccess: played.previousWasSuccess,
          previousHighestTurnScore: played.previousHighestTurnScore,
          previousPlayerName: played.previousPlayerName,
          previousTurnSummary: played.previousTurnSummary,
        })));

        expect(undone.players[0].score).toBe(2000);
        expect(undone.players[1].score).toBe(2000);
        expect(undone.players[1].times1000PointsDeducted).toBe(0);
      });
    });

    it('atomic Plus/Minus: a forfeited chain never deducts, even with successes recorded', () => {
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 1500 })],
        currentCard: '200',
      });
      const result = calculateNextTurn(
        state, 0, false,
        summary({
          cards: [{ card: 'Plus_Minus', completed: true }, { card: '200', completed: false }],
          tuttoCount: 1,
          plusMinusScores: [0],
          ended: 'null',
        }),
      );
      expect(result.players[1].score).toBe(1500);
      expect(result.players[1].times1000PointsDeducted).toBe(0);
      expect(result.players[0].timesPlusMinusCompleted).toBe(1); // the card WAS completed
      expect(result.players[0].busts).toBe(1);
    });

    it('tracks the chain records: totalTuttos, mostCardsInTurn, highestForfeitedTurnScore', () => {
      const win = calculateNextTurn(
        makeState({ currentCard: 'x2' }), 1000, true,
        summary({ cards: [{ card: '300', completed: true }, { card: 'x2', completed: true }], tuttoCount: 2 }),
      );
      expect(win.players[0].totalTuttos).toBe(2);
      expect(win.players[0].mostCardsInTurn).toBe(2);
      expect(win.players[0].highestForfeitedTurnScore).toBeUndefined();

      const lost = calculateNextTurn(
        makeState({ currentCard: '200' }), 0, false,
        summary({ cards: [{ card: '200', completed: false }], tuttoCount: 1, ended: 'null', forfeitedScore: 850 }),
      );
      expect(lost.players[0].highestForfeitedTurnScore).toBe(850);
      expect(lost.previousTurnSummary?.prevHighestForfeitedTurnScore).toBeNull();
      expect(lost.previousTurnSummary?.prevMostCardsInTurn).toBeNull();
    });

    it('does not track per-card turn records (highest Feuerwerk/x2 turn) for classic turns', () => {
      const result = calculateNextTurn(
        makeState({ currentCard: 'Feuerwerk' }),
        900, true,
        summary({ cards: [{ card: 'Feuerwerk', completed: true }] }),
      );
      const alice = result.players[0];
      expect(alice.highestTurnScore).toBe(900);
      expect(alice.highestFeuerwerkTurnScore ?? 0).toBe(0);
      expect(alice.feuerwerkPointsScored).toBe(0);
      expect(alice.timesFeuerwerkReceived).toBe(1);
    });

    it('a Kleeblatt completed in a chain still wins the game instantly', () => {
      const result = calculateNextTurn(
        makeState({ currentCard: 'Kleeblatt' }),
        1200, true,
        summary({
          cards: [{ card: '300', completed: true }, { card: 'Kleeblatt', completed: true }],
          tuttoCount: 3,
        }),
      );
      expect(result.isGameOver).toBe(true);
      expect(result.players[0].timesKleeblattCompleted).toBe(1); // once, not twice
      expect(result.historyEntry.cards).toEqual(['300', 'Kleeblatt']);
    });

    it('a chain that ends on a Kleeblatt still applies its earlier Plus/Minus', () => {
      // The Kleeblatt win returns early, before the turn score is added — but
      // AFTER the deductions, which is the whole point. The activity log
      // reports only the win for such a turn, so this pins that the scores and
      // the counters underneath it are not what gets skipped.
      const state = makeState({
        players: [makePlayer('Alice'), makePlayer('Bob', { score: 4000 })],
        currentCard: 'Kleeblatt',
      });
      const result = calculateNextTurn(
        state, 1000, true,
        summary({
          cards: [{ card: 'Plus_Minus', completed: true }, { card: 'Kleeblatt', completed: true }],
          tuttoCount: 3,
          plusMinusScores: [0],
        }),
      );

      const [alice, bob] = result.players;
      expect(bob.score).toBe(3000);                       // 4000 − 1000, really applied
      expect(bob.times1000PointsDeducted).toBe(1);
      expect(alice.timesPlusMinusCompleted).toBe(1);
      // The win is set above the DEDUCTED field, not the pre-deduction one.
      expect(alice.score).toBe(6000);
      expect(result.isGameOver).toBe(true);
      // The entry carries the deduction even though HistoryLog renders only
      // the win for a Kleeblatt-ending chain — the data is there if that
      // message is ever widened.
      expect(result.historyEntry.deductedPlayers).toEqual(['Bob']);
      expect(result.previousTurnSummary?.deductedPlayers).toEqual(['Bob']);
    });

    describe('undo of a classic chain', () => {
      const playChain = () => {
        const state = makeState({
          players: [makePlayer('Alice'), makePlayer('Bob', { score: 1500 })],
          currentCard: 'Kniffel',
          cards: ['400', '500'],
        });
        const result = calculateNextTurn(
          state, 3600, true,
          summary({
            cards: [
              { card: 'Plus_Minus', completed: true },
              { card: '600', completed: true },
              { card: 'Kniffel', completed: true },
            ],
            tuttoCount: 3,
            plusMinusScores: [0],   // the chain opened on it
          }),
        );
        return { state, result };
      };

      const stateAfter = (result: NextTurnResult): CoreGameState => makeState({
        players: result.players,
        currentPlayerIndex: result.nextIndex,
        round: result.nextRound,
        currentCard: result.drawnCard,
        cards: result.newDeck,
        winningScore: 6000,
        initialCards: { '200': 5 },
        previousCard: result.previousCard,
        previousScore: result.previousScore,
        previousLeaders: result.previousLeaders,
        previousWasBust: result.previousWasBust,
        previousHighestTurnScore: result.previousHighestTurnScore,
        previousHighestFeuerwerkTurnScore: result.previousHighestFeuerwerkTurnScore,
        previousHighestX2TurnScore: result.previousHighestX2TurnScore,
        previousPlayerName: result.previousPlayerName,
        previousTurnSummary: result.previousTurnSummary,
        finished: false,
      });

      it('restores every chain card to the deck in replay order and reverses all counters', () => {
        const { result } = playChain();
        const undo = nonNull(calculateUndo(stateAfter(result)));
        expect(undo).not.toBeNull();
        // Replay order: first chain card re-dealt, remaining chain cards on
        // top of the deck, then the next player's card, then the rest.
        expect(undo.drawnCard).toBe('Plus_Minus');
        expect(undo.newDeck).toEqual(['600', 'Kniffel', result.drawnCard, ...result.newDeck]);

        const alice = undo.players[0];
        const bob = undo.players[1];
        expect(alice.score).toBe(0);
        expect(alice.totalTurns).toBe(0);
        expect(alice.timesKniffelCompleted).toBe(0);
        expect(alice.timesPlusMinusCompleted).toBe(0);
        expect(alice.totalTuttos).toBe(0);
        expect(alice.mostCardsInTurn).toBeUndefined();
        expect(bob.score).toBe(1500);
        expect(bob.times1000PointsDeducted).toBe(0);
      });

      it('a chain that ended on a drawn Stop card IS undoable, a bare Stop is not', () => {
        const chainedStop = calculateNextTurn(
          makeState({ currentCard: 'Stop' }),
          0, false,
          summary({ cards: [{ card: '400', completed: true }, { card: 'Stop', completed: false }], ended: 'stopCard' }),
        );
        const undoable = nonNull(calculateUndo(stateAfter(chainedStop)));
        expect(undoable).not.toBeNull();
        expect(undoable.players[0].timesSkipped).toBe(0);
        expect(undoable.drawnCard).toBe('400');

        const bareStop = calculateNextTurn(makeState({ currentCard: 'Stop' }), 0, false);
        expect(calculateUndo(stateAfter(bareStop))).toBeNull();
      });

      it('a forfeited chain undo reverses the bust counter', () => {
        const busted = calculateNextTurn(
          makeState({ currentCard: '200' }),
          0, false,
          summary({ cards: [{ card: '200', completed: false }], tuttoCount: 0, ended: 'null' }),
        );
        expect(busted.players[0].busts).toBe(1);
        const undo = nonNull(calculateUndo(stateAfter(busted)));
        expect(undo.players[0].busts).toBe(0);
      });

      // The four chains above all end on a completed card or a bonus, so the
      // failed-card arms of the two summary switches were at coverage count 0
      // in BOTH directions: the increments in calculateNextTurn and the
      // decrements in calculateUndo. These are the numbers Statistics renders
      // as lifetime records, and deleting any of them shipped green.
      //
      // Only the LAST card of a chain can fail — the chain ends there — so the
      // failing card is the parameter, played after a Feuerwerk and an x2 whose
      // own counters have no completed/failed split and so ride along for free.
      describe.each([
        ['Kniffel', 'timesKniffelFailed'],
        ['Plus_Minus', 'timesPlusMinusFailed'],
        ['Kleeblatt', 'timesKleeblattFailed'],
      ] as const)('a chain that fails on %s', (card, counter) => {
        const playFailedChain = () => calculateNextTurn(
          makeState({ currentCard: card }),
          0, false,
          summary({
            cards: [
              { card: 'Feuerwerk', completed: true },
              { card: 'x2', completed: true },
              { card, completed: false },
            ],
            tuttoCount: 2,
            ended: 'null',
          }),
        );

        it(`counts it as ${counter}, not as a completion`, () => {
          const alice = playFailedChain().players[0];

          expect(alice[counter]).toBe(1);
          expect(alice.timesFeuerwerkReceived).toBe(1);
          expect(alice.timesx2Received).toBe(1);
        });

        it('undoing puts every counter the chain touched back', () => {
          const played = playFailedChain();
          expect(played.players[0][counter]).toBe(1);

          const undo = nonNull(calculateUndo(stateAfter(played)));

          const alice = undo.players[0];
          expect(alice[counter], counter).toBe(0);
          expect(alice.timesFeuerwerkReceived).toBe(0);
          expect(alice.timesx2Received).toBe(0);
          expect(alice.busts, 'the forfeit itself is reversed too').toBe(0);
        });
      });

      it('a completed Kleeblatt is counted once, by the instant-win branch alone', () => {
        // The summary switch deliberately skips a completed Kleeblatt because
        // the win branch owns it. Without that skip it is counted twice.
        const won = calculateNextTurn(
          makeState({ currentCard: 'Kleeblatt' }),
          0, true,
          summary({ cards: [{ card: 'Kleeblatt', completed: true }], tuttoCount: 1 }),
        );

        expect(won.players[0].timesKleeblattCompleted).toBe(1);
        expect(won.players[0].timesKleeblattFailed).toBe(0);
      });
    });
  });
});
