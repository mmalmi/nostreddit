<script lang="ts">
  import { onMount } from 'svelte';
  import { account } from '../lib/network';
  import { hotPreferences, setHotPreferences } from '../lib/hot-preferences';
  import { hotLinearSummary, refreshHotLinearSummary, resetHotLinear } from '../lib/hot-linear-store';

  onMount(() => refreshHotLinearSummary($account?.pubkey));
  $: refreshHotLinearSummary($account?.pubkey);
  $: personalSummary = !$hotLinearSummary.hasData
    ? 'Learns locally from threads you open, upvote, bookmark, reply to, or tip. Never leaves this device.'
    : $hotLinearSummary.stage === 'personalized'
      ? `Personalized locally from ${$hotLinearSummary.engaged} discussions across ${$hotLinearSummary.topics} topics (${$hotLinearSummary.trainMs.toFixed(1)} ms fit).`
      : $hotLinearSummary.stage === 'prior'
        ? `Using local taste from ${$hotLinearSummary.engaged} discussions; adapts weights further as you engage.`
        : `Recorded ${$hotLinearSummary.engaged} local ${$hotLinearSummary.engaged === 1 ? 'discussion' : 'discussions'} so far; activates after 3.`;
</script>
<section class="preferences hot-settings" aria-labelledby="hot-settings">
  <h2 id="hot-settings">Hot feed</h2>
  <p>Fresh posts and a mix of authors. Each profile counts once across likes, tips, and replies. Replies have half the weight of a like.</p>
  <label><span>Weight reactions by connection strength</span><input type="checkbox" checked={$hotPreferences.connectionStrength}
    onchange={e=>setHotPreferences({...$hotPreferences,connectionStrength:e.currentTarget.checked})}/></label>
  <small>People you follow count most. Others share influence through their connections. Turning this off uses follow distance instead.</small>
  <label><span>Learn from your activity</span><input type="checkbox" checked={$hotPreferences.personal}
    onchange={e=>setHotPreferences({...$hotPreferences,personal:e.currentTarget.checked})}/></label>
  <div class="personal-foot">
    <small role="status">{personalSummary}</small>
    {#if $hotLinearSummary.hasData}
      <button type="button" class="outline compact" onclick={() => resetHotLinear($account?.pubkey)}>Reset learned taste</button>
    {/if}
  </div>
  <label><span>Personalize Hot with AI</span><input type="checkbox" checked={$hotPreferences.ai}
    onchange={e=>setHotPreferences({...$hotPreferences,ai:e.currentTarget.checked})}/></label>
  <label class="interests"><span>Your interests</span><textarea rows="2" maxlength="300"
    placeholder="Photography, open-source projects, places to explore…" value={$hotPreferences.interests}
    onchange={e=>setHotPreferences({...$hotPreferences,interests:e.currentTarget.value})}></textarea></label>
  <small>Optional, on this device. Downloads about 33 MB once. Leave interests blank to use saved posts or the topic you’re browsing. Hot works immediately either way.</small>
</section>
<style>
  .hot-settings{margin-bottom:14px}p,small{color:var(--muted);font-size:13px;line-height:1.6}p{margin:0 0 10px}
  .personal-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;margin:0 0 10px}
  .personal-foot small{margin:0;flex:1 1 220px}
  .interests{display:block}.interests span{display:block;margin-bottom:8px}textarea{width:100%;resize:vertical;border:1px solid var(--line);border-radius:6px;padding:10px;background:var(--surface);color:inherit}small{display:block;margin-top:10px}
</style>
