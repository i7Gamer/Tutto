import { randomUUID } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { JOIN_LANDED_TIMEOUT_MS, joinOnlineRoom, submitOnlineJoin } from './helpers';

async function leaveLobby(page: Page) {
  await page.getByRole('button', { name: 'Leave Room' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByPlaceholder('e.g. 1234')).toBeVisible();
}

test('taking over a room keeps its rules live without replacing my next table', async ({ page, browser }) => {
  // Five ordered joins across two contexts, including a fresh app load.
  test.setTimeout(90000);
  const joined = { timeout: JOIN_LANDED_TIMEOUT_MS };
  const other = await browser.newPage();
  try {
    // Pick a non-default setup on this device, then join someone else's room.
    await joinOnlineRoom(page, randomUUID(), 'Alice');
    const classic = page.getByLabel('Classic', { exact: true });
    const enforce = page.getByLabel('Enforce dice mode');
    await classic.click();
    await page.getByLabel('Physical Dice').click();
    await enforce.check();
    await leaveLobby(page);

    const room = randomUUID();
    await joinOnlineRoom(other, room, 'Bob');
    await expect(other.getByLabel('Modernized', { exact: true })).toBeChecked(joined);
    await submitOnlineJoin(page, room, 'Alice');
    await expect(page.getByText('Rules: Modernized (set by host)')).toBeVisible(joined);
    await leaveLobby(other);

    // Bob's settings still govern this table. Change only the score as host.
    await expect(page.getByLabel('Modernized', { exact: true })).toBeChecked();
    await expect(enforce).not.toBeChecked();
    const advanced = page.getByRole('button', { name: 'Show Advanced Options' });
    await advanced.click();
    const score = page.getByLabel(/Winning Score/i);
    await score.fill('8500');
    await score.press('Enter');
    await leaveLobby(page);

    const nextRoom = randomUUID();
    await joinOnlineRoom(page, nextRoom, 'Alice');
    await expect(classic).toBeChecked(joined);
    await expect(enforce).toBeChecked();
    await expect(page.getByLabel('Physical Dice')).toBeChecked();
    await advanced.click();
    await expect(score).toHaveValue('8500');

    // Verify the new room on the server too, not just a local form value.
    await submitOnlineJoin(other, nextRoom, 'Bob');
    await expect(other.getByText('Rules: Classic (set by host)')).toBeVisible(joined);
    await expect(other.getByText('Dice Mode: Physical Dice (set by host)')).toBeVisible();
    await other.getByRole('button', { name: 'Show Advanced Options' }).click();
    await expect(other.getByText('8500', { exact: true })).toBeVisible();
  } finally {
    await other.close();
  }
});
