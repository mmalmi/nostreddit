<script lang="ts">
  import { parsePollEvent, tallyPollResponses } from '@iris/nostr-content/polls';
  import PollCard from '@iris/svelte-ui/PollCard.svelte';
  import { isEventId, postUrl } from '../lib/post-url';
  import { profileUrl } from '../lib/profile-url';
  import {
    profiles,
    likes,
    pollResponses,
    publishPollVote,
    canSeeAuthor,
    replyCounts,
    receipts,
    pendingEventIds,
    outboxReady,
    account,
    type Post,
  } from '../lib/network';
  import { displayName, displayText, paragraphs, age, safeURL, type Translations } from '../lib/ui';
  import { collectMedia, stripAttachments } from '../lib/media';
  import { findTreeEmbeds, hasTreeCapability } from '../lib/tree-embeds';
  import { topicPath } from '../lib/hashtags';
  import { matchesTopic } from '../lib/posts';
  import MediaEmbed from './MediaEmbed.svelte';
  import ProxyAvatar from './ProxyAvatar.svelte';
  import { noteParts, partText } from '../lib/mentions';
  import { referencePosts } from '../lib/note-references';
  import ZapCount from '../lib/ZapCount.svelte';
  import NoteText from './NoteText.svelte';
  import Icon from './Icon.svelte';
  import TopicIcon from './TopicIcon.svelte';
  import SocialBadge from './SocialBadge.svelte';
  import TranslationButton from './TranslationButton.svelte';
  import PostMenu from './PostMenu.svelte';
  import { onDestroy } from 'svelte';
  export let post: Post;
  export let active = true;
  export let saved = false;
  export let preview = false;
  export let showPreviews = true;
  export let contextTopic: string | undefined = undefined;
  export let full = false;
  export let comment = false;
  export let onaction: (action: string, post: Post) => void;
  let translated: Translations | undefined;
  function showTranslation(value?: Translations) { translated = value; }
  let postMenu: PostMenu;
  type ReactionTab = 'upvotes' | 'tips';
  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  let held: ReactionTab | undefined;
  function pressEnd() { clearTimeout(pressTimer); }
  onDestroy(pressEnd);
  function openReactions(button: HTMLElement, tab: ReactionTab) {
    pressEnd();
    held = tab;
    button.focus({preventScroll:true});
    onaction(tab, post);
  }
  function pressStart(event: PointerEvent, tab: ReactionTab) {
    pressEnd();
    held = undefined;
    if (event.button !== 0) return;
    const button = event.currentTarget as HTMLElement;
    pressTimer = setTimeout(() => openReactions(button,tab),450);
  }
  function reactionShortcut(event: MouseEvent | KeyboardEvent, tab: ReactionTab) {
    if (event instanceof KeyboardEvent && !(event.key === 'ArrowDown' || (event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu')) return;
    event.preventDefault();
    openReactions(event.currentTarget as HTMLElement,tab);
  }
  function reactionClick(event:MouseEvent, tab: ReactionTab) {
    if (held === tab && event.detail > 0) { held = undefined; return; }
    onaction(tab === 'upvotes' ? 'like' : 'zap',post);
  }
  let shareExpanded = false;
  let pollVoting = false;
  let pollError = '';
  $: poll = parsePollEvent(post.event);
  $: pollTally = poll
    ? tallyPollResponses(poll, preview ? [] : ($pollResponses[post.id] ?? []), {
        viewerPubkey: $account?.pubkey ?? null,
        allowViewerVote: true,
        isAllowedVoter: $canSeeAuthor,
      })
    : null;
  async function voteOnPoll(optionIds: string[]) {
    if (!poll || pollVoting || preview) return;
    pollVoting = true;
    pollError = '';
    try {
      await publishPollVote(poll, optionIds);
    } catch (e) {
      pollError = e instanceof Error ? e.message : 'Could not publish your vote.';
    } finally {
      pollVoting = false;
    }
  }
  $: author = $profiles[post.pubkey];
  $: name = displayName(post.pubkey, author);
  $: likers = $likes[post.id] ?? [];
  $: liked = Boolean($account && likers.includes($account.pubkey));
  $: queued = $pendingEventIds.has(post.id);
  $: replyCount = (comment ? $replyCounts.parents : $replyCounts.roots).get(post.id) ?? 0;
  $: topic = contextTopic && matchesTopic(post,contextTopic) ? contextTopic : post.topic;
  $: tagged = matchesTopic(post,topic);
  $: permalink = postUrl(post.id, contextTopic && topic===contextTopic ? topic : undefined);
  $: body = post.body || '';
  $: link = hasTreeCapability(post.url) ? '' : safeURL(post.url);
  $: media = collectMedia(post.event.content,post.event.tags,link,post.event.kind);
  $: photoAlbum = media.length > 1 && media.every(item=>item.kind==='image');
  $: images = media.filter(item=>item.kind==='image');
  $: shownMedia = !full && photoAlbum ? media.slice(0,4) : media;
  $: trees = findTreeEmbeds([post.event.content, ...post.event.tags.filter(t=>t[0]==='r').map(t=>t[1])].join(' '));
  $: renderEmbeds = full || showPreviews;
  $: embeddedLink = media.some(item=>item.url===link);
  $: attachments = [...media.map(item=>item.url),...trees.map(item=>item.raw)];
  $: title = post.title || '';
  $: titleFromBody =
    !title && !comment && (body.split('\n')[0] || '').length < 150;
  $: rawHeading = title || (titleFromBody ? body.split('\n')[0] : '');
  $: autoShortened =
    !post.event.tags.some((t) => t[0] === 'subject' || t[0] === 'title') &&
    rawHeading.endsWith('…') &&
    body.startsWith(rawHeading.slice(0, -1));
  $: firstLine = body.split('\n')[0];
  $: referenceHeading = autoShortened && noteParts(firstLine,post.event.tags).some(part=>part.event || part.person);
  // Clean the complete line before shortening it: otherwise a truncated image
  // URL cannot match its attachment and leaks into the headline.
  $: chosenHeading = autoShortened ? firstLine : rawHeading;
  $: strippedHeading = stripAttachments(chosenHeading,attachments);
  $: longProse = autoShortened && strippedHeading.length > 180 && !referenceHeading;
  $: heading = comment || (full && (post.parent || longProse)) ? '' :
    strippedHeading === link && link ? new URL(link).hostname :
    strippedHeading || (trees.length ? trees[0].name : '');
  $: remainder = (titleFromBody || (!comment && autoShortened && !(full && longProse))) ? body.split('\n').slice(1).join('\n').trim() : body;
  $: excerpt = post.parent && !full && !comment && remainder.startsWith(chosenHeading) ? remainder.slice(chosenHeading.length).trim() : remainder;
  $: cleanBody = renderEmbeds ? stripAttachments(excerpt,[...attachments,...(link ? [link] : [])]) : excerpt;
  $: translationGroups = paragraphs(heading === strippedHeading ? heading : '', cleanBody);
  $: shownHeading = displayText(heading, translated);
  $: shownBody = displayText(cleanBody, translated);
  $: visibleBody = full || comment ? shownBody : shownBody.replace(/\s*\n\s*/g, ' ');
  $: headingParts = noteParts(shownHeading, post.event.tags);
  $: headingQuoteIds = renderEmbeds ? [...new Set(headingParts.flatMap(part=>part.event ? [part.event] : []))].slice(0,4) : [];
  $: embeddedHeadingIds = headingQuoteIds.length ? headingQuoteIds.filter(id=>$referencePosts.has(id)) : [];
  $: visibleHeadingParts = embeddedHeadingIds.length ? headingParts.filter(part=>!part.event || !embeddedHeadingIds.includes(part.event)) : headingParts;
  $: taggedHeading = visibleHeadingParts.some(part=>part.topic);
  $: hasReferences = headingParts.some(part=>part.event || part.person);
  $: renderedHeading = hasReferences ? visibleHeadingParts.map(part => partText(part,$profiles,$referencePosts)).join('').trim() : shownHeading.trim();
</script>

{#snippet authorIdentity()}
  <ProxyAvatar pubkey={post.pubkey} profile={author} size={18}/>
  {#if !preview}<SocialBadge pubkey={post.pubkey}/>{/if}
  <span class="author-name">{name}</span>
{/snippet}

<article data-translation-item class="post-card" class:detail={full} class:comment-card={comment}
  data-post-href={!full && !comment && !preview ? permalink : undefined}>
  {#if preview}<div class="byline">{#if tagged}<span class="topic-link"><TopicIcon slug={topic} small />t/{topic}</span><span class="sep">·</span>{/if}<span class="author">{@render authorIdentity()}</span><span class="sep">·</span><span>Draft</span></div>
  {:else}<div class="byline">
    {#if !comment && tagged && (full || topic !== contextTopic)}<a
        class="topic-link"
        href={topicPath(topic)}
        ><TopicIcon slug={topic} small />t/{topic}</a
      ><span class="sep">·</span>{/if}
    <a class="author" href={profileUrl(post.pubkey)} aria-label={name}>{@render authorIdentity()}</a>
    <span class="sep">·</span>
    <a class="stamp" href={permalink} aria-label={!renderedHeading && !full ? 'Open post by ' + name : undefined}
      ><time datetime={new Date(post.created_at * 1000).toISOString()}
        >{age(post.created_at)}</time
      ></a
    >
    {#if isEventId(post.parent) && !full && !comment}<a class="stamp" href={postUrl(post.parent)}>Reply to discussion</a>{/if}
    {#if queued}<small class="queued" title="Saved on this device, waiting to sync">Queued</small>{/if}
    <PostMenu bind:this={postMenu} bind:shareExpanded {post} {saved} {onaction}/>
  </div>
  {/if}
  {#if renderedHeading}<h2>
      {#if full}
        <NoteText text={shownHeading} tags={post.event.tags} inline embeddedIds={embeddedHeadingIds} />
      {:else if taggedHeading}
        {#each visibleHeadingParts as part}
          {#if part.topic}<a class="hashtag" href={topicPath(part.topic)}>{part.text}</a>{:else}<a href={permalink}>{partText(part,$profiles,$referencePosts)}</a>{/if}
        {/each}
      {:else}<a href={permalink}>{renderedHeading}</a>{/if}
    </h2>{/if}
  {#if hasReferences}<NoteText text={shownHeading} tags={post.event.tags} previewsOnly showPreviews={renderEmbeds} />{/if}
  {#if visibleBody}<NoteText text={visibleBody} tags={post.event.tags} full={full || comment} showPreviews={renderEmbeds} />{/if}
  {#if poll && pollTally}
    <div class="post-poll" data-testid="post-poll">
      <PollCard
        {poll}
        tally={pollTally}
        canVote={!preview && Boolean($account) && $outboxReady}
        voting={pollVoting}
        error={pollError}
        showResults={preview ? true : undefined}
        onVote={!preview && Boolean($account) ? voteOnPoll : undefined}
      />
    </div>
  {/if}
  {#if renderEmbeds && (media.length || trees.length)}
    {#if photoAlbum && !trees.length}<div class="album-label"><Icon name="image" size={14}/>{media.length} photos</div>{/if}
    <div class="media-gallery" class:photos={photoAlbum && !trees.length} class:album-detail={full && photoAlbum && !trees.length}>
      {#each shownMedia as item (item.url)}<MediaEmbed {item} active={active && !preview} compact={!full} tile={photoAlbum && !trees.length} gallery={images}/>{/each}
      {#if trees.length}{#await import('./TreeEmbed.svelte') then { default: TreeEmbed }}{#each trees as attachment (attachment.url)}<TreeEmbed {attachment} active={active && !preview}/>{/each}{/await}{/if}
    </div>
    {#if shownMedia.length < media.length}<a class="album-more" href={permalink}>View all {media.length} photos <Icon name="next" size={14}/></a>{/if}
  {:else if !renderEmbeds}
    {#each media.filter(item => item.url !== link && !excerpt.includes(item.url)) as item (item.url)}
      <a class="external-post" href={item.url} target="_blank" rel="noopener noreferrer">{item.alt || 'Open ' + item.kind}</a>
    {/each}
    {#each trees as attachment (attachment.url)}<a class="external-post" href={attachment.viewerUrl} target="_blank" rel="noopener noreferrer">Open attachment</a>{/each}
  {/if}
  {#if link && (!renderEmbeds || !embeddedLink)}<a
      class="external-post"
      href={link}
      target="_blank"
      rel="noopener noreferrer"
      ><Icon name="link" size={15} /><span>{new URL(link).hostname}</span><Icon
        name="external"
        size={12}
      /></a
    >{/if}
  {#if !preview}<div class="post-actions">
    <button
      class="like"
      disabled={!!$account && !$outboxReady}
      class:chosen={liked}
      aria-pressed={liked}
      aria-label={liked ? 'Liked' : 'Like'}
      aria-haspopup="dialog"
      title={(liked ? 'Remove like' : 'Like') + ' · hold to see who upvoted'}
      onclick={event => reactionClick(event,'upvotes')}
      onpointerdown={event => pressStart(event,'upvotes')} onpointerup={pressEnd} onpointercancel={pressEnd} onpointerleave={pressEnd}
      oncontextmenu={event => reactionShortcut(event,'upvotes')}
      onkeydown={event => reactionShortcut(event,'upvotes')}
      ><Icon name="arrow" size={15} /><b>{likers.length}</b></button
    >
    {#if comment}<button
        aria-label="Reply to comment"
        onclick={() => onaction('reply', post)}
        ><Icon name="comment" size={15} /><span>Reply</span></button
      >
    {:else}<a aria-label={replyCount + ' comments'} href={permalink}
        ><Icon name="comment" size={16} /><span>{replyCount}</span></a
      >{/if}
    <button
      title="Tip with Lightning · hold to view tips"
      aria-label="Tip with Lightning"
      aria-haspopup="dialog"
      onclick={event => reactionClick(event,'tips')}
      onpointerdown={event => pressStart(event,'tips')} onpointerup={pressEnd} onpointercancel={pressEnd} onpointerleave={pressEnd}
      oncontextmenu={event => reactionShortcut(event,'tips')} onkeydown={event => reactionShortcut(event,'tips')}
      ><Icon name="zap" size={15} /><ZapCount
        event={post.event}
        profile={author}
        receipts={$receipts[post.id] ?? []}
      /></button
    >
    {#if !comment}
      <button type="button" aria-haspopup={typeof navigator.share === 'function' ? 'menu' : undefined}
        aria-expanded={typeof navigator.share === 'function' ? shareExpanded : undefined}
        onclick={event => postMenu.showShare(event.currentTarget)}><Icon name="share" size={16}/> Share</button>
    {/if}
    <TranslationButton groups={translationGroups} ondisplay={showTranslation}/>
  </div>{/if}
</article>

<style>
  [data-post-href] {cursor:pointer}
  .hashtag {color:var(--green)}
  .queued {font-size:.7rem;color:var(--muted)}
  .media-gallery {display:grid;gap:8px;margin:9px 0;min-width:0}
  .media-gallery.photos {grid-template-columns:repeat(2,minmax(0,1fr))}
  .album-detail > :global(.media:first-child) {grid-column:1 / -1}
  .album-label,.album-more {display:flex;align-items:center;gap:6px;font-size:.78rem;color:var(--muted);margin-top:14px}
  .album-more {width:fit-content;color:var(--accent);font-weight:650;margin:10px 0}
  .album-more:hover {text-decoration:underline}
  .post-poll {
    margin: 10px 0 4px;
    --iris-poll-bg: var(--surface);
    --iris-poll-border: var(--line);
    --iris-poll-accent: var(--accent);
    --iris-poll-muted: var(--muted);
    --iris-poll-text: var(--body-text);
  }
</style>
