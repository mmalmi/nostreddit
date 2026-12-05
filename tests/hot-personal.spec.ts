import { once } from 'node:events';
import { test, expect } from '@playwright/test';
import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools/pure';
import { WebSocket } from 'ws';
import { allowFixtureAuthors } from './helpers/graphPreferences';

async function publish(events: Event[]) {
  const socket = new WebSocket(process.env.NOSTREDDIT_TEST_RELAY_URL || 'ws://127.0.0.1:43164');
  try {
    await once(socket, 'open');
    for (const event of events) {
      const ack = once(socket, 'message');
      socket.send(JSON.stringify(['EVENT', event]));
      expect(JSON.parse(String((await ack)[0])).slice(0, 3)).toEqual(['OK', event.id, true]);
    }
  } finally {
    socket.close();
  }
}

test('local linear Hot learns from opened threads, persists compactly, toggles off, and resets', async ({ browser, baseURL }, info) => {
  const at = Math.floor(Date.now() / 1000);
  const topic = `hot-personal-${Date.now()}-${info.retry}`;
  const record = (key: Uint8Array, title: string, body: string, extraTags: string[][], time: number) =>
    finalizeEvent({
      kind: 1,
      content: `${title}\n\n${body}`,
      tags: [['subject', title], ['t', topic], ...extraTags],
      created_at: time,
    }, key);

  const woodAuthorA = generateSecretKey();
  const woodAuthorB = generateSecretKey();
  const woodSeed = [
    record(woodAuthorA, 'Hand-cut dovetail bench joinery', 'Walnut cabinet dovetails laid out with a marking gauge and sharp chisels.', [['t', 'woodworking']], at - 900),
    record(woodAuthorB, 'Restoring a vintage smoothing plane', 'Flattening the cast-iron sole and honing the high-carbon blade for fine shavings.', [['t', 'woodworking']], at - 860),
    record(woodAuthorA, 'Steam-bending white oak chair rails', 'Jig geometry and drying forms for bentwood furniture joinery.', [['t', 'woodworking']], at - 820),
  ];
  const woodUnseen = record(
    woodAuthorA,
    'Building a walnut chisel cabinet with dovetails',
    'Finishing hand-cut joinery with linseed oil and paste wax.',
    [['t', 'woodworking']],
    at - 780,
  );
  const spacePosts = [
    record(generateSecretKey(), 'Exoplanet transit light curve calibration', 'Reducing CCD drift across three clear nights of photometry.', [['t', 'astronomy']], at - 120),
    record(generateSecretKey(), 'Widefield Orion nebula stacking notes', 'Comparing hydrogen-alpha filters from a Bortle 4 site.', [['t', 'astronomy']], at - 180),
    record(generateSecretKey(), 'Collimating a fast Dobsonian reflector', 'Checking secondary mirror offset with a Cheshire eyepiece.', [['t', 'astronomy']], at - 240),
  ];
  await publish([...woodSeed, woodUnseen, ...spacePosts]);

  const context = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  try {
    await allowFixtureAuthors(context);
    await context.addInitScript(() => {
      const prefs = JSON.parse(localStorage.getItem('nostreddit.ui.hot') || '{}');
      localStorage.setItem('nostreddit.ui.hot', JSON.stringify({ ...prefs, connectionStrength: false }));
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const requests: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('request', req => requests.push(new URL(req.url()).pathname));

    // 1. Cold guest visit loads zero hot-linear chunk and zero MiniLM AI assets; newer astronomy post leads.
    await page.goto(`/t/${topic}`);
    const headlines = page.locator('[data-route-active="true"] article h2');
    await expect(headlines).toHaveCount(woodSeed.length + 1 + spacePosts.length);
    expect(requests.filter(p => /\/hot-linear-.*\.js$/.test(p))).toEqual([]);
    expect(requests.filter(p => p.includes('/assets/search/'))).toEqual([]);
    const baselineFirst = await headlines.first().textContent();
    expect(baselineFirst).toBe('Exoplanet transit light curve calibration');

    // 2. Open 3 woodworking discussions (triggers lazy load of hot-linear and activates prior stage).
    for (const seed of woodSeed) {
      const title = seed.tags.find(t => t[0] === 'subject')![1];
      await page.locator('[data-route-active="true"] article h2 a', { hasText: title }).click();
      await expect(page.locator('[data-route-active="true"] article.detail h2')).toHaveText(title);
      await page.locator('[data-route-active="true"] a.back-link').first().click();
      await expect(headlines).toHaveCount(woodSeed.length + 1 + spacePosts.length);
    }

    // Confirm hot-linear loaded on demand, while MiniLM AI was never touched.
    expect(requests.filter(p => /\/hot-linear-.*\.js$/.test(p)).length).toBeGreaterThanOrEqual(1);
    expect(requests.filter(p => p.includes('/assets/search/'))).toEqual([]);

    // 3. Apply updated ranking via Show updated posts (or Refresh Hot) and verify unseen woodworking discussion rises to #1.
    const showUpdated = page.getByRole('button', { name: 'Show updated posts', exact: true });
    const refreshHot = page.getByRole('button', { name: 'Refresh Hot', exact: true });
    if (await showUpdated.isVisible()) await showUpdated.click();
    else await refreshHot.click();
    await expect(headlines.first()).toHaveText('Building a walnut chisel cabinet with dovetails');

    // 4. Verify compact localStorage persistence and reload continuity.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('nostreddit.hotLinear.v1')?.length ?? 0)).toBeGreaterThan(0);
    const storedBytes = await page.evaluate(() => localStorage.getItem('nostreddit.hotLinear.v1')?.length ?? 0);
    expect(storedBytes).toBeLessThan(8_000);

    await page.reload();
    await expect(headlines.first()).toHaveText('Building a walnut chisel cabinet with dovetails');

    // 5. Inspect Settings -> Feeds controls at desktop and mobile viewports.
    await page.goto('/settings/feeds');
    const personalToggle = page.getByLabel('Learn from your activity', { exact: true });
    const resetButton = page.getByRole('button', { name: 'Reset learned taste', exact: true });
    await expect(personalToggle).toBeChecked();
    await expect(resetButton).toBeVisible();
    await expect(page.locator('.hot-settings [role="status"]')).toContainText('Using local taste from 3 discussions');
    await page.locator('.hot-settings').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('hot-personal-settings-desktop.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('.hot-settings').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('hot-personal-settings-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });

    // 6. Disabling Learn from your activity restores baseline Hot order immediately.
    await personalToggle.uncheck();
    await page.goto(`/t/${topic}`);
    await expect(headlines.first()).toHaveText(baselineFirst!);

    // 7. Re-enable and reset learned taste clears localStorage and status cleanly.
    await page.goto('/settings/feeds');
    await personalToggle.check();
    await resetButton.click();
    await expect(resetButton).toHaveCount(0);
    await expect(page.locator('.hot-settings [role="status"]')).toContainText('Never leaves this device.');
    expect(await page.evaluate(() => localStorage.getItem('nostreddit.hotLinear.v1'))).toBeNull();

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
