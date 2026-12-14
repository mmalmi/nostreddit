<script lang="ts">
  import { onMount } from 'svelte';
  import { SHARED_WALLET_PROTOCOL } from '@iris/wallet';
  import { appearance } from '../lib/appearance';
  import {
    getSharedWalletEmbedUrl,
    getSharedWalletManageUrl,
    handleSharedWalletEmbedMessage,
    isSharedWalletEnabled,
    sharedWallet,
  } from '../lib/shared-wallet';

  const sharedEnabled = isSharedWalletEnabled();
  const manageUrl = getSharedWalletManageUrl();

  function resolveTheme(mode: string): 'dark' | 'light' {
    if (mode === 'dark' || mode === 'light') return mode;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }

  let iframeEl: HTMLIFrameElement | null = null;
  const initialTheme = resolveTheme($appearance.mode);
  const embedUrl = sharedEnabled ? getSharedWalletEmbedUrl(initialTheme) : '';

  $: if (sharedEnabled && iframeEl?.contentWindow) {
    const theme = resolveTheme($appearance.mode);
    iframeEl.contentWindow.postMessage(
      { protocol: SHARED_WALLET_PROTOCOL, type: 'embed-theme', theme },
      sharedWallet.origin,
    );
  }

  onMount(() => {
    if (!sharedEnabled) return;
    const onMessage = (event: MessageEvent) => {
      handleSharedWalletEmbedMessage(event);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });
</script>

<section class="wallet-page" data-testid="nostreddit-wallet-page">
  <div class="wallet-head">
    <div>
      <h1>Wallet</h1>
      <p>Shared Cashu ecash wallet across Iris apps.</p>
    </div>
    <a
      class="open-ext"
      href={manageUrl}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="wallet-open-external"
    >
      Open wallet.iris.to ↗
    </a>
  </div>

  {#if sharedEnabled}
    <iframe
      bind:this={iframeEl}
      src={embedUrl}
      title="Iris Wallet"
      allow="clipboard-write"
      class="wallet-frame"
      data-testid="wallet-embed-frame"
    ></iframe>
  {:else}
    <div class="wallet-fallback">
      <p>
        The embedded shared Iris Wallet runs on <code>*.iris.to</code>. On local or Hashtree origins, open the standalone Iris Wallet app or pay tips directly from your Lightning wallet.
      </p>
      <a class="open-primary" href={manageUrl} target="_blank" rel="noopener noreferrer">
        Open Iris Wallet ↗
      </a>
    </div>
  {/if}
</section>

<style>
  .wallet-page { display: grid; gap: 16px; }
  .wallet-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .wallet-head h1 { margin: 0; font-family: var(--serif, Georgia, serif); font-size: 1.7rem; letter-spacing: -0.03em; }
  .wallet-head p { margin: 4px 0 0; font-size: 0.92rem; opacity: 0.72; }
  .open-ext {
    padding: 8px 14px;
    border-radius: 999px;
    border: 1px solid var(--line);
    color: inherit;
    text-decoration: none;
    font-size: 0.88rem;
    font-weight: 600;
  }
  .wallet-frame {
    width: 100%;
    min-height: 680px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: transparent;
  }
  .wallet-fallback {
    display: grid;
    gap: 14px;
    padding: 20px;
    border: 1px solid var(--line);
    border-radius: 14px;
  }
  .wallet-fallback p { margin: 0; line-height: 1.55; opacity: 0.85; }
  .open-primary {
    width: fit-content;
    padding: 9px 16px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent);
    text-decoration: none;
    font-weight: 650;
    font-size: 0.9rem;
  }
</style>
