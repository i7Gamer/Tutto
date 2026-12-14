import { test, expect, type TestInfo } from '@playwright/test';
import { joinOnlineRoomPair, openOnlineJoinForm, ROLLING_DECK, submitOnlineJoin } from './helpers';
import { randomUUID } from 'node:crypto';
import { io } from 'socket.io-client';
import { ONLINE_PROTOCOL_VERSION } from '../src/utils/onlineProtocol';
import type { PublicTestState } from '../server/onlineTestClient';
import type { OnlineGameAction, PushStateAck } from '../src/types';

// These tests create their own contexts, outside Playwright's page fixture.
// A worker shares its browser across tests; leaked rooms keep rendering and
// collecting traces while later tests run.
test.beforeEach(async ({ browser }) => {
  expect(browser.contexts(), 'the previous test left browser contexts open').toHaveLength(0);
});

test.afterEach(async ({ browser }) => {
  await Promise.all(browser.contexts().map(context => context.close()));
});

// Every browser project (chromium/firefox/webkit) runs against the SAME
// spawned server, and a room's player names stay reserved for the whole
// reconnect timeout after a context closes — so a fixed room id makes the
// second browser's join collide with the first browser's ghost players.
// Unique ids per project/worker/run keep the tests isolated.
const uniqueRoomId = (label: string, testInfo: TestInfo) =>
  `E2E-${label}-${testInfo.project.name}-w${testInfo.workerIndex}-${Date.now()}`;

test.describe('Tutto Online Ghost Lobbies', () => {
  test('host reconnects and retains status without breaking lobby', async ({ browser }, testInfo) => {
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();

    const roomId = uniqueRoomId('ROOM1', testInfo);

    // 1. Host creates the room, 2. the guest joins it: both pages load side
    // by side, only the two submits are ordered (see the helper).
    await joinOnlineRoomPair({ page: pageA, name: 'AliceHost' }, { page: pageB, name: 'BobGuest' }, roomId);

    // Verify room joined
    await expect(pageA.getByText('AliceHost').first()).toBeVisible({ timeout: 15000 });
    await expect(pageA.getByText(/Room: /i)).toBeVisible({ timeout: 15000 });

    await expect(pageA.getByText('BobGuest').first()).toBeVisible();
    await expect(pageB.getByText('AliceHost').first()).toBeVisible();

    // 3. Host reloads page
    await pageA.reload();
    
    // Verify guest still sees host (ghost lobby fix)
    await expect(pageB.getByText('AliceHost').first()).toBeVisible();
    
    // 4. Host reconnects via session restore popup (reload triggers it from sessionStorage)
    await pageA.getByRole('button', { name: /Yes, Reconnect/i }).click();

    // 5. Verify host regains "Start Game!" button
    const startGameBtn = pageA.getByRole('button', { name: /Start Game!/i });
    await expect(startGameBtn).toBeVisible();
  });

  test('non-host players can push game state', async ({ browser }, testInfo) => {
    test.setTimeout(90000);

    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();

    const roomId = uniqueRoomId('ROOM2', testInfo);

    await joinOnlineRoomPair({ page: pageA, name: 'AliceHost' }, { page: pageB, name: 'BobGuest' }, roomId);

    await expect(pageA.getByText('BobGuest').first()).toBeVisible({ timeout: 15000 });

    // 3. Switch to digital dice mode so the Roll Dice button is rendered.
    // diceMode is a per-client localStorage preference, never sent through
    // pushState, so each page must toggle it independently — Alice's choice
    // has no effect on Bob's client.
    await pageA.getByLabel(/Digital Dice/i).click();
    await pageB.getByLabel(/Digital Dice/i).click();

    // 4. Make the game deterministic via the host's lobby controls:
    //    - Bob seated FIRST, so his turn begins with the game itself. The old
    //      version left the order random and leaned on a real 10s server turn
    //      timer to force Alice's idle first turn over — a wall-clock
    //      dependency that flaked on a loaded CI worker (the 20s wait lost
    //      the race on 2026-08-21, run 32460487606).
    //    - a bonus-cards-only deck (all special cards at 0), so no Stop card
    //      can swallow Bob's turn.
    await pageA.getByRole('button', { name: /Show Advanced Options/i }).click();
    for (const card of ['Kleeblatt', 'Feuerwerk', 'Stop', 'Kniffel', 'Plus/Minus', 'x2']) {
      const cardInput = pageA.getByLabel(card, { exact: true });
      await cardInput.fill('0');
      await cardInput.press('Enter');
    }

    // Seat Bob first. The reorder commits after a short press-release
    // debounce, so wait for the host's roster to actually show the new order
    // — the accepted reorder is already in the room before the start action
    // fires, so the server starts from that authoritative order.
    await pageA.getByRole('button', { name: 'Move up: BobGuest' }).click();
    await expect(pageA.locator('.player-name').first()).toContainText('BobGuest');
    // The determinism above RESTS on reorderPlayers flipping randomOrder off
    // (gameSlice.reorderPlayers) — if that coupling ever loosens, fail here
    // with a readable reason instead of silently going back to a coin flip.
    await expect(pageA.getByRole('switch', { name: /Random Order/i }))
      .toHaveAttribute('aria-checked', 'false');

    // Start Game
    await pageA.getByRole('button', { name: /Start Game!/i }).click();
    await expect(pageA.getByText(/Current Player/i).first()).toBeVisible();

    // 5. Bob is seated first with random order off, so his turn begins with
    //    the game itself — his own Roll Dice button is the authoritative
    //    signal, and only broadcast latency separates it from the start
    //    click. The generous timeout is slack, not a timer dependency.
    const bobRollBtn = pageB.getByRole('button', { name: /Roll Dice/i });
    await expect(bobRollBtn).toBeVisible({ timeout: 20000 });

    // 6. Bob (non-host) rolls — opening the panel auto-rolls once its entrance
    //    animation finishes (no manual "Roll 6 Dice" button anymore), and
    //    DiceGame pushes his live turn snapshot through pushState as the
    //    active player.
    await bobRollBtn.click();

    // 7. The push must round-trip through the server to Alice: her spectator
    //    view renders Bob's live turn (name + dice) only from the broadcast
    //    liveTurnState a non-host pushed.
    await expect(pageA.getByText(/BobGuest is currently playing/i)).toBeVisible({ timeout: 10000 });
  });
});

