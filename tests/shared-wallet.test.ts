import assert from 'node:assert/strict';
import test from 'node:test';
import { isDefaultSharedWalletOrigin } from '@iris/wallet';
import { automaticZapFeeLimit, getSharedWalletEmbedUrl } from '../src/lib/shared-wallet.ts';

test('nostreddit enables shared wallet only on *.iris.to origins and formats embed URL with theme', () => {
  assert.equal(isDefaultSharedWalletOrigin('https://nostreddit.iris.to'), true);
  assert.equal(isDefaultSharedWalletOrigin('http://localhost:5173'), false);
  assert.equal(isDefaultSharedWalletOrigin('htree://npub1test/nostreddit-site'), false);

  assert.equal(getSharedWalletEmbedUrl('dark'), 'https://wallet.iris.to/embed.html?theme=dark');
  assert.equal(getSharedWalletEmbedUrl('light'), 'https://wallet.iris.to/embed.html?theme=light');
  assert.equal(automaticZapFeeLimit(21), 3);
  assert.equal(automaticZapFeeLimit(500), 10);
});
