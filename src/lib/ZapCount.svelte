<script lang="ts">
  import type { NostrEvent } from 'nostr-tools/pure'
  import type { ZapProfile } from './zaps'
  import { observeTipSummary } from './post-tip-summary.svelte'
  import TipAmount from '../components/TipAmount.svelte'
  let { event, profile, receipts }: { event: NostrEvent; profile: ZapProfile; receipts: readonly NostrEvent[] } = $props()
  let hasReceipts = $derived(receipts.length > 0)
  let element: HTMLSpanElement
  let visible = $state(false)
  $effect(() => {
    if (!hasReceipts) { visible = false; return }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting })
    observer.observe(element)
    return () => observer.disconnect()
  })
  const summary = observeTipSummary(() => event, () => profile, () => receipts, () => visible && hasReceipts)
  let sats = $derived((summary()?.totalMillisats ?? 0) / 1000)
</script>
<span bind:this={element}>{#if sats > 0}<TipAmount {sats} active={visible}/>{:else}Tip{/if}</span>
