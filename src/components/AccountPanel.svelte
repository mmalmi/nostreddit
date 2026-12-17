<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { npubEncode } from 'nostr-tools/nip19';
  import { profileUrl } from '../lib/profile-url';
  import {
    account,
    profiles,
    signInExtension,
    signInBunker,
    signInShared,
    listSharedAccounts,
    getSavedLocalAccount,
    switchToLocalAccount,
    removeLocalAccount,
    removeSharedAccount,
    createProfile,
    importAccount,
    signOut,
    saveProfile,
    type SavedLocalAccount,
  } from '../lib/network';
  import { getSharedLoginBackupUrl, getSharedLoginOrigin, isSharedLoginEnabled, type SharedLoginAccount } from '../lib/sharedLogin';
  import { displayName } from '../lib/ui';
  import Icon from './Icon.svelte';
  import Mark from './Mark.svelte';

  export let onclose: () => void;
  export let notify: (s: string) => void;
  export let signOutProfileId: string | null = null;

  const first = ['Amber', 'Mossy', 'Quiet', 'Silver', 'Velvet', 'Golden', 'Copper', 'Sunny', 'Lunar', 'Gentle', 'Brisk', 'Curious'];
  const last = ['Finch', 'Fern', 'Otter', 'Heron', 'Comet', 'Wren', 'Badger', 'Robin', 'Clover', 'Moth', 'Fox', 'Sparrow'];
  function suggest(previous = '') {
    const i = Math.floor(Math.random() * first.length * last.length);
    function nameAt(n: number) {
      return first[Math.floor(n / last.length)] + ' ' + last[n % last.length];
    }
    return nameAt(i) === previous ? nameAt((i + 1) % (first.length * last.length)) : nameAt(i);
  }

  interface SwitchableAccount {
    id: string;
    kind: 'shared' | 'local';
    pubkey: string;
    name: string;
    badge: string;
    current: boolean;
  }

  let nameInput: HTMLInputElement | undefined;
  let sharedAccounts: SharedLoginAccount[] = [];
  let savedLocal: SavedLocalAccount | null = null;
  let mounted = true;
  let hasExtension = typeof window !== 'undefined' && Boolean((window as Window & { nostr?: unknown }).nostr);

  async function refreshAccounts() {
    hasExtension = typeof window !== 'undefined' && Boolean((window as Window & { nostr?: unknown }).nostr);
    savedLocal = getSavedLocalAccount();
    if (!isSharedLoginEnabled()) {
      sharedAccounts = [];
      return;
    }
    const items = await listSharedAccounts();
    if (mounted) sharedAccounts = items;
  }

  onMount(() => {
    if (!$account && nameInput?.closest('dialog')?.open) { nameInput.focus(); nameInput.select(); }
    void refreshAccounts();
  });

  let confirmingSignOut = signOutProfileId;
  let confirmingRemove: SwitchableAccount | null = null;
  let addingProfile = false;
  let mode: 'new' | 'existing' | 'retry-name' = 'new';
  let name = suggest(), secret = '', error = '', busy = false;
  let bunker = '', showBunker = false, authUrl = '';
  let connection: AbortController | undefined;
  function cancelBunker() { connection?.abort(); connection = undefined; authUrl = ''; busy = false; }
  onDestroy(() => { mounted = false; cancelBunker(); });

  $: availableAccounts = (() => {
    const list: SwitchableAccount[] = [];
    for (const shared of sharedAccounts) {
      list.push({
        id: `shared:${shared.pubkey}`,
        kind: 'shared',
        pubkey: shared.pubkey,
        name: shared.name?.trim() || displayName(shared.pubkey, $profiles[shared.pubkey]),
        badge: 'Iris Login',
        current: $account?.method === 'shared' && $account.pubkey === shared.pubkey,
      });
    }
    if (savedLocal) {
      list.push({
        id: `local:${savedLocal.pubkey}`,
        kind: 'local',
        pubkey: savedLocal.pubkey,
        name: displayName(savedLocal.pubkey, $profiles[savedLocal.pubkey]),
        badge: 'Local',
        current: Boolean($account && $account.method !== 'shared' && $account.pubkey === savedLocal.pubkey),
      });
    }
    return list;
  })();

  $: otherAccounts = availableAccounts.filter((item) => !item.current);

  function switchMode(next: typeof mode) {
    mode = next;
    error = '';
    secret = '';
    bunker = ''; showBunker = false; authUrl = '';
  }
  function changeName(value: string) {
    if (/nsec1[0-9a-z]+/i.test(value)) {
      switchMode('existing');
      if (/^nsec1[0-9a-z]+$/i.test(value.trim())) secret = value.trim();
      return;
    }
    name = value;
  }
  function pasteName(event: ClipboardEvent) {
    const pasted = event.clipboardData?.getData('text')?.trim();
    if (pasted && /nsec1[0-9a-z]+/i.test(pasted)) {
      event.preventDefault();
      changeName(pasted);
    }
  }
  async function submit(method: 'extension' | 'new' | 'import' | 'bunker' | 'shared' | 'local', targetPubkey?: string) {
    if (busy) return;
    busy = true;
    error = '';
    const attempt = method === 'bunker' ? (connection = new AbortController()) : undefined;
    try {
      if (method === 'new') await createProfile(name);
      else if (method === 'extension') await signInExtension();
      else if (method === 'bunker') await signInBunker(bunker, attempt!.signal, url => authUrl = url);
      else if (method === 'shared') await signInShared(targetPubkey);
      else if (method === 'local') {
        const ok = await switchToLocalAccount(targetPubkey);
        if (!ok) throw new Error('Saved local profile is no longer available.');
      } else await importAccount(secret.trim());
      secret = ''; bunker = ''; authUrl = '';
      addingProfile = false;
      confirmingRemove = null;
      notify(method === 'new' ? 'Profile created' : 'Signed in');
      onclose();
    } catch (e) {
      if (attempt?.signal.aborted) return;
      if (method === 'new' && $account) {
        switchMode('retry-name');
      }
      error = e instanceof Error ? e.message : 'Could not sign in.';
    } finally { if (!attempt || connection === attempt) { busy = false; connection = undefined; authUrl = ''; } }
  }
  async function confirmRemoveAccount() {
    if (!confirmingRemove || busy) return;
    busy = true;
    error = '';
    const target = confirmingRemove;
    try {
      const ok = target.kind === 'shared'
        ? await removeSharedAccount(target.pubkey)
        : removeLocalAccount(target.pubkey);
      if (!ok) {
        error = 'Could not remove this profile.';
        return;
      }
      confirmingRemove = null;
      await refreshAccounts();
      notify('Profile removed');
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not remove this profile.';
    } finally {
      busy = false;
    }
  }
  function confirmSignOut() {
    if (!confirmingSignOut || $account?.pubkey !== confirmingSignOut) return;
    signOut();
    onclose();
    notify('Signed out');
  }

  function cancelSignOut() {
    if (signOutProfileId) onclose();
    else confirmingSignOut = null;
  }

  async function retryName() {
    busy = true;
    try {
      const displayNameValue = name.trim();
      if (!displayNameValue || /nsec1[0-9a-z]+/i.test(displayNameValue)) throw new Error('Choose a public display name.');
      await saveProfile({name:displayNameValue, display_name:displayNameValue});
      notify('Profile name published');
      onclose();
    } catch (e) { error = e instanceof Error ? e.message : 'Could not publish your name.'; }
    finally { busy = false; }
  }
