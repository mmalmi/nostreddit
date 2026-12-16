<script lang="ts">
  import { onMount } from 'svelte'
  import { finalizeEvent, generateSecretKey, type NostrEvent } from 'nostr-tools/pure'
  import TipModal from '@iris/svelte-ui/TipModal.svelte'
  import type { ExchangeRateCurrency, ExchangeRateSnapshot, ExchangeRateTable } from '@iris/svelte-ui/exchangeRates'
  import type { TipEventTemplate, TipInvoiceResult, TipSignedEvent } from '@iris/svelte-ui/tips'
  import { lightningEndpoint, type ZapInvoice, type ZapProfile, type ZapSigner } from './zaps'
  import { isSharedWalletEnabled, sharedWallet } from './shared-wallet'
  import { watchZapPayment } from './network'
  import { tipCurrency, tipQuote, watchTipRates, type TipCurrency } from './tip-currency'

  let {
    event,
    recipientPubkey,
    profile,
    relays,
    sign,
    targetLabel,
    onconfirmed,
    onclose,
  }: {
    event?: NostrEvent
    recipientPubkey: string
    profile: ZapProfile
    relays: readonly string[]
    sign?: ZapSigner
    targetLabel?: string
    onconfirmed?: () => void
    onclose: () => void
  } = $props()

  const SUPPORTED_MODAL_CURRENCIES = new Set<ExchangeRateCurrency>([
    'SAT', 'BTC', 'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF',
  ])

  function mapTipCurrency(code: TipCurrency): ExchangeRateCurrency {
    if (code === 'SATS') return 'SAT'
    return SUPPORTED_MODAL_CURRENCIES.has(code as ExchangeRateCurrency)
      ? (code as ExchangeRateCurrency)
      : 'USD'
  }

  let modalCurrency = $derived(mapTipCurrency($tipCurrency))
  let modalRates = $derived.by((): ExchangeRateSnapshot => ({
    rates: ($tipQuote?.rates ?? {}) as ExchangeRateTable,
    updatedAt: $tipQuote?.at ?? 0,
    ageMs: $tipQuote ? Math.max(0, Date.now() - $tipQuote.at) : 0,
    stale: !$tipQuote,
    source: 'cache',
  }))

  $effect(() => {
    if (lightningEndpoint(profile)) return watchTipRates($tipCurrency)
  })

  onMount(() => {
    isSharedWalletEnabled()
  })

  function ensureRelaysTag(draft: TipEventTemplate): TipEventTemplate {
    if (draft.tags.some((t) => t[0] === 'relays') || !relays.length) return draft
    return { ...draft, tags: [...draft.tags, ['relays', ...relays]] }
  }

  async function signPublic(draft: TipEventTemplate): Promise<TipSignedEvent> {
    if (!sign) throw new Error('Sign in to send a public tip.')
    const prepared = ensureRelaysTag(draft)
    const signed = await sign({
      kind: prepared.kind,
      created_at: prepared.created_at,
      tags: prepared.tags,
      content: prepared.content,
    })
    return signed as TipSignedEvent
  }

  async function signAnonymous(draft: TipEventTemplate): Promise<TipSignedEvent> {
    const prepared = ensureRelaysTag(draft)
    const signed = finalizeEvent(
      {
        kind: prepared.kind,
        created_at: prepared.created_at,
        tags: prepared.tags,
        content: prepared.content,
      },
      generateSecretKey(),
    )
    return signed as TipSignedEvent
  }

  function watchReceipt(inv: TipInvoiceResult, onPaid: () => void): (() => void) | void {
    if (!event || !inv.zapRequest || !inv.providerPubkey || !inv.paymentHash) return
    const zap: ZapInvoice = {
      invoice: inv.invoice,
      request: inv.zapRequest as NostrEvent,
      description: JSON.stringify(inv.zapRequest),
      provider: inv.providerPubkey,
      sats: inv.amountSats,
      paymentHash: inv.paymentHash,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    return watchZapPayment(event.id, zap, (received) => {
      if (received) onPaid()
    })
  }
</script>

<TipModal
  open={true}
  {recipientPubkey}
  profile={profile ?? null}
  targetLabel={targetLabel ?? null}
  eventId={event?.id ?? null}
  eventKind={event?.kind ?? null}
  {relays}
  currency={modalCurrency}
  rates={modalRates}
  {sharedWallet}
  signEvent={sign ? signPublic : null}
  signAnonymousEvent={signAnonymous}
  watchReceipt={event ? watchReceipt : undefined}
  onSuccess={() => onconfirmed?.()}
  onClose={onclose}
/>
