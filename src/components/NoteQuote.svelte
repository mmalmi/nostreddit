<script lang="ts">
  import { parsePollEvent } from '@iris/nostr-content/polls';
  import { profiles } from '../lib/network';
  import { referencePosts } from '../lib/note-references';
  import { postUrl } from '../lib/post-url';
  import { noteParts, partText } from '../lib/mentions';
  import { displayName, age } from '../lib/ui';
  import ProxyAvatar from './ProxyAvatar.svelte';
  export let id: string;
  $: post = $referencePosts.get(id);
  $: name = post ? displayName(post.pubkey,$profiles[post.pubkey]) : '';
  // Preview text is deliberately non-recursive: quotes cannot fan out into
  // more relay reads, and the whole card remains one accessible link.
  $: title = post ? noteParts(post.title,post.event.tags).map(part=>partText(part,$profiles,$referencePosts)).join('') : '';
  $: body = post ? noteParts(post.body,post.event.tags).map(part=>partText(part,$profiles,$referencePosts)).join('') : '';
  $: poll = post ? parsePollEvent(post.event) : null;
</script>

{#if post}
  <a class="quoted-post" href={postUrl(id)} aria-label={'Open quoted post by '+name}>
    <span class="quote-byline"><ProxyAvatar pubkey={post.pubkey} profile={$profiles[post.pubkey]} size={18}/><b>{name}</b><span>·</span><time datetime={new Date(post.created_at*1000).toISOString()}>{age(post.created_at)}</time></span>
    {#if title}<strong>{title}</strong>{/if}
    {#if body && body !== title}<span class="quote-body">{body}</span>{/if}
    {#if poll}<span class="quote-poll">Poll · {poll.options.length} options</span>{/if}
  </a>
{/if}

<style>
  .quoted-post {display:block;min-width:0;margin:9px 0;padding:12px 14px;border:1px solid var(--line);border-radius:10px;color:var(--body-text);text-decoration:none;overflow-wrap:anywhere}
  .quoted-post:hover {border-color:var(--accent)}
  .quote-byline {display:flex;align-items:center;gap:6px;margin-bottom:5px;font-size:12px;color:var(--muted)}
  .quote-byline b {color:var(--body-text)}
  strong,.quote-body {display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;white-space:pre-line}
  strong {line-clamp:2;-webkit-line-clamp:2;font-size:14px;line-height:1.4}
  .quote-body {line-clamp:3;-webkit-line-clamp:3;font-size:13px;line-height:1.5;margin-top:4px}
  .quote-poll {display:inline-block;margin-top:6px;font-size:12px;color:var(--muted);font-weight:600}
</style>
