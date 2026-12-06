import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applySharedLoginFlag,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  type SharedLoginStorage,
} from '@iris/identity/sharedLogin';
import { getSharedLoginBackupUrl, getSharedLoginOrigin } from '../src/lib/sharedLogin';

function makeStorage(): SharedLoginStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

test('shared login is enabled by default on nostreddit.iris.to and off elsewhere', () => {
  const storage = makeStorage();
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'https://nostreddit.iris.to' }), true);
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'http://localhost:5173' }), false);
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'http://127.0.0.1:5173' }), false);
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'https://nostreddit.hashtree.cc' }), false);
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'https://example.com' }), false);

  const optedOut = applySharedLoginFlag({
    href: 'https://nostreddit.iris.to/?irisLogin=0',
    storage,
    stripParam: false,
  });
  assert.equal(optedOut.enabled, false);
  assert.equal(isSharedLoginEnabledCore(storage, { origin: 'https://nostreddit.iris.to' }), false);

  const localStorageMap = makeStorage();
  const optedIn = applySharedLoginFlag({
    href: 'http://localhost:5173/?irisLogin=1',
    storage: localStorageMap,
    stripParam: false,
  });
  assert.equal(optedIn.enabled, true);
  assert.equal(isSharedLoginEnabledCore(localStorageMap, { origin: 'http://localhost:5173' }), true);
});

test('backup URL targets login.iris.to', () => {
  assert.equal(getSharedLoginOrigin(), 'https://login.iris.to');
  assert.equal(
    getSharedLoginBackupUrl('npub1example', getSharedLoginOrigin()),
    'https://login.iris.to/#backup=npub1example',
  );
});
