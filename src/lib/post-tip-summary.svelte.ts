import { untrack } from 'svelte';
import type { NostrEvent } from 'nostr-tools/pure';
import type { PostTipSummary, ZapProfile } from './zaps';

export function observeTipSummary(
  event: () => NostrEvent, profile: () => ZapProfile,
  receipts: () => readonly NostrEvent[], active: () => boolean,
) {
  const target = $derived(event());
  const wallet = $derived(JSON.stringify([target.id, profile()?.lud16, profile()?.lud06]));
  const records = $derived(receipts());
  let checked = $state.raw<{wallet: string; records: readonly NostrEvent[]; summary: PostTipSummary}>();

  $effect(() => {
    if (!active()) return;
    const owner = untrack(profile), post = target, batch = records, key = wallet;
    let current = true;
    void import('./zaps').then(({postTipSummary}) => postTipSummary(post, owner, batch)).then(summary => {
      if (current) checked = {wallet: key, records: batch, summary};
    });
    return () => { current = false; };
  });

  const summary = $derived.by(() => {
    if (!checked || checked.wallet !== wallet) return;
    if (checked.records !== records) {
      // New receipts can be checked in the background. Removed or muted receipts
      // must disappear immediately, along with any total derived from them.
      if (records.length < checked.records.length) return;
      const ids = new Set(records.map(record => record.id));
      if (!checked.records.every(record => ids.has(record.id))) return;
    }
    return checked.summary;
  });
  return () => summary;
}
