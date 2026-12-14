import { test, expect } from '@playwright/test';
import { rollUntilSelectable, seedLocalDeck, startLocalGame } from './helpers';

// Observe the page's requests, not a worker install or an existing precache.
test.use({ serviceWorkers: 'block' });

test('a slow card font blocks neither the lobby nor the first roll', async ({ page }) => {
  const font = /^https:\/\/fonts\.googleapis\.com\/css2\?family=Fredoka/;
  let requested = 0;
  let playing = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(font, async route => {
    requested++;
    // A regression to a render-blocking @import should fail on the request
    // count, not hang page.goto waiting for a release that can never come.
    if (playing) await pending;
    await route.fulfill({ contentType: 'text/css', body: '.tutto-card { --font-test:loaded; }' });
  });

  await seedLocalDeck(page, { '200': 5 });
  await page.goto('/');
  await expect(page.getByPlaceholder(/Player name/i)).toBeVisible();
  expect(requested).toBe(0);

  playing = true;
  try {
    await startLocalGame(page);
    await expect.poll(() => requested).toBe(1);
    await expect(page.getByRole('img', { name: '200 Bonus' })).toBeVisible();
    await rollUntilSelectable(page);
    await expect(page.getByRole('dialog', { name: /Dice Game/i })).toBeVisible();
  } finally {
    release();
  }
  // A late response is still applied. The test never contacts the font host.
  await expect(page.locator('.tutto-card').first()).toHaveCSS('--font-test', 'loaded');
});
