import { mount } from 'svelte';
import { installChunkRecovery } from '@iris/svelte-ui/chunkRecovery';
import App from './App.svelte';
import './app.css';

installChunkRecovery();
mount(App, { target: document.getElementById('app')! });

// Production builds, including isolated relay fixtures, support offline navigation.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }, { once: true });
}
