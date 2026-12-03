import { test, expect } from '@playwright/test';

// Route synthetic stats in the page, not through the installed app's worker.
test.use({ serviceWorkers: 'block' });

test('card outcome counts stay paired or span the last row on mobile in English and German', async ({ page }) => {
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
    // Ordinary four-metric rows stay paired. A one-metric Stop row should
    // center its total across both columns, not leave an empty cell beside it.
    const total = row.getByText(language === 'en' ? 'Total' : 'Gesamt', { exact: true }).locator('..');
    // One layout snapshot: the row animates into view, so comparing two
    // separate boundingBox() calls can otherwise compare different frames.
    expect(await total.evaluate(el => {
      const a = el.getBoundingClientRect();
      const b = el.nextElementSibling!.getBoundingClientRect();
      return a.top === b.top && a.right <= b.left;
    })).toBe(true);
    const stop = page.getByText('Stop', { exact: true }).locator('../..');
    const single = stop.getByText(language === 'en' ? 'Total' : 'Gesamt', { exact: true }).locator('..');
    expect(await single.evaluate(el => el.clientWidth)).toBe(await single.locator('..').evaluate(el => el.clientWidth));
  }

  await page.setViewportSize({ width: 1024, height: 768 });
  const metrics = row.getByText('Gewonnen', { exact: true }).locator('../..');
  expect(await metrics.evaluate(el => {
    const cells = Array.from(el.children, child => child.getBoundingClientRect());
    return cells.every((cell, i) => cell.top === cells[0].top && (i === 0 || cells[i - 1].right <= cell.left));
  })).toBe(true);
});
