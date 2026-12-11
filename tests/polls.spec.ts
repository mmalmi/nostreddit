import { expect, test } from '@playwright/test';
import { allowFixtureAuthors } from './helpers/graphPreferences';

test.beforeEach(async ({ context }) => {
  await allowFixtureAuthors(context);
});

test('creates a NIP-88 poll, votes on it, and renders results without overflow', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/t/photography');
  await expect(page.getByRole('heading', { name: 't/photography', exact: true })).toBeVisible();

  await page.getByRole('main').getByRole('button', { name: 'Create a post', exact: true }).first().click();
  await page.getByRole('button', { name: 'Create profile', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Create post', exact: true });
  await editor.getByRole('tab', { name: 'Poll', exact: true }).click();
  await editor.getByLabel('Question', { exact: true }).fill('Best lens for street photography?');
  await editor.getByLabel('Poll option 1', { exact: true }).fill('35mm');
  await editor.getByLabel('Poll option 2', { exact: true }).fill('50mm');
  await editor.getByRole('button', { name: 'Publish post', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Best lens for street photography?', exact: true })).toBeVisible();
  const poll = page.getByTestId('post-poll').first();
  await expect(poll).toBeVisible();
  await expect(poll.getByRole('button', { name: '35mm', exact: true })).toBeVisible();
  await poll.getByRole('button', { name: '35mm', exact: true }).click();

  await expect(poll).toContainText('100%');
  await expect(poll).toContainText('1 vote');
  await expect(poll.getByRole('button', { name: 'Change vote', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('poll-voted.png') });
});
