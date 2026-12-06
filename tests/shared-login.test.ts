import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'svelte/store';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nsecEncode, npubEncode } from 'nostr-tools/nip19';
import {
  applySharedLoginFlag,
  createSharedLoginAppHelper,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  SharedLoginUnavailableError,
  type SharedLoginAccount,
  type SharedLoginClient,
  type SharedLoginSession,
  type SharedLoginStorage,
} from '@iris/identity/sharedLogin';
import {
  getSharedLoginBackupUrl,
  getSharedLoginOrigin,
  setSharedLoginForTests,
} from '../src/lib/sharedLogin';
import {
  account,
  importAccount,
  signInBunker,
  signInExtension,
  signInShared,
  signOut,
  start,
} from '../src/lib/network';
import { createBunkerSigner } from './helpers/bunkerSigner';

function makeStorage(): SharedLoginStorage & { map: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    map: data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

function makeFakeClient(initial: {
  accounts?: SharedLoginAccount[];
  status?: 'active' | 'signed_out';
  activePubkey?: string | null;
  updatedAt?: number;
  unavailable?: boolean;
}) {
  const accounts: SharedLoginAccount[] = [...(initial.accounts ?? [])];
  let status: 'active' | 'signed_out' = initial.status ?? (accounts.length ? 'active' : 'signed_out');
  let activePubkey: string | null = initial.activePubkey ?? (status === 'active' ? accounts.at(-1)?.pubkey ?? null : null);
  let updatedAt = initial.updatedAt ?? 1000;
  let unavailable = initial.unavailable ?? false;
  const calls: string[] = [];

  const failIfUnavailable = () => {
    if (unavailable) throw new SharedLoginUnavailableError('Bridge unavailable');
  };

  const buildSession = (): SharedLoginSession => ({
    status,
    activeAccount: status === 'active' ? accounts.find((a) => a.pubkey === activePubkey) ?? accounts.at(-1) ?? null : null,
    accounts: [...accounts],
    updatedAt,
  });

  const client = {
    async getSession() {
      calls.push('getSession');
      failIfUnavailable();
      return buildSession();
    },
    async listAccounts() {
      calls.push('listAccounts');
      failIfUnavailable();
      return [...accounts];
    },
    async getPublicKey(pubkey?: string) {
      calls.push(`getPublicKey:${pubkey ?? ''}`);
      failIfUnavailable();
      return pubkey ?? activePubkey ?? accounts.at(-1)!.pubkey;
    },
    async createAccount(opts?: { name?: string }) {
      calls.push('createAccount');
      failIfUnavailable();
      const pubkey = getPublicKey(generateSecretKey());
      const entry: SharedLoginAccount = { pubkey, npub: npubEncode(pubkey), method: 'nsec', name: opts?.name, createdAt: Date.now() };
      accounts.push(entry);
      status = 'active';
      activePubkey = pubkey;
      updatedAt += 100;
      return entry;
    },
    async importNsec(secret: string, opts?: { name?: string }) {
      calls.push('importNsec');
      failIfUnavailable();
      const pubkey = secret.startsWith('nsec1')
        ? getPublicKey((await import('nostr-tools/nip19')).decode(secret).data as Uint8Array)
        : getPublicKey(Uint8Array.from(Buffer.from(secret, 'hex')));
      const entry: SharedLoginAccount = { pubkey, npub: npubEncode(pubkey), method: 'nsec', name: opts?.name, createdAt: Date.now() };
      accounts.push(entry);
      status = 'active';
      activePubkey = pubkey;
      updatedAt += 100;
      return entry;
    },
    async importRemoteSignerSession(session: { pubkey: string; connection: string; clientKey: string }, opts?: { name?: string }) {
      calls.push(`importRemoteSignerSession:${session.pubkey}`);
      failIfUnavailable();
      const entry: SharedLoginAccount = { pubkey: session.pubkey, npub: npubEncode(session.pubkey), method: 'nip46', name: opts?.name, createdAt: Date.now() };
      accounts.push(entry);
      status = 'active';
      activePubkey = session.pubkey;
      updatedAt += 100;
      return entry;
    },
    async registerExtensionAccount(input: { pubkey: string; name?: string }) {
      calls.push(`registerExtensionAccount:${input.pubkey}`);
      failIfUnavailable();
      const entry: SharedLoginAccount = { pubkey: input.pubkey, npub: npubEncode(input.pubkey), method: 'extension', name: input.name, createdAt: Date.now() };
      accounts.push(entry);
      status = 'active';
      activePubkey = input.pubkey;
      updatedAt += 100;
      return entry;
    },
    async signOut() {
      calls.push('signOut');
      failIfUnavailable();
      status = 'signed_out';
      activePubkey = null;
      updatedAt += 100;
      return buildSession();
    },
    destroy() {
      calls.push('destroy');
    },
  } as unknown as SharedLoginClient;

  return {
    client,
    calls,
    setState(next: { status?: 'active' | 'signed_out'; activePubkey?: string | null; updatedAt?: number; unavailable?: boolean }) {
      if (next.status !== undefined) status = next.status;
      if (next.activePubkey !== undefined) activePubkey = next.activePubkey;
      if (next.updatedAt !== undefined) updatedAt = next.updatedAt;
      if (next.unavailable !== undefined) unavailable = next.unavailable;
    },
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

test('shared login delegates nsec, extension, bunker, switch, sign-out and startup resolution', async () => {
  const storage = makeStorage();
  const fake = makeFakeClient({});
  const helper = createSharedLoginAppHelper({
    defaultEnabled: true,
    storage,
    createClient: () => fake.client,
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(new EventTarget(), { visibilityState: 'visible', hidden: true }),
  });
  class MockWorker {
    postMessage() {}
    terminate() {}
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: MockWorker });

  setSharedLoginForTests(helper);
  try {
    // 1. nsec import stores in shared login, never raw nsec in app localStorage
    const sk = generateSecretKey();
    const pubkey = getPublicKey(sk);
    await importAccount(nsecEncode(sk));
    assert.deepEqual(get(account), { pubkey, method: 'shared' });
    assert.equal(storage.map.has('nostreddit.account.v1'), false);
    assert.ok(fake.calls.includes('importNsec'));

    // 2. extension sign-in registers with shared login
    const extPubkey = getPublicKey(generateSecretKey());
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: Object.assign(new EventTarget(), {
        location: { href: 'https://nostreddit.iris.to/' },
        nostr: {
          getPublicKey: async () => extPubkey,
          signEvent: async () => { throw new Error('unused'); },
        },
      }),
    });
    await signInExtension();
    assert.deepEqual(get(account), { pubkey: extPubkey, method: 'shared' });
    assert.ok(fake.calls.includes(`registerExtensionAccount:${extPubkey}`));

    // 3. bunker sign-in requests full shared-login permissions and imports session
    const signer = await createBunkerSigner();
    try {
      const controller = new AbortController();
      await signInBunker(signer.link, controller.signal, () => {});
      assert.equal(signer.requests[0]?.method, 'connect');
      assert.equal(signer.requests[0]?.params[2], SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS);
      assert.deepEqual(get(account), { pubkey: signer.pubkey, method: 'shared' });
      assert.ok(fake.calls.includes(`importRemoteSignerSession:${signer.pubkey}`));
    } finally {
      await signer.close();
    }

    // 4. switching to another shared account persists per-app selection
    await signInShared(pubkey);
    assert.deepEqual(get(account), { pubkey, method: 'shared' });
    assert.deepEqual(helper.readSelection(), { kind: 'shared', pubkey });

    // 5. sign-out propagates to login.iris.to
    signOut();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(get(account), null);
    assert.deepEqual(helper.readSelection(), { kind: 'signed_out' });
    assert.ok(fake.calls.includes('signOut'));

    // 6. startup re-login when another app activates a newer shared session
    fake.setState({ status: 'active', activePubkey: pubkey, updatedAt: Date.now() + 5_000 });
    const stop = start();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(get(account), { pubkey, method: 'shared' });
    stop();

    // 7. startup global sign-out clears active shared account
    fake.setState({ status: 'signed_out', activePubkey: null, updatedAt: Date.now() + 10_000 });
    const stop2 = start();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(get(account), null);
    stop2();

    // 8. fallback to local storage when shared login bridge is unavailable
    fake.setState({ unavailable: true });
    await importAccount(nsecEncode(sk));
    assert.deepEqual(get(account), { pubkey, method: 'local' });
    assert.equal(storage.map.has('nostreddit.account.v1'), true);
    signOut();
  } finally {
    setSharedLoginForTests(null);
  }
});