</script>

<div class="dialog-content">
  <Mark size={46}/>
  {#if mode === 'retry-name' && $account}
    <h2>Publish your name</h2>
    <p>Your profile is saved on this device. Its display name hasn’t reached a relay yet.</p>
    <form onsubmit={(e) => {e.preventDefault(); retryName()}}>
      <label>Display name<input bind:value={name} required maxlength="60" autocomplete="nickname" /></label>
      <button class="primary wide" disabled={busy || !name.trim()}>{busy ? 'Publishing…' : 'Retry publishing name'}</button>
    </form>
    <button class="text-button" disabled={busy} onclick={onclose}>Continue without publishing</button>
  {:else if confirmingRemove}
    <h2>Remove profile?</h2>
    <p>{confirmingRemove.kind === 'shared'
      ? `Remove ${confirmingRemove.name} from Iris Login across Iris apps?`
      : `Remove ${confirmingRemove.name} from this browser?`}</p>
    <button class="outline wide" disabled={busy} onclick={() => confirmingRemove = null}>Cancel</button>
    <button class="text-button" disabled={busy} onclick={confirmRemoveAccount}>{busy ? 'Removing…' : 'Remove'}</button>
  {:else if $account && confirmingSignOut === $account.pubkey}
    <h2>Sign out?</h2>
    <p>{ $account.method === 'local' ? 'You’ll need your secret key to sign in again.' : 'This will sign you out on this device.' }</p>
    <button class="outline wide" onclick={cancelSignOut}>Cancel</button>
    <button class="text-button" onclick={confirmSignOut}>Sign out</button>
  {:else if $account && !addingProfile && !busy}
    <h2>Your profile</h2>
    <p>{displayName($account.pubkey, $profiles[$account.pubkey])}</p>
    <a class="outline wide" href={profileUrl($account.pubkey)} onclick={onclose}><Icon name="user"/> View profile</a>
    {#if $account.method === 'shared'}
      <a class="outline wide" href={getSharedLoginBackupUrl(npubEncode($account.pubkey), getSharedLoginOrigin())} target="_blank" rel="noopener noreferrer"><Icon name="key"/> Back up key on Iris Login <Icon name="external"/></a>
    {/if}
    {#if otherAccounts.length}
      <div class="switcher-section">
        <p class="switcher-label">Switch profile</p>
        {#each otherAccounts as item (item.id)}
          <div class="switcher-row">
            <button class="outline switcher-select" disabled={busy} onclick={() => submit(item.kind, item.pubkey)}>
              <Icon name="user"/>
              <span>{item.name}</span>
              <small>{item.badge}</small>
            </button>
            <button type="button" class="text-button switcher-remove" disabled={busy} onclick={() => { error = ''; confirmingRemove = item; }}>Remove</button>
          </div>
        {/each}
      </div>
    {/if}
    <button class="outline wide" onclick={() => { addingProfile = true; switchMode('existing'); }}>Add another profile</button>
    <button class="text-button" onclick={() => confirmingSignOut = $account.pubkey}><Icon name="logout"/> Sign out</button>
  {:else if mode === 'new'}
    <h2>Create a profile</h2>
    {#if availableAccounts.length}
      <div class="switcher-section">
        {#each availableAccounts as item (item.id)}
          <div class="switcher-row">
            <button class="outline switcher-select" disabled={busy} onclick={() => submit(item.kind, item.pubkey)}>
              <Icon name="user"/>
              <span>Continue as {item.name}</span>
              <small>{item.badge}</small>
            </button>
            <button type="button" class="text-button switcher-remove" disabled={busy} onclick={() => { error = ''; confirmingRemove = item; }}>Remove</button>
          </div>
        {/each}
      </div>
    {/if}
    <form onsubmit={(e) => {e.preventDefault(); submit('new')}}>
      <label>Display name<input bind:this={nameInput} name="display-name" value={name} onpaste={pasteName} oninput={(e) => changeName(e.currentTarget.value)} required maxlength="60" autocomplete="nickname" /></label>
      <button type="button" class="name-suggestion" disabled={busy} onclick={() => name = suggest(name)}>Suggest another name</button>
      <button class="primary wide" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create profile'}</button>
    </form>
    <button class="text-button" disabled={busy} onclick={() => switchMode('existing')}>Use an existing profile</button>
    {#if $account && addingProfile}
      <button class="text-button" disabled={busy} onclick={() => { addingProfile = false; error = ''; }}>Back</button>
    {/if}
  {:else}
    <h2>Sign in to your profile</h2>
    {#each availableAccounts as item (item.id)}
      {#if !item.current}
        <div class="switcher-row">
          <button class="outline switcher-select" disabled={busy} onclick={() => submit(item.kind, item.pubkey)}>
            <Icon name="user"/>
            <span>Continue as {item.name}</span>
            <small>{item.badge}</small>
          </button>
          <button type="button" class="text-button switcher-remove" disabled={busy} onclick={() => { error = ''; confirmingRemove = item; }}>Remove</button>
        </div>
      {/if}
    {/each}
    {#if hasExtension}
      <button class="outline wide" disabled={busy} onclick={() => submit('extension')}><Icon name="key"/> Sign in with extension</button>
    {/if}
    {#if showBunker}
      <form onsubmit={(e) => {e.preventDefault(); submit('bunker')}}>
        <label>Signer connection link<input type="password" bind:value={bunker} disabled={busy} required placeholder="bunker://…" spellcheck="false" autocomplete="off"/></label>
        <p class="signer-hint">Paste the connection link from your signer. Your secret key stays there.</p>
        <button class="primary wide" disabled={busy || !bunker.trim()}>{busy ? 'Waiting for signer…' : 'Connect signer'}</button>
      </form>
      {#if authUrl}<a class="outline wide" href={authUrl} target="_blank" rel="noopener noreferrer">Approve in signer <Icon name="external"/></a>{/if}
      {#if busy && connection}<button class="text-button" onclick={cancelBunker}>Cancel sign-in</button>{/if}
    {:else}
      <button class="outline wide" disabled={busy} onclick={() => {showBunker = true; error = ''}}><Icon name="link"/> Sign in with remote signer</button>
    {/if}
    <form onsubmit={(e) => {e.preventDefault(); submit('import')}}>
      <label>Secret key<input type="password" bind:value={secret} required placeholder="nsec1…" spellcheck="false" autocomplete="off"/></label>
      <button class="primary wide" disabled={busy || !secret.trim()}>Sign in with secret key</button>
    </form>
    <button class="text-button" disabled={busy} onclick={() => switchMode('new')}>Create a new profile</button>
    {#if $account && addingProfile}
      <button class="text-button" disabled={busy} onclick={() => { addingProfile = false; error = ''; }}>Back</button>
    {/if}
  {/if}
  {#if error}<p class="error" role="alert">{error}</p>{/if}
</div>

<style>
  .name-suggestion {color:var(--green);font-size:13px;text-decoration:underline;text-underline-offset:3px}
  .signer-hint {font-size:13px;margin:0;color:var(--muted)}
  .switcher-section {width:100%;display:grid;gap:8px}
  .switcher-label {font-size:12px;margin:4px 0 0;color:var(--muted);text-align:left}
  .switcher-row {width:100%;display:flex;align-items:center;gap:8px}
  .switcher-select {flex:1;min-width:0;justify-content:flex-start}
  .switcher-select span {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .switcher-select small {margin-left:auto;color:var(--muted);font-size:11px;flex-shrink:0}
  .switcher-remove {flex-shrink:0;font-size:12px;padding:6px 8px}
</style>