/**
 * The one browser-level test that actually PLAYS a classic turn. Everything
 * else stops at the lobby: the ruleset radio, and the guest's badge following
 * the host's choice. So the mid-turn chain draw — the app's only mid-turn deck
 * move, and the reason the server restarts a turn timer without the player
 * changing — was never exercised through a real browser and a real socket at
 * all. It is also the one flow that is a genuine ROUND TRIP now: the card is
 * dealt by the server (server/deckAuthority.ts), so nothing short of a real
 * socket exercises it end to end.
 *
 * With real dice the player declares their own Tutto by drawing the next card,
 * so this reaches the chain on a click rather than on a roll no test can force.
 * A digital chain needs a genuine six-dice Tutto, which nothing here can make
 * happen; the deck mutation and the push it triggers are the same either way.
 */
test.describe('Online classic chain', () => {
  // Comfortably longer than the few seconds spent below, so the draw always
  // lands inside the turn it is meant to extend, even on a slow machine that
  // is also running a second worker's tests (playwright.config.ts).
  const TURN_TIMER_S = 60;
  // How far the countdown must have run down before the draw: a restart back up
  // is only evidence of one if the timer had visibly left where it started.
  const TICKED_DOWN_TO_S = TURN_TIMER_S - 2;
  // Zeroed for the same reason the digital test zeroes them, plus one: a drawn
  // Stop forfeits the whole classic turn instead of continuing the chain, and a
  // Feuerwerk/Kleeblatt multiplier would stretch the very timer this measures.
  const CARDS_THAT_ARE_NOT_A_PLAIN_TURN = ['Kleeblatt', 'Feuerwerk', 'Stop', 'Kniffel', 'Plus/Minus', 'x2'];
  // How long a single read of the timer tile may take. Scoreboard renders the
  // tile only while turnTimeRemaining != null, so if it never appears an
  // unbounded textContent() would sit on Playwright's 30s default action
  // timeout — longer than the polls below are allowed to run in total, which
  // reports the failure late and as a bare xpath timeout instead of the poll's
  // own message. Short enough that several reads still fit in a poll's budget.
  const TIMER_READ_TIMEOUT_MS = 2000;

  test('drawing the next card mid-chain restarts the turn for the spectator too', async ({ browser }, testInfo) => {
    test.setTimeout(90000);

    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();

    const roomId = uniqueRoomId('CLASSIC', testInfo);

    await joinOnlineRoomPair({ page: pageA, name: 'AliceHost' }, { page: pageB, name: 'BobGuest' }, roomId);
    await expect(pageA.getByText('BobGuest').first()).toBeVisible({ timeout: 15000 });

    // Classic rules — the host's call, and the only ruleset with a chain to
    // advance. Confirmed on the guest's badge before starting: the ruleset is
    // frozen at kickoff, so a game started before the sync landed would be a
    // modernized one wearing this test's name.
    await pageA.getByLabel('Classic', { exact: true }).click();
    await expect(pageB.getByText(/Rules: Classic \(set by host\)/)).toBeVisible({ timeout: 10000 });

    // Physical dice on both pages: diceMode is a per-client preference that
    // never travels through pushState (see the digital-dice test above). The
    // guest — seated first below — is the one who will hold the turn.
    await pageA.getByLabel(/Physical Dice/i).click();
    await pageB.getByLabel(/Physical Dice/i).click();
    // Asserted, not assumed: the draw button below exists only for a physical
    // classic turn, and a radio click that did not take would otherwise
    // surface 20 s later as "no draw button", indistinguishable from a deal
    // that never came.
    await expect(pageA.getByLabel(/Physical Dice/i)).toBeChecked();
    await expect(pageB.getByLabel(/Physical Dice/i)).toBeChecked();

    await pageA.getByRole('button', { name: /Show Advanced Options/i }).click();
    const turnTimerInput = pageA.getByLabel(/Turn Timer/i);
    await turnTimerInput.fill(String(TURN_TIMER_S));
    await turnTimerInput.press('Enter');
    for (const card of CARDS_THAT_ARE_NOT_A_PLAIN_TURN) {
      const cardInput = pageA.getByLabel(card, { exact: true });
      await cardInput.fill('0');
      await cardInput.press('Enter');
    }

    // Seat Bob first — reorderPlayers switches random order off as part of
    // the same action — so the roles below are fixed instead of a coin flip
    // to re-derive after start (same deflake as the push-state test above).
    await pageA.getByRole('button', { name: 'Move up: BobGuest' }).click();
    await expect(pageA.locator('.player-name').first()).toContainText('BobGuest');

    await pageA.getByRole('button', { name: /Start Game!/i }).click();
    // BOTH pages must reach the game before anything times a countdown. The
    // 2026-08-21 flake (run 32485161908) was 20 seconds of a spectator timer
    // that never existed — indistinguishable, as written then, from a
    // spectator page still sitting in the lobby.
    await expect(pageA.getByText(/Current Player/i).first()).toBeVisible();
    await expect(pageB.getByText(/Current Player/i).first()).toBeVisible({ timeout: 15000 });
    // Same reason as the radio check above: a first turn that went to the
    // host (a lost reorder, a random start) would also read as a missing
    // draw button. The tile's label and value are siblings, and the value
    // reads plain "You" on the guest's own page (the host's name when it is
    // the host's turn).
    await expect(
      pageB.getByText('Current Player', { exact: true }).locator('xpath=following-sibling::div[1]'),
      'the guest does not hold the first turn',
    ).toContainText('You');

    // Fixed roles: the guest holds the turn and draws; the host spectates.
    // (A NON-host pushing the deck change is also the stronger direction of
    // this test's claim.)
    //
    // The score input first: it and the draw button share the physical-turn
    // block, so "input there, button missing" points at the draw button's own
    // gate (ruleset, dice mode, a Feuerwerk) while "no input either" points at
    // the block's (whose turn, a Stop, the card still flipping). One missing
    // button used to report both the same way.
    await expect(pageB.locator('#score-input'), "the guest's physical-turn controls never rendered")
      .toBeVisible({ timeout: 20000 });
    const drawButton = pageB.getByTestId('physical-draw-next-card');
    await expect(drawButton, 'the physical-turn block rendered without its draw button').toBeVisible({ timeout: 20000 });
    const spectatorPage = pageA;

    // The spectator's own view of the active player's turn timer: the label and
    // its value are siblings in the Scoreboard tile.
    const spectatorTimer = spectatorPage.getByText('Turn Timer', { exact: true })
      .locator('xpath=following-sibling::div[1]');
    // A missed read is reported as "no number yet" rather than thrown: a poll
    // callback that throws is not retried (expect.poll awaits it outside its
    // own try), so the throw would end the poll on the first miss instead of
    // letting it wait out the deadline it was given and fail with its message.
    const spectatorSeconds = async () => {
      try {
        return parseInt(await spectatorTimer.textContent({ timeout: TIMER_READ_TIMEOUT_MS }) ?? '', 10);
      } catch {
        return NaN; // no timer tile on screen at this instant — poll again
      }
    };

    // The tile must EXIST before its value is timed — a tile that never
    // appears (turnTimeRemaining never synced to the spectator) and a
    // countdown that never moves are different bugs, and the old NaN-for-20s
    // poll reported both with the same message.
    await expect(
      spectatorPage.getByText('Turn Timer', { exact: true }),
      "the spectator never rendered a turn-timer tile at all",
    ).toBeVisible({ timeout: 15000 });

    await expect.poll(spectatorSeconds, {
      timeout: 20000,
      message: "the spectator's turn timer never counted down",
    }).toBeLessThanOrEqual(TICKED_DOWN_TO_S);

    const score = pageB.locator('#score-input');
    await drawButton.click();
    await expect(pageB.getByText('Enter the running total before drawing another card.')).toBeVisible();
    await expect(score).toHaveValue('');
    await score.fill('150'); // Every enabled card has a bonus of at least 200.
    await drawButton.click();
    await expect(pageB.getByText(/Enter a running total of at least \d+ before drawing\./)).toBeVisible();
    await expect(score).toHaveValue('150');
    expect(await spectatorSeconds()).toBeLessThanOrEqual(TICKED_DOWN_TO_S);

    await score.fill('1000'); // Enough for any opening bonus card in this fixture.
    // The mid-chain draw. drawCardMidTurn asks the SERVER for the card — the
    // deck is not the client's to draw from, or the next card would be
    // readable at the moment the player decides whether to risk the chain on
    // it — and the drawCard handler deals it, restarting the deadline for the
    // fresh card as it does (see socketGameStateHandlers).
    await drawButton.click();

    // What the spectator sees of a chain advancing: the countdown jumps back
    // up under the same player. Nothing else in a turn moves it backwards.
    await expect.poll(spectatorSeconds, {
      timeout: 15000,
      message: 'the mid-chain draw never reached the spectator as a restarted turn',
    }).toBeGreaterThan(TICKED_DOWN_TO_S);

    // ...and the turn did not simply pass on: the chain continued, with the
    // same player still holding it and able to draw again.
    await expect(drawButton).toBeVisible();
  });

  test('a departing earlier seat does not discard the active physical turn', async ({ browser, baseURL }, testInfo) => {
    if (!baseURL) throw new Error('This test needs the disposable Playwright server');
    const firstBank = 1000;
    const chainTotal = 1700;
    const chainLengthAfterDraw = 2;
    const hostName = 'CarolHost';
    const earlierName = 'AliceGuest';
    const activeName = 'BobGuest';
    const seatOrder = [earlierName, activeName, hostName];
    const roomId = `CD-${testInfo.workerIndex}-${Date.now().toString(36)}`.toUpperCase();

    // Only the active player needs a renderer. Setup and the earlier seat's
    // leave go through the real Socket.IO protocol rather than unrelated
    // animated controls in background WebKit pages.
    const peer = () => io(baseURL, { reconnection: false, auth: { protocolVersion: ONLINE_PROTOCOL_VERSION } });
    const host = peer();
    const earlier = peer();
    const watchState = (socket: typeof host, matches: (state: PublicTestState) => boolean = () => true) =>
      new Promise<PublicTestState>(resolve => {
        const receive = (state: PublicTestState) => {
          if (!matches(state)) return;
          socket.off('gameState', receive);
          resolve(state);
        };
        socket.on('gameState', receive);
        socket.emit('requestState', { roomId });
      });
    const joinPeer = async (socket: typeof host, name: string, initialConfig?: Record<string, unknown>) => {
      const ack = await socket.emitWithAck('joinRoom', { roomId, name, deviceId: randomUUID(), initialConfig });
      expect(ack, `could not join ${name}: ${JSON.stringify(ack)}`).toMatchObject({ success: true });
    };
    try {
      const active = await (await browser.newContext({ reducedMotion: 'reduce' })).newPage();
      await active.addInitScript(() => localStorage.setItem('tutto_diceMode', 'physical'));
      await Promise.all([
        openOnlineJoinForm(active),
        (async () => {
          await joinPeer(host, hostName, { ruleset: 'classic', turnDuration: 0, initialCards: ROLLING_DECK });
          await joinPeer(earlier, earlierName);
        })(),
      ]);
      await submitOnlineJoin(active, roomId, activeName);
      await watchState(host, state => state.players?.some(player => player.name === activeName) === true);
      host.emit('reorderPlayers', { roomId, newPlayers: seatOrder.map(name => ({ name })) });
      await watchState(host, state =>
        state.randomOrder === false && state.players?.map(player => player.name).join() === seatOrder.join(),
      );

      const pushOnce = async (socket: typeof host, action: OnlineGameAction) => {
        const { gameplayToken: base } = await watchState(socket);
        const ack: PushStateAck = await socket.emitWithAck('pushState', { roomId, base, mutationId: randomUUID(), action, newState: {} });
        expect(ack, `server did not accept ${action.type}`).toMatchObject({ ok: true });
      };

      await pushOnce(host, { type: 'start' });
      const first = await watchState(earlier, state => state.status === 'playing');
      expect(first.players?.[first.currentPlayerIndex ?? -1]?.name).toBe(earlierName);
      const card = first.currentCard;
      if (!card) throw new Error('The server did not deal the earlier seat a card');
      await pushOnce(earlier, {
        type: 'commit', score: firstBank, success: true,
        summary: {
          cards: [{ card, completed: false }],
          outcomes: [{ card, scoreBefore: 0, scoreAfter: firstBank, tuttos: 0 }],
          tuttoCount: 0, plusMinusScores: [], ended: 'banked',
        },
      });

      const score = active.locator('#score-input');
      await score.fill(String(firstBank));
      await active.getByTestId('physical-draw-next-card').press('Enter');
      // The browser journal is written only after the server accepts the draw.
      await expect.poll(() => active.evaluate(() =>
        JSON.parse(localStorage.getItem('tutto_physical_turn_state') ?? 'null')?.cards.length,
      )).toBe(chainLengthAfterDraw);
      await score.fill(String(chainTotal));

      earlier.emit('leaveRoom');
      await expect(active.getByText(earlierName, { exact: true })).toHaveCount(0);
      await expect(score).toHaveValue(String(chainTotal));
      await score.press('Enter');

      // A truncated one-card summary is refused by the real server. Require
      // both the authoritative commit and the active browser's acknowledgement,
      // not an exiting control's frame-dependent DOM removal.
      const committed = await watchState(host, state =>
        state.players?.[state.currentPlayerIndex ?? -1]?.name === hostName,
      );
      expect(committed.players?.find(player => player.name === activeName)?.score).toBe(chainTotal);
      await expect(active.getByText('Current Player', { exact: true }).locator('xpath=following-sibling::div[1]')).toContainText(hostName);
      await expect.poll(() => active.evaluate(() => localStorage.getItem('tutto_physical_turn_state'))).toBeNull();
    } finally {
      earlier.disconnect();
      host.disconnect();
    }
  });
});

