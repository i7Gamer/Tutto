import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { joinOnlineRoomPair, ROLLING_DECK } from './helpers';

const summary = (page: Page) => page.getByRole('region', { name: 'Reconnected' });
const restore = async (page: Page) => {
  await page.reload();
  await page.getByRole('button', { name: /Yes, Reconnect/i }).click();
  await expect(summary(page)).toBeVisible({ timeout: 15000 });
};

test('only the rejoined player sees the current turn and their banked score', async ({ browser }, testInfo) => {
  test.setTimeout(60000);
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true });
  try {
    const alice = await desktop.newPage();
    const bob = await phone.newPage();
    await alice.addInitScript(initialCards => {
      localStorage.setItem('tutto_online_config', JSON.stringify({
        initialCards, ruleset: 'classic', enforcedDiceMode: 'physical', randomOrder: false, turnDuration: 0,
      }));
    }, ROLLING_DECK);
    await joinOnlineRoomPair({ page: alice, name: 'Alice' }, { page: bob, name: 'Bob' }, randomUUID());
    await expect(alice.getByText('Bob').first()).toBeVisible({ timeout: 15000 });
    await alice.getByRole('button', { name: /Start Game!/i }).click();
    await alice.locator('#score-input').fill('1250');
    await expect(summary(alice)).toHaveCount(0);
    await alice.getByRole('button', { name: 'Next Turn' }).click();
    await expect(bob.locator('#score-input')).toBeVisible();
    await expect(summary(bob)).toHaveCount(0);

    await restore(alice);
    await expect(summary(alice)).toContainText('Bob’s turn');
    await expect(summary(alice)).toContainText('Your confirmed score: 1,250');
    await expect(summary(alice)).toContainText('Wait for your turn.');
    await expect(summary(bob)).toHaveCount(0);
    await alice.evaluate(() => window.scrollTo(0, 0));
    await testInfo.attach('Waiting player', { body: await alice.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
    await summary(alice).getByRole('button', { name: 'Dismiss reconnect summary' }).press('Enter');
    await expect(summary(alice)).toHaveCount(0);

    await restore(bob);
    await expect(summary(bob)).toContainText("It's your turn");
    await expect(summary(bob)).toContainText('Your confirmed score: 0');
    await expect(summary(bob)).toContainText('Enter your score.');
    await expect(summary(alice)).toHaveCount(0);
    await expect(bob.locator('#score-input')).toBeVisible();
    const card = summary(bob);
    expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await testInfo.attach('Current player', { body: await bob.screenshot({ fullPage: true, animations: 'disabled' }), contentType: 'image/png' });
    await card.getByRole('button', { name: 'Dismiss reconnect summary' }).tap();
    await expect(card).toHaveCount(0);

    // Players can also carry on without dismissing it. A real game action,
    // not a second acknowledgement, moves the turn and retires the card.
    await restore(bob);
    await bob.locator('#score-input').fill('1500');
    await expect(card).toContainText('Your confirmed score: 0');
    await bob.getByRole('button', { name: 'Next Turn' }).click();
    await expect(alice.locator('#score-input')).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(summary(alice)).toHaveCount(0);
  } finally {
    await Promise.all([desktop.close(), phone.close()]);
  }
});
