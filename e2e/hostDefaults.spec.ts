import { randomUUID } from 'node:crypto';
import { test, expect, type Locator, type Page } from '@playwright/test';
import { JOIN_LANDED_TIMEOUT_MS, joinOnlineRoom, submitOnlineJoin } from './helpers';

async function leaveLobby(page: Page) {
  await page.getByRole('button', { name: 'Leave Room' }).click();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByPlaceholder('e.g. 1234')).toBeVisible();
}

async function commitNumber(input: Locator, value: string) {
  await input.fill(value);
  await input.press('Enter');
}

test('taking over a room keeps its rules live without replacing my next table', async ({ page, browser }) => {
  // Six ordered joins across two contexts, including a fresh app load.
  test.setTimeout(90000);
  const joined = { timeout: JOIN_LANDED_TIMEOUT_MS };
  const other = await browser.newPage();
  try {
    // Pick a non-default setup on this device, then join someone else's room.
    await joinOnlineRoom(page, randomUUID(), 'Alice');
    const classic = page.getByLabel('Classic', { exact: true });
    const enforce = page.getByLabel('Enforce dice mode');
    const advanced = page.getByRole('button', { name: 'Show Advanced Options' });
    const turn = page.getByLabel('Turn Timer (s)');
    const kick = page.getByLabel('Kick Timer (s)');
    const twos = page.getByLabel('200', { exact: true });
    const threes = page.getByLabel('300', { exact: true });
    await classic.click();
    await page.getByLabel('Physical Dice').click();
    await enforce.check();
    await advanced.click();
    await commitNumber(turn, '45');
    await commitNumber(kick, '90');
    await commitNumber(twos, '9');
    await page.getByRole('button', { name: 'Hide Advanced Options' }).click();
    await leaveLobby(page);

    const room = randomUUID();
    await joinOnlineRoom(other, room, 'Bob');
    await expect(other.getByLabel('Modernized', { exact: true })).toBeChecked(joined);
    await submitOnlineJoin(page, room, 'Alice');
    await expect(page.getByText('Rules: Modernized (set by host)')).toBeVisible(joined);
    await leaveLobby(other);

    // Have Bob rejoin as a guest so his screen shows what the server accepted.
    await expect(page.getByLabel('Modernized', { exact: true })).toBeChecked();
    await expect(enforce).not.toBeChecked();
    await submitOnlineJoin(other, room, 'Bob');
    await expect(other.getByText('Rules: Modernized (set by host)')).toBeVisible(joined);
    await other.getByRole('button', { name: 'Show Advanced Options' }).click();

    // Selecting the active mode again must not load Alice's usual settings
    // into this room or send them to Bob with the next score edit.
    await page.getByRole('button', { name: 'Online Play', pressed: true }).click();
    await advanced.click();
    const score = page.getByLabel(/Winning Score/i);
    await commitNumber(score, '8500');
    await expect(other.getByText('8500', { exact: true })).toBeVisible();
    await expect(other.getByText('Rules: Modernized (set by host)')).toBeVisible();
    await expect(other.getByLabel('Digital Dice')).toBeChecked();
    await expect(other.getByText('120', { exact: true })).toBeVisible();
    await expect(other.getByText('60', { exact: true })).toBeVisible();
    await expect(other.getByText('200: 5', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Modernized', { exact: true })).toBeChecked();
    await expect(enforce).not.toBeChecked();
    await expect(turn).toHaveValue('120');
    await expect(kick).toHaveValue('60');
    await expect(twos).toHaveValue('5');
    await commitNumber(threes, '7');
    await expect(other.getByText('300: 7', { exact: true })).toBeVisible();
    await leaveLobby(other);
    await leaveLobby(page);

    const nextRoom = randomUUID();
    await joinOnlineRoom(page, nextRoom, 'Alice');
    await expect(classic).toBeChecked(joined);
    await expect(enforce).toBeChecked();
    await expect(page.getByLabel('Physical Dice')).toBeChecked();
    await advanced.click();
    await expect(score).toHaveValue('8500');
    await expect(turn).toHaveValue('45');
    await expect(kick).toHaveValue('90');
    await expect(twos).toHaveValue('9');
    await expect(threes).toHaveValue('7');

    // Verify the new room on the server too, not just a local form value.
    await joinOnlineRoom(other, nextRoom, 'Bob');
    await expect(other.getByText('Rules: Classic (set by host)')).toBeVisible(joined);
    await expect(other.getByText('Dice Mode: Physical Dice (set by host)')).toBeVisible();
    await other.getByRole('button', { name: 'Show Advanced Options' }).click();
    await expect(other.getByText('8500', { exact: true })).toBeVisible();
    await expect(other.getByText('200: 9', { exact: true })).toBeVisible();
    await expect(other.getByText('300: 7', { exact: true })).toBeVisible();
  } finally {
    await other.close();
  }
});
