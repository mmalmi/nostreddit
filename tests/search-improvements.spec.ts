import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { WebSocket } from 'ws';
import { allowFixtureAuthors } from './helpers/graphPreferences';

const tag = 'search-upgrades-fixture';
const aliceKey = generateSecretKey();
const bobKey = generateSecretKey();
let alicePubkey = '';
let relayPort = 43164;

async function publish(event: ReturnType<typeof finalizeEvent>) {
  const ws = new WebSocket('ws://127.0.0.1:' + relayPort);
  try {
    await once(ws, 'open');
    const ack = once(ws, 'message');
    ws.send(JSON.stringify(['EVENT', event]));
    expect(JSON.parse(String((await ack)[0])).slice(0, 3)).toEqual(['OK', event.id, true]);
  } finally {
    ws.close();
  }
}

test.beforeAll(async ({ baseURL }) => {
  relayPort = Number(new URL(baseURL!).port) + 1;
  const now = Math.floor(Date.now() / 1000);
  const aliceMeta = finalizeEvent({
    kind: 0, created_at: now - 30,
    content: JSON.stringify({ name: 'Alice Espresso', nip05: 'alice@example.test' }),
    tags: [],
  }, aliceKey);
  alicePubkey = aliceMeta.pubkey;
  const bobMeta = finalizeEvent({
    kind: 0, created_at: now - 30,
    content: JSON.stringify({ name: 'Bob Spam' }),
    tags: [],
  }, bobKey);
  const fixtures = [
    aliceMeta,
    bobMeta,
    finalizeEvent({
      kind: 1, created_at: now - 1800,
      content: 'Morning café portraits guide\n\nManual lens setup for espresso bars https://example.test/guide',
      tags: [['subject', 'Morning café portraits guide'], ['t', tag]],
    }, aliceKey),
    finalizeEvent({
      kind: 1, created_at: now - 1200,
      content: 'Morning café portraits spam\n\nClick giveaway spam link',
      tags: [['subject', 'Morning café portraits spam'], ['t', tag]],
    }, bobKey),
    finalizeEvent({
      kind: 1, created_at: now - 20 * 86400,
      content: 'Morning café portraits archive\n\nNotes from three weeks ago.',
      tags: [['subject', 'Morning café portraits archive'], ['t', tag]],
    }, aliceKey),
    finalizeEvent({
      kind: 1, created_at: now - 600,
      content: '#cafefixture #cafefixture #cafefixture',
      tags: [['t', 'cafefixture'], ['t', tag]],
    }, bobKey),
  ];
  for (const event of fixtures) await publish(event);
});

test.beforeEach(async ({ context }) => {
  await allowFixtureAuthors(context);
  await context.addInitScript(() => localStorage.setItem('nostreddit.ui.relatedSearch', 'false'));
});

test('structured operators, time range, page title and NIP-05 lookup work on desktop and mobile', async ({ page }, testInfo) => {
  await page.goto(`/search?q=${encodeURIComponent('"morning cafe" portrait -spam')}&t=${tag}`);
  const active = page.locator('[data-route-active="true"]');
  await expect(page).toHaveTitle(`"morning cafe" portrait -spam · t/${tag} · Nostreddit`);
  await expect(active.getByRole('heading', { name: 'Morning café portraits guide', exact: true })).toBeVisible();
  await expect(active.getByRole('heading', { name: 'Morning café portraits archive', exact: true })).toBeVisible();
  await expect(active.getByRole('heading', { name: 'Morning café portraits spam', exact: true })).toHaveCount(0);

  await active.getByRole('combobox', { name: 'Time range' }).selectOption('7d');
  await expect(active.getByRole('heading', { name: 'Morning café portraits guide', exact: true })).toBeVisible();
  await expect(active.getByRole('heading', { name: 'Morning café portraits archive', exact: true })).toHaveCount(0);

  await page.screenshot({ path: testInfo.outputPath('search-operators-desktop.png') });

  // Author filter + media/link operator
  const input = active.getByRole('textbox', { name: 'Search Nostreddit' });
  await input.fill('from:alice has:link cafe');
  await input.press('Enter');
  await expect(active.getByRole('heading', { name: 'Morning café portraits guide', exact: true })).toBeVisible();
  await expect(active.locator('.feed-list article')).toHaveCount(1);

  // NIP-05 lookup resolves to a direct profile link without breaking mobile layout
  await page.route('https://example.test/.well-known/nostr.json?name=alice', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ names: { alice: alicePubkey } }),
    });
  });
  await page.goto('/search?q=' + encodeURIComponent('alice@example.test'));
  const activeNip05 = page.locator('[data-route-active="true"]');
  await expect(page).toHaveTitle('alice@example.test · Search · Nostreddit');
  const profileLink = activeNip05.locator('.search-profile');
  await expect(profileLink).toBeVisible();
  await expect(profileLink).toContainText('alice@example.test');
  await expect(profileLink).toHaveAttribute('href', `/u/${npubEncode(alicePubkey)}`);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('search-nip05-mobile.png') });
  await profileLink.click();
  await expect(page).toHaveURL(new RegExp(`/u/${npubEncode(alicePubkey)}$`));
});

test('visible search results stay pinned when a better match arrives until applied', async ({ page }, testInfo) => {
  const unique = String(Date.now());
  const token = 'stablesearchtoken' + unique;
  const seedTopic = 'stableseed' + unique;
  const now = Math.floor(Date.now() / 1000);
  // Seed one lower-scoring match in a dedicated topic so we can load it into the
  // local cache first, and one exact-title match in another topic so it streams
  // in from the search relay after the cached result is already pinned on screen.
  await publish(finalizeEvent({
    kind: 1, created_at: now - 120,
    content: `Initial note mentioning ${token} in the body.`,
    tags: [['subject', 'Initial body match'], ['t', seedTopic]],
  }, bobKey));
  await publish(finalizeEvent({
    kind: 1, created_at: now - 10,
    content: `${token}\n\nExact title match from search relay.`,
    tags: [['subject', token], ['t', tag]],
  }, aliceKey));

  await page.goto('/t/' + seedTopic);
  await expect(page.getByRole('heading', { name: 'Initial body match', exact: true })).toBeVisible();

  const header = page.locator('[data-route-active="true"]').getByRole('search');
  await header.getByRole('button', { name: `Remove t/${seedTopic} from search` }).click();
  const input = header.getByRole('textbox', { name: 'Search Nostreddit' });
  await input.fill(token);
  await input.press('Enter');

  const active = page.locator('[data-route-active="true"]');
  const headings = active.locator('.feed-list article h2');
  await expect(headings).toHaveCount(2);
  // Cached card stays pinned first while the higher-scoring relay hit appends below.
  await expect(headings.nth(0)).toHaveText('Initial body match');
  await expect(headings.nth(1)).toHaveText(token);

  const updateButton = active.getByRole('button', { name: 'Show updated results' });
  await expect(updateButton).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('search-pinned-update.png') });
  await updateButton.click();
  await expect(headings.nth(0)).toHaveText(token);
  await expect(updateButton).toHaveCount(0);
});
