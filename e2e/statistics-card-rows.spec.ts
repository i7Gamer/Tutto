import { test, expect } from '@playwright/test';

// Route synthetic stats in the page, not through the installed app's worker.
test.use({ serviceWorkers: 'block' });

test('card outcome counts remain visible on small screens in English and German', async ({ page }) => {
  await page.route(url => url.pathname === '/api/stats/device', route => route.fulfill({ json: {
    gamesPlayed: 4, feuerwerkReceived: 10, feuerwerkBusts: 3, feuerwerkPointsScored: 1000,
  } }));
  await page.setViewportSize({ width: 320, height: 812 });
  await page.goto('/');
  await page.getByRole('button', { name: 'View Statistics' }).click();
  const row = page.getByText('Feuerwerk', { exact: true }).locator('../..');
  for (const language of ['en', 'de']) {
    if (language === 'de') await page.getByLabel('Switch to German').click();
    for (const [caption, value] of [[language === 'en' ? 'Won' : 'Gewonnen', '7'], [language === 'en' ? 'Busts' : 'Nieten', '3']]) {
      const metric = row.getByText(caption, { exact: true }).locator('..');
      await expect(metric.getByText(value, { exact: true })).toBeVisible();
    }
    expect(await row.evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(await row.evaluate(el => el.clientWidth));
  }
});