test.describe('Online lobby ruleset', () => {
  test('the host picks the rules; the guest gets a read-only badge that follows', async ({ browser }, testInfo) => {
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();

    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();

    const roomId = uniqueRoomId('RULES', testInfo);

    // Host creates the room and sees the editable selector; the guest's join
    // is already submitted by the time the host's page is checked.
    await joinOnlineRoomPair({ page: pageA, name: 'AliceHost' }, { page: pageB, name: 'BobGuest' }, roomId);
    await expect(pageA.getByText(/Room: /i)).toBeVisible({ timeout: 15000 });
    await expect(pageA.getByLabel('Modernized', { exact: true })).toBeChecked();

    // The guest joins and gets the always-visible read-only badge instead of
    // the radios — the rules are the host's call.
    await expect(pageB.getByText('AliceHost').first()).toBeVisible({ timeout: 15000 });

    await expect(pageB.getByText(/Rules: Modernized \(set by host\)/)).toBeVisible();
    await expect(pageB.getByLabel('Modernized', { exact: true })).toHaveCount(0);

    // A host flip must reach the guest's badge through the config sync.
    await pageA.getByLabel('Classic', { exact: true }).click();
    await expect(pageB.getByText(/Rules: Classic \(set by host\)/)).toBeVisible({ timeout: 10000 });
  });
});
