<script lang="ts">
  import { isSettingsTab, type SettingsTab } from './lib/settings-tabs';
  import type { FeedHistoryState } from './lib/feed-history';
  import { onMount, tick } from 'svelte';
  import {
    posts, canSeeAuthor, pendingWrites, hiddenPostIds, comments, replyCounts, profiles, account,
    relayCounts, notifications, unreadNotificationCount, readPostNotifications, likes, hotSignals,
    createHotObserver, follows, mutes, mute, unlike, loadDiscussionHistory, loadHome, loadFeed,
    loadNetwork, refreshFeed, loadThread, searchRelays, loadProfile, observe, observeReferences,
    like, follow, signEvent, relayUrls, type Post,
  } from './lib/network';
  import { createSearchSession } from './lib/discovery/session';
  import { planPostSearch } from './lib/discovery/query';
  import {
    allowModel, keywordScore, noExpansion, rankSearchResults, relevance, semanticFloor,
    type Expansion,
  } from './lib/discovery/discussions';
  import { hasBetterTopResults, stabilizeSearchOrder } from './lib/discovery/stabilize';
  import type { SearchCursors } from './lib/discovery/relay-search';
  import {
    checkSearch, containsSearchSecret, parseProfileAddress, resolveProfileAddress,
    searchTarget, searchTopics, secretSearchMessage, singleHashtag,
  } from './lib/search';
  import { observeAuthors, observeEventAuthors, graphInfo, graphStatus, setGraphRanking } from './lib/graph';
  import { topics, validTopic, displayName, readLocal, writeLocal } from './lib/ui';
  import TopicIntro from './components/TopicIntro.svelte';
  import Mark from './components/Mark.svelte';
  import Icon from './components/Icon.svelte';
  import ProxyAvatar from './components/ProxyAvatar.svelte';
  import TopicIcon from './components/TopicIcon.svelte';
  import Card from './components/Card.svelte';
  import { topicPath, topicSlug } from './lib/hashtags';
  import { seenTopics } from './lib/topic-catalog-store';
  import { asPost, matchesTopic, mentionsTopic } from './lib/posts';
  import { isEventId, postIdFromPath, postUrl } from './lib/post-url';
  import { profileUrl, profileKeyFromPath, type Relationship } from './lib/profile-url';
  import { hotPreferences } from './lib/hot-preferences';
  import { rankHot, hotQuery, hotCandidates } from './lib/hot';
  import { createHotSession } from './lib/hot-session';
  import {
    getHotPersonalScores, hotLinearReset, hotLinearVersion, recordHotEngagement, startThreadRead, syncHotLinear,
  } from './lib/hot-linear-store';
  import { createFeedPresentation } from './lib/feed-presentation';
  import FeedComposer from './components/FeedComposer.svelte';
  import { feedPreferences, saveFeed } from './lib/feed-preferences';
  import { defaultFeeds, feedPath, feedIcon, feedSummary, feedRelayFilters, matchesFeed, type Feed, type FeedOrder } from './lib/feeds';
  let feedList: HTMLElement;
  let historyFeed: ReturnType<typeof loadDiscussionHistory> | undefined;
  let historyState: FeedHistoryState = 'loading';
  let canFillHistory = false;
  let requestedOlder = false;
  function viewportSlots() {
    if (!pageVisible || !feedList) return 0;
    const cards = feedList.children;
    // Cards are in vertical reading order. Find the first one below the fold.
    let start = 0, end = cards.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (cards[middle].getBoundingClientRect().top < innerHeight) start = middle + 1;
      else end = middle;
    }
    if (route.page !== 'profile' && !requestedOlder && start && start === cards.length && start < limit) {
      const nextTop = feedList.getBoundingClientRect().bottom + parseFloat(getComputedStyle(feedList).rowGap);
      if (nextTop < innerHeight) return start + 1;
    }
    return start;
  }
  const feedPresentation = createFeedPresentation(viewportSlots, () => window.scrollY < 8);
  function watchFeedSize(list: HTMLElement) {
    const observer = new ResizeObserver(feedPresentation.viewportChanged);
    observer.observe(list);
    return { destroy: () => observer.disconnect() };
  }
  export let active = true;
  export let returnTo: string | undefined = undefined;
  export let navigate: (path: string) => void;
  type Route = { page: string; value: string; connections?: Relationship; topic?: string };
  function canonicalize(path: string) {
    if (location.pathname !== path) history.replaceState(history.state, '', path + location.search + location.hash);
  }
  function readRoute(): Route {
    const [base, value = '', section, extra] = location.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (!base) return { page: 'home', value: '' };
    if (base === 'feeds' && /^[a-z0-9-]{1,64}$/.test(value) && !section) return { page: 'custom', value };
    if ((base === 't' || base === 'r') && !section) {
      let slug = '';
      try { slug = topicSlug(decodeURIComponent(value)); } catch { /* Invalid escaped topic. */ }
      if (slug) { canonicalize(topicPath(slug)); return { page: 'topic', value: slug }; }
    }
    if (base === 'post' && section === undefined) {
      const id = postIdFromPath(value);
      if (id) {
        canonicalize(postUrl(id));
        const params = new URLSearchParams(location.search);
        return { page: 'thread', value: id, topic: topicSlug(params.get('t') || params.get('r') || '') || undefined };
      }
    }
    if (base === 'u' && !extra && (!section || section === 'followers' || section === 'following')) {
      const key = profileKeyFromPath(value);
      if (key) {
        const connections = section as Relationship | undefined;
        canonicalize(profileUrl(key, connections));
        return { page: 'profile', value: key, connections };
      }
    }
    if (base === 'search') {
      const params = new URLSearchParams(location.search);
      const query = params.get('q')?.trim() ?? '', topic = params.get('t') || '';
      if (containsSearchSecret(query) || containsSearchSecret(topic)) {
        history.replaceState(history.state, '', '/search');
        return { page: base, value: '' };
      }
      return { page: base, value: query.slice(0, 128), topic: topicSlug(topic) || undefined };
    }
    if (base === 'settings' && !section && (!value || isSettingsTab(value))) return { page: base, value };
    return { page: ['topics', 'following', 'saved', 'network', 'notifications', 'wallet'].includes(base) && !value ? base : 'missing', value: '' };
  }
  const orders = [
    { name: 'Hot', icon: 'hot' },
    { name: 'New', icon: 'clock' },
    { name: 'Top', icon: 'top' },
  ];
  let documentVisible = document.visibilityState === 'visible';
  let pageVisible = active && documentVisible;
  $: mediaActive = active && !modal && !zapPost && !tipProfilePubkey;
  const route = readRoute();
  const feedTopic = route.page === 'topic' ? route.value : route.page === 'search' ? route.topic : undefined;
  let searchTopic = feedTopic;
  const chipId = 'search-topic-' + crypto.randomUUID();
  let search = route.page === 'search' ? route.value : '',
    menu = false,
    modal = '',
    dialog: HTMLDialogElement;
  let toast = '',
    alertTimer: ReturnType<typeof setTimeout>,
    busy = new Set<string>(),
    zapPost: Post | undefined,
    tipProfilePubkey: string | undefined;
  let reactionView: {post:Post; tab:'upvotes'|'tips'} | undefined;
  let pressedBackdrop = false;
  function savedPosts() {
    return readLocal<Post[]>('saved', []).map(post => {
      const parsed = post.event && asPost(post.event);
      return parsed && (post.title !== parsed.title || post.body !== parsed.body)
        ? {...post, title:parsed.title, body:parsed.body} : post;
    });
  }
  let saved = savedPosts(),
    sorting = readLocal<string>('sort', 'Hot');
  let showPreviews = readLocal<boolean>('showPreviews', true);
  let limit = 24,
    showAccountAfter = '';
  let composeMode:'text'|'link'|undefined;
  let editingFeed: Feed | undefined;
  function customize(feed?: Feed) { editingFeed = feed; showModal('feeds'); }
  let searchInput: HTMLInputElement;
  let activeCleanup: (() => void) | undefined,
    observedCleanup: (() => void) | undefined,
    mounted = false,
    dialogPrev: HTMLElement | null = null;
  let directoryFilter = '';
  const assistance = createSearchSession();
  const hotAssistance = createHotSession(), hotObserver = createHotObserver();
  let seenHot = readLocal<string[]>('seenHot', []);
  let baseHot: Post[] = [], ranked: Post[] = [];
  let hotRefresh = 0;
  type SearchTimeRange = 'any' | '24h' | '7d' | '30d';
  const searchTimeRanges: ReadonlyArray<{ id: SearchTimeRange; label: string; seconds?: number }> = [
    { id: 'any', label: 'Any time' },
    { id: '24h', label: 'Past 24h', seconds: 86400 },
    { id: '7d', label: 'Past 7 days', seconds: 7 * 86400 },
    { id: '30d', label: 'Past 30 days', seconds: 30 * 86400 },
  ];
  const initialSearchPlan = route.page === 'search' && route.value ? planPostSearch(route.value) : undefined;
  const searchedAddress = route.page === 'search' && !feedTopic ? parseProfileAddress(route.value) : null;
  let resolvedAddressPubkey: string | null = null;
  let addressLookupState: 'idle' | 'loading' | 'resolved' | 'not-found' = 'idle';
  let addressController: AbortController | undefined;
  let addressMetaCleanup: (() => void) | undefined;
  let related = readLocal<boolean>('relatedSearch', true);
  let searchOrder: string = initialSearchPlan?.sort ?? 'Best match';
  let searchTime: SearchTimeRange = 'any';
  let searchTimeNow = Math.floor(Date.now() / 1000);
  let searchPinReset = 0;
  let pinnedSearchIds: string[] = [];
  let pinnedSearchKey = '';
  let remoteIds = new Set<string>();
  let searchRun = 0;
  let searchCursors: SearchCursors | undefined;
  let searchExpansion = noExpansion;
  let searching = false, searched = false, searchMessage = '';
  let searchStarted = false;
  $: searchTimeSeconds = searchTimeRanges.find(item => item.id === searchTime)?.seconds;
  $: searchTimeSince = searchTimeSeconds ? Math.max(0, searchTimeNow - searchTimeSeconds) : undefined;
  $: canSearchMore = searchCursors?.some(cursor => cursor !== null) ?? true;
  function stabilizeSearch(key: string, latest: Post[], visibleLimit: number) {
    if (key !== pinnedSearchKey) {
      pinnedSearchKey = key;
      pinnedSearchIds = latest.slice(0, visibleLimit).map(p => p.id);
      return { items: latest, updated: false };
    }
    if (!pinnedSearchIds.length && latest.length) {
      pinnedSearchIds = latest.slice(0, visibleLimit).map(p => p.id);
      return { items: latest, updated: false };
    }
    const stabilized = stabilizeSearchOrder(latest, pinnedSearchIds, p => p.id);
    const visiblePinned = stabilized.slice(0, visibleLimit);
    pinnedSearchIds = visiblePinned.map(p => p.id);
    const updated = latest.length > 0 && hasBetterTopResults(latest, visiblePinned, p => p.id, 5);
    return { items: stabilized, updated };
  }
  function showUpdatedSearch() {
    searchPinReset++;
    window.scrollTo({top:0,behavior:'instant'});
  }
  function changeSearchTime(next: SearchTimeRange) {
    searchTime = next;
    searchTimeNow = Math.floor(Date.now() / 1000);
    searchPinReset++;
    if (route.page === 'search' && route.value.length >= 2) {
      searchRun++;
      searching = false;
      searchCursors = undefined;
      void expandSearch();
    }
  }
  async function expandSearch(more = false) {
    if (searching) return;
    if (!more) searchPinReset++;
    const run = ++searchRun;
    searching = true;
    searchMessage = '';
    try {
      const query = checkSearch(route.value);
      // Matches appear as each relay delivers them. The awaits below only settle
      // where older results continue, once this batch's history has finished.
      const show = (ids: Set<string>) => { if (run === searchRun) remoteIds = ids; };
      const readPage = (expansion: Expansion, cursors?: SearchCursors) =>
        searchRelays(query, expansion, cursors, show, route.topic, searchTimeSince);
      const settle = (found: Awaited<ReturnType<typeof searchRelays>>, expansion: Expansion) => {
        remoteIds = found.ids;
        searchCursors = found.cursors;
        searchExpansion = expansion;
        searched = true;
      };
      let pages = 1;
      if (more) {
        const found = await readPage(searchExpansion, searchCursors);
        if (run !== searchRun) return;
        settle(found, searchExpansion);
      } else {
        // Show literal results first. Optional meaning expansion must never delay
        // them, and it does not wait for the literal relays to finish either.
        const literal = readPage(noExpansion);
        literal.catch(() => {});
        const expansion = related ? await assistance.relayExpansion(query) : noExpansion;
        if (run !== searchRun) return;
        const expanded = related && (expansion.terms.length || expansion.tags.length);
        const found = await (expanded ? readPage(expansion) : literal);
        if (run !== searchRun) return;
        settle(found, expanded ? expansion : noExpansion);
        // A fresh batch may consist entirely of hidden authors or loose relay
        // matches. Search a few older batches before asking the reader to continue.
        await tick();
        while (run === searchRun && pages < 3 && ordered.length < 5 && searchCursors?.some(cursor => cursor !== null)) {
          const older = await readPage(searchExpansion, searchCursors);
          if (run !== searchRun) return;
          settle(older, searchExpansion);
          pages++;
          await tick();
        }
      }
    } catch (error) {
      if (run === searchRun) searchMessage = error instanceof Error ? error.message : 'Relay search failed.';
    } finally {
      if (run === searchRun) searching = false;
    }
  }
  function startSearch() {
    if (searchStarted || route.value.length < 2) return;
    searchStarted = true;
    void expandSearch();
  }
  function go(path: string) { navigate(path); }
  function intercept(e: MouseEvent) {
    if (
      !active ||
      e.defaultPrevented ||
      e.button !== 0 ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      e.shiftKey
    )
      return;
    if (!(e.target instanceof Element)) return;
    const a = e.target.closest<HTMLAnchorElement>('a[href]');
    if (!a) {
      const path = e.target.closest<HTMLElement>('[data-post-href]')?.dataset.postHref;
      if (path && !e.target.closest('button,input,textarea,select,label,summary,video,audio,iframe,dialog,[popover],[contenteditable],[role="button"]') &&
          window.getSelection()?.isCollapsed !== false) {
        e.preventDefault();
        go(path);
      }
      return;
    }
    if (
      a.target ||
      a.download ||
      a.origin !== location.origin ||
      a.hash ||
      a.protocol !== location.protocol
    )
      return;
    e.preventDefault();
    if (a.dataset.historyBack) { history.back(); return; }
    go(a.pathname + a.search);
  }
  function onBackdrop(event: MouseEvent) {
    if (event.target !== dialog) return false;
    const {left, right, top, bottom} = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  }
  let signOutProfileId: string | null = null;
  function showProfileSignOut(profileId: string) {
    if ($account?.pubkey !== profileId) return;
    signOutProfileId = profileId;
    showModal('signout');
  }
  function showModal(name: string) {
    pressedBackdrop = false;
    if (!modal) dialogPrev = document.activeElement as HTMLElement;
    modal = name;
    menu = false;
    tick().then(() => {
      if (dialog && !dialog.open) dialog.showModal();
      if (name === 'account' && !$account) {
        const input = dialog?.querySelector<HTMLInputElement>('input[name="display-name"]');
        input?.focus();
        input?.select();
      }
    });
  }
  function closeModal() {
    const removedFeed = modal === 'feeds' && route.page === 'custom' && !$feedPreferences.some(feed => feed.id === route.value);
    showAccountAfter = '';
    signOutProfileId = null;
    modal = '';
    zapPost = undefined;
    tipProfilePubkey = undefined;
    reactionView = undefined;
    dialog?.close();
    tick().then(() => dialogPrev?.focus());
    if (removedFeed && active) go('/');
  }
  function accountDone() {
    const after = showAccountAfter;
    closeModal();
    if ($account && after === 'compose') {
      showModal('compose');
    } else if ($account && after.startsWith('follow:')) {
      void toggleFollow(after.slice(7), true);
    }
  }
  function notify(s: string) {
    toast = s;
    clearTimeout(alertTimer);
    alertTimer = setTimeout(() => (toast = ''), 4200);
  }
  function compose(mode?:'text'|'link') {
    composeMode=mode;
    if (!$account) {
      showAccountAfter = 'compose';
      showModal('account');
    } else showModal('compose');
  }
  function searchText() {
    if (containsSearchSecret(search)) { search = ''; notify(secretSearchMessage); return; }
    return search.trim().slice(0,128);
  }
  function pasteSearch(event: ClipboardEvent & {currentTarget: HTMLInputElement}) {
    const pasted = event.clipboardData?.getData('text/plain');
    if (!pasted) return;
    const field = event.currentTarget;
    const afterPaste = field.value.slice(0, field.selectionStart ?? field.value.length)
      + pasted + field.value.slice(field.selectionEnd ?? field.value.length);
    if (containsSearchSecret(afterPaste)) {
      event.preventDefault();
      notify(secretSearchMessage);
      return;
    }
    const query = pasted.trimStart().startsWith('#') ? afterPaste : pasted;
    const target = searchTarget(query, {knownProfiles:$profiles, topic:searchTopic});
    if (target) {
      event.preventDefault();
      go(target);
    }
  }
  function resultsPath(query:string, topic?:string) {
    return '/search' + (query ? '?q=' + encodeURIComponent(query) + (topic ? '&t=' + encodeURIComponent(topic) : '') : '');
  }
  function submitSearch() {
    const query = searchText();
    if (query === undefined) return;
    if (!query) return go(searchTopic ? topicPath(searchTopic) : '/topics');
    const direct = searchTarget(search, {knownProfiles:$profiles, topic:searchTopic});
    go(direct || resultsPath(query,searchTopic));
  }
  async function removeSearchTopic(button: HTMLButtonElement) {
    const form = button.form;
    if (route.page === 'search') {
      const query = searchText();
      if (query === undefined) return;
      go(resultsPath(query));
      await tick();
      const selector = form?.classList.contains('refine-search') ? '.refine-search input' : '.search-box input';
      document.querySelector<HTMLInputElement>('[data-route-active="true"] ' + selector)?.focus();
    } else {
      searchTopic = undefined;
      form?.querySelector('input')?.focus();
    }
  }
  function keypress(e: KeyboardEvent) {
    if (!active) return;
    if (
      e.key === '/' &&
      !modal &&
      !(e.target as Element).closest('textarea,input,[contenteditable]')
    ) {
      e.preventDefault();
      searchInput?.focus();
    }
    if (e.key === 'Escape' && menu) menu = false;
  }
  function subscribeRoute(page: string, value: string, connections: Relationship | undefined, feedFilters: string, networkFeed: boolean) {
    activeCleanup?.();
    const scope = page === 'topic' ? {topic:value} : page === 'profile' && !connections ? {author:value} : undefined;
    const history = scope ? loadDiscussionHistory(scope, (state, canFill) => {
      historyState = state; canFillHistory = canFill;
    }) : undefined;
    historyFeed = history;
    const closeRoute =
      page === 'home' ? loadHome()
      : page === 'thread' ? loadThread(value)
      : page === 'profile' ? loadProfile(value, connections)
      : page && feedFilters ? loadFeed(JSON.parse(feedFilters)) : undefined;
    const closeNetwork = page && networkFeed ? loadNetwork() : undefined;
    activeCleanup = () => { history?.close(); closeRoute?.(); closeNetwork?.(); };
  }
  function loadMoreHistory() {
    requestedOlder = true;
    limit = Math.max(limit, ordered.length + 24);
    historyFeed?.more();
    feedPresentation.viewportChanged();
  }
  function watch(ids: string) {
    observedCleanup?.();
    observedCleanup = ids ? observe(ids.split(',')) : undefined;
  }
  onMount(() => {
    mounted = true;
    if (route.page === 'thread' && !seenHot.includes(route.value)) {
      seenHot = [...seenHot, route.value].slice(-500); writeLocal('seenHot', seenHot);
    }
    if (searchedAddress) {
      addressController = new AbortController();
      addressLookupState = 'loading';
      void resolveProfileAddress(searchedAddress, addressController.signal).then(pubkey => {
        if (addressController?.signal.aborted) return;
        resolvedAddressPubkey = pubkey;
        addressLookupState = pubkey ? 'resolved' : 'not-found';
        if (pubkey) {
          addressMetaCleanup?.();
          addressMetaCleanup = observeReferences([], [pubkey]);
        }
      }).catch(() => {
        if (!addressController?.signal.aborted) addressLookupState = 'not-found';
      });
    }
    document.addEventListener('click', intercept);
    document.addEventListener('keydown', keypress);
    return () => {
      stopThreadRead?.();
      addressController?.abort();
      addressMetaCleanup?.();
      hotAssistance.reset(); hotObserver.reset();
      assistance.reset();
      activeCleanup?.();
      observedCleanup?.();
      clearTimeout(alertTimer); feedPresentation.destroy();
      document.removeEventListener('click', intercept);
      document.removeEventListener('keydown', keypress);
    };
  });
  $: selectedFeed = $feedPreferences.find(feed => feed.id === (route.page === 'custom' ? route.value : route.page))
    ?? (route.page !== 'custom' ? defaultFeeds().find(feed => feed.id === route.page) : undefined);
  $: feedFilters = selectedFeed && selectedFeed.id !== 'home' ? JSON.stringify(feedRelayFilters(selectedFeed)) : '';
  $: feedScope = selectedFeed ? JSON.stringify(selectedFeed) : '';
  $: followingFeed = route.page === 'following' || selectedFeed?.source === 'following';
  $: networkFeed = route.page === 'network' || selectedFeed?.source === 'network';
  $: savedFeed = route.page === 'saved' || selectedFeed?.source === 'saved';
  $: if (mounted) subscribeRoute(active ? route.page : '', route.value, route.connections, feedFilters, networkFeed);
  $: if (!active) {
    menu = false;
    if (modal) closeModal();
    zapPost = undefined;
    tipProfilePubkey = undefined;
    if (searching) searchStarted = false;
    searchRun++; searching = false;
  }
  $: if (active && mounted) {
    saved = savedPosts();
    showPreviews = readLocal<boolean>('showPreviews', true);
  }
  $: pageVisible = active && documentVisible;
  $: if (mounted && pageVisible && route.page === 'search') startSearch();
  const isFeedPage = ['home','topic','following','network','saved','custom','profile','search'].includes(route.page) && !route.connections;
  let source: Post[] = [], candidates: Post[] = [], allowedCandidates: Post[] = [];
  let hotOptions: Parameters<typeof rankHot>[1] = {};
  let rankedById = new Map<string, Post>();
  $: savedIds = new Set(saved.map(s => s.id));
  $: if (active) observeEventAuthors(saved.map(p => p.pubkey));
  $: visibleSaved = saved.filter(p => $canSeeAuthor(p.pubkey));
  $: thread = route.page === 'thread'
    ? $posts.find(p => p.id === route.value) ?? $comments.find(p => p.id === route.value) ?? visibleSaved.find(p => p.id === route.value)
    : undefined;
  let stopThreadRead: (() => void) | undefined;
  let trackedThreadKey = '';
  $: nextThreadKey = mounted && active && route.page === 'thread' && thread && $hotPreferences.personal
    ? `${$account?.pubkey || 'guest'}:${thread.id}` : '';
  $: if (nextThreadKey !== trackedThreadKey) {
    stopThreadRead?.();
    stopThreadRead = undefined;
    trackedThreadKey = nextThreadKey;
    if (nextThreadKey && thread) stopThreadRead = startThreadRead($account?.pubkey, thread);
  }
  $: if (mounted && pageVisible && !modal && route.page === 'thread' && thread) {
    readPostNotifications(thread.id, $notifications);
  }
  $: threadTopic = thread && route.topic && matchesTopic(thread,route.topic) ? route.topic : thread?.topic;
  $: profile = route.page === 'profile' ? $profiles[route.value] : undefined;
  $: profName = route.page === 'profile' ? ($canSeeAuthor(route.value) ? displayName(route.value,profile) : 'Profile') : '';
  $: if (active && isFeedPage) source = savedFeed ? visibleSaved : feedTopic
    ? [...$posts.filter(p => matchesTopic(p,feedTopic)), ...$comments.filter(p => mentionsTopic(p,feedTopic))] : $posts;
  $: plan = route.page === 'search' && route.value ? planPostSearch(route.value, searchTimeNow) : undefined;
  $: effectivePlan = plan && searchTimeSince !== undefined
    ? { ...plan, since: plan.since !== undefined ? Math.max(plan.since, searchTimeSince) : searchTimeSince }
    : plan;
  $: lexical = active && effectivePlan ? new Map(source.map(p => {
    const profile = $profiles[p.pubkey];
    return [p.id, keywordScore(effectivePlan!, p, displayName(p.pubkey, profile), profile)] as const;
  })) : new Map<string, number>();
  $: assisted = effectivePlan && related && allowModel(effectivePlan) ? effectivePlan : undefined;
  $: if (assisted && !pageVisible) assistance.pause();
    else if (active) assistance.update(assisted, assisted ? [...source.filter(p => remoteIds.has(p.id)), ...source.filter(p => !remoteIds.has(p.id))]
      .filter(p => (lexical.get(p.id) ?? -1) >= 0) : []);
  $: minimum = semanticFloor(effectivePlan, $assistance.scores);
  $: matchScores = active && effectivePlan ? new Map([...lexical].map(([id, score]) => [id, relevance(score, $assistance.scores.get(id), minimum)])) : new Map<string, number>();
  $: activeOrder = route.page === 'search' ? searchOrder : selectedFeed?.order ?? sorting;
  $: if (active && isFeedPage) {
    const followSet = selectedFeed?.source === 'following' ? new Set($follows) : $follows;
    candidates = source.filter((p) => {
      if (selectedFeed) return matchesFeed(p, selectedFeed, followSet, $graphInfo[p.pubkey]?.distance);
      if (route.page === 'custom') return false;
      if (route.page === 'profile') return p.pubkey === route.value;
      if (route.page === 'search') return (matchScores.get(p.id) ?? 0) > 0;
      return true;
    });
  }
  $: if (active && isFeedPage) {
    const muteSet = new Set($mutes);
    allowedCandidates = candidates.filter(p =>
      (route.page === 'profile' || (!$graphInfo[p.pubkey]?.muted && !muteSet.has(p.pubkey))) &&
      (route.page !== 'network' || ($graphInfo[p.pubkey]?.distance ?? 99) <= 2));
  }
  // Author queries include replies. Read a few more pages to fill the visible
  // list with top-level discussions, then let the reader choose to continue.
  $: if (pageVisible && route.page === 'profile' && !route.connections && $canSeeAuthor(route.value)
      && canFillHistory && allowedCandidates.length < limit) historyFeed?.more('automatic');
  $: hotActive = activeOrder === 'Hot' && isFeedPage;
  $: hotScope = hotActive ? `${route.page}:${route.value}:${feedScope}:${$account?.pubkey || 'guest'}:${hotRefresh}` : '';
  $: hotFollowSet = new Set($follows);
  $: if (mounted && active) setGraphRanking(hotActive && $hotPreferences.connectionStrength);
  $: if (mounted && active && hotActive) syncHotLinear({
    viewerPubkey: $account?.pubkey,
    enabled: $hotPreferences.personal,
    visible: pageVisible,
    posts: allowedCandidates,
    signals: $hotSignals,
    follows: hotFollowSet,
  });
  $: hotPersonalScores = active && hotActive && $hotPreferences.personal
    ? getHotPersonalScores($account?.pubkey, true, allowedCandidates, $hotSignals, hotFollowSet, $hotLinearVersion)
    : undefined;
  $: if (active && hotActive) hotOptions = {now:Date.now()/1000,signals:$hotSignals,follows:hotFollowSet,saved:visibleSaved,
    topic:route.page === 'topic' ? route.value : '', seen:new Set(seenHot),
    personal:hotPersonalScores?.size ? hotPersonalScores : undefined,
    distance:(key:string)=>$graphInfo[key]?.distance, knownBy:(key:string)=>$graphInfo[key]?.followedByFriends ?? 0,
    influence:$hotPreferences.connectionStrength ? (key:string)=>$graphInfo[key]?.influence : undefined};
  $: if (active && isFeedPage) baseHot = hotActive ? rankHot(allowedCandidates,hotOptions) : [];
  $: discoveryBase = active && hotActive && route.page === 'home'
    ? ($follows.length ? $follows : Object.keys($graphInfo).filter(key=>$graphInfo[key].distance===1))
    : [];
  $: discoveryActors = discoveryBase.length && $account?.pubkey && $hotPreferences.personal
    ? [$account.pubkey, ...discoveryBase]
    : discoveryBase;
  $: if(mounted) hotObserver.update(active && hotActive ? allowedCandidates.map(p=>p.id) : [],pageVisible ? hotScope : '',discoveryActors);
  $: hotInterest = active && hotActive ? hotQuery(route.page === 'topic' ? route.value : '', $hotPreferences.interests,visibleSaved) : '';
  $: aiHotActive = hotActive && ['home','topic'].includes(route.page) && pageVisible && $hotPreferences.ai;
  $: aiCandidates = aiHotActive ? hotCandidates(allowedCandidates,baseHot,hotInterest) : [];
  $: hotAssistance.update(aiHotActive ? hotInterest : '',aiCandidates,hotScope);
  $: if (active && isFeedPage) ranked = hotActive ? ($hotAssistance.scores.size ? rankHot(allowedCandidates,{...hotOptions,ai:$hotAssistance.scores}) : baseHot)
    : route.page === 'search' && activeOrder === 'Best match'
      ? rankSearchResults(allowedCandidates, matchScores, {
          now: searchTimeNow,
          follows: new Set($follows),
          distance: (key: string) => $graphInfo[key]?.distance,
          knownBy: (key: string) => $graphInfo[key]?.followedByFriends ?? 0,
        })
      : [...allowedCandidates].sort((a,b) => {
          const score = (p:Post) => activeOrder === 'New' ? p.created_at
            : ($likes[p.id]?.length || 0) + ($replyCounts.roots.get(p.id) || 0);
          return score(b)-score(a) || b.created_at-a.created_at || a.id.localeCompare(b.id);
        });
  $: if (active && isFeedPage) rankedById = new Map(ranked.map(p=>[p.id,p]));
  $: stableFeed = isFeedPage && route.page !== 'search';
  $: if (mounted) feedPresentation.update(`${activeOrder}:${feedScope}:${$account?.pubkey || 'guest'}:${$hotPreferences.personal ? 'p' : 'n'}:${$hotLinearReset}`,
    ranked.map(p=>p.id), stableFeed && pageVisible,
    hotActive && navigator.onLine !== false ? $hotSignals.some(signal=>rankedById.has(signal.target)) : undefined);
  $: searchPinKey = route.page === 'search'
    ? `${route.value}|${route.topic ?? ''}|${searchOrder}|${searchTime}|${related}|${$account?.pubkey || 'guest'}|${searchPinReset}`
    : '';
  $: searchPresentation = route.page === 'search'
    ? stabilizeSearch(searchPinKey, ranked, limit)
    : { items: ranked, updated: false };
  $: searchUpdateAvailable = route.page === 'search' && searchPresentation.updated;
  $: ordered = stableFeed ? $feedPresentation.ids.map(id=>rankedById.get(id)).filter((p):p is Post=>Boolean(p)) : searchPresentation.items;
  $: visible = ordered.slice(0,limit);
  function showUpdatedPosts() {
    feedPresentation.reveal();
    window.scrollTo({top:0,behavior:'instant'});
  }
  function refreshHot() {
    hotOptions={...hotOptions,now:Date.now()/1000};hotRefresh++;
    if ($hotPreferences.personal) {
      syncHotLinear({
        viewerPubkey: $account?.pubkey,
        enabled: true,
        visible: pageVisible,
        posts: allowedCandidates,
        signals: $hotSignals,
        follows: hotFollowSet,
        force: true,
      });
    }
    // Let the explicit refresh's ranking settle before one atomic replacement.
    tick().then(() => feedPresentation.reveal());
    refreshFeed();
    notify('Hot refreshed');
    window.scrollTo({top:0,behavior:'instant'});
  }
  $: if (mounted && active && isFeedPage)
    observeAuthors([
      ...(route.page === 'profile' ? [route.value] : []),
      ...candidates.slice(0, 240).map((p) => p.pubkey),
    ]);
  $: ids = (isFeedPage ? visible.slice(0, 48).map((p) => p.id) : []).sort().join(',');
  $: if (mounted) watch(active ? ids : '');
  $: discovered = route.page === 'topics' || route.page === 'search' ? [
    ...new Set([
      ...$seenTopics.map(t=>t.slug),
      ...topics.map((t) => t.slug),
    ]),
  ].filter(validTopic) : [];
  $: directoryTopic = topicSlug(directoryFilter.trim().replace(/^[tr]\//i,''));
  $: scopedHashtag = feedTopic && route.page === 'search' ? singleHashtag(route.value) : '';
  $: topicMatches = scopedHashtag && scopedHashtag !== feedTopic ? [scopedHashtag]
    : plan && !feedTopic ? searchTopics(plan, discovered) : [];
  const pageTitles: Record<string, string> = {
    home:'Home', following:'Following', network:'In network', saved:'Saved posts',
    settings:'Settings', notifications:'Notifications', topics:'Topics', search:'Search results', thread:'Discussion', wallet:'Wallet',
  };
  const pageSubtitles: Record<string, string> = {
    following:'Conversations from people you follow.',
    network:'People within two steps of your social graph.',
    saved:'Posts bookmarked in this browser.',
    notifications:'Replies, mentions, reactions, and tips for your profile.',
    topics:'Browse a topic or enter any tag to open it.',
  };
  $: title = route.page === 'home' ? 'Home'
    : selectedFeed ? selectedFeed.name
    : route.page === 'topic' ? 't/' + route.value
    : route.page === 'profile' ? (route.connections ? (route.connections === 'followers' ? 'Known followers' : 'Following') + ' · ' + profName : profName)
    : pageTitles[route.page] ?? 'Page not found';
  $: subtitle = route.page === 'custom' && selectedFeed ? feedSummary(selectedFeed)
    : route.page === 'search' ? (feedTopic ? 'Discussions in t/' + feedTopic + '.' : 'Discussions and topics.')
    : pageSubtitles[route.page] ?? '';
  $: if (active) document.title =
    (route.page === 'thread' && thread ? thread.title.slice(0, 70)
      : route.page === 'search' && route.value ? route.value.slice(0, 70) + (feedTopic ? ' · t/' + feedTopic : ' · Search')
      : title) +
    ' · Nostreddit';
  async function withBusy(key: string, work: () => Promise<void>, fallback: string) {
    if (busy.has(key)) return;
    busy = new Set(busy).add(key);
    try { await work(); }
    catch (e) { notify(e instanceof Error ? e.message : fallback); }
    finally { const next = new Set(busy); next.delete(key); busy = next; }
  }
  async function action(kind: string, p: Post) {
    if (kind === 'save') {
      const exists = savedIds.has(p.id);
      saved = exists ? saved.filter(x => x.id !== p.id) : [p, ...saved].slice(0, 250);
      writeLocal('saved', saved);
      if (!exists && $hotPreferences.personal) recordHotEngagement($account?.pubkey, p, 'save');
      notify(exists ? 'Bookmark removed' : 'Post saved');
      return;
    }
    if (kind === 'share' || kind === 'copy-link') {
      const topic = feedTopic || route.topic;
      const url = location.origin + postUrl(p.id, topic && matchesTopic(p,topic) ? topic : undefined);
      if (kind === 'share' && navigator.share) {
        try { await navigator.share({url}); return; }
        catch (error) { if (error instanceof Error && error.name === 'AbortError') return; }
      }
      try { await navigator.clipboard.writeText(url); notify('Post link copied'); }
      catch { window.prompt('Copy post link', url); }
      return;
    }
    if (kind === 'upvotes' || kind === 'tips') { reactionView = {post:p, tab:kind}; showModal('reactions'); return; }
    if (kind === 'zap') { zapPost = p; tipProfilePubkey = undefined; return; }
    if (!$account) { showModal('account'); return; }
    await withBusy(kind + p.id, async () => {
      if (kind === 'like') {
        if (($likes[p.id] || []).includes($account!.pubkey)) await unlike(p);
        else {
          await like(p);
          if ($hotPreferences.personal) recordHotEngagement($account?.pubkey, p, 'like');
        }
      }
    }, 'Could not publish your action.');
  }
  async function toggleFollow(key: string, enabled = !$follows.includes(key)) {
    if (!$account) { showAccountAfter = 'follow:' + key; showModal('account'); return; }
    await withBusy('follow', () => follow(key, enabled), 'Could not update follows.');
  }
  async function toggleMute(key: string) {
    if (!$account) { showModal('account'); return; }
    await withBusy('mute', async () => {
      const muted = $mutes.includes(key);
      await mute(key, !muted);
      notify(muted ? 'Author unmuted' : 'Author muted');
    }, 'Could not update mute list.');
  }
  function changeOrder(name: string) {
    if (selectedFeed && selectedFeed.id !== 'home' && $feedPreferences.some(feed => feed.id === selectedFeed.id)) {
      saveFeed({ ...selectedFeed, order: name as FeedOrder });
      return;
    }
    sorting = name;
    writeLocal('sort', name);
  }
</script>

{#snippet searchChip(id: string)}
  {#if searchTopic}
    <button class="search-topic" type="button" aria-label={'Remove t/' + searchTopic + ' from search'}
      title="Search all of Nostreddit" onclick={event => removeSearchTopic(event.currentTarget)}>
      <TopicIcon slug={searchTopic} small/><span {id} class="chip-name">t/{searchTopic}</span><Icon name="close" size={13}/>
    </button>
  {/if}
{/snippet}

{#snippet loading()}<p class="state loading-state" role="status">Loading…</p>{/snippet}

{#snippet componentError()}
  <p class="state" role="alert">Could not load this page.</p>
  <button class="outline compact" onclick={() => location.reload()}>Reload page</button>
{/snippet}

<svelte:document onvisibilitychange={() => documentVisible = document.visibilityState === 'visible'} />
<svelte:window onscroll={feedPresentation.viewportChanged} onresize={feedPresentation.viewportChanged} />

<header class="topbar">
  <div class="bar-inner">
    <button
      class="menu-button"
      aria-label={$unreadNotificationCount ? "Toggle navigation, " + $unreadNotificationCount + " unread notifications" : "Toggle navigation"}
      aria-expanded={menu}
      onclick={() => (menu = !menu)}
      ><Icon name={menu ? 'close' : 'menu'} />
      {#if $unreadNotificationCount && !menu}<span class="menu-unread" aria-hidden="true">{$unreadNotificationCount}</span>{/if}</button
    >
    <a class="brand" href="/" aria-label="Nostreddit home"
      ><Mark size={36} /><span>nostreddit<span class="brand-dot">.</span></span
      ></a
    >
    <form
      class="search-box"
      role="search"
      onsubmit={(e) => {
        e.preventDefault();
        submitSearch();
      }}
    >
      <Icon name="search" size={17} />{@render searchChip(chipId)}<input
        aria-label="Search Nostreddit"
        aria-describedby={searchTopic ? chipId : undefined}
        bind:this={searchInput}
        bind:value={search}
        onpaste={pasteSearch}
        placeholder={searchTopic ? 'Search this topic' : 'Search Nostreddit'}
        enterkeyhint="search"
      /><kbd>/</kbd>
    </form>
    <div class="header-actions">
      <button class="create-button" aria-label="Create post" onclick={()=>compose()}
        ><Icon name="plus" size={17} /><span>Create post</span></button
      >
      <button
        class="account-button"
        class:signed-in={!!$account}
        aria-label={$account ? displayName($account.pubkey, $profiles[$account.pubkey]) : 'Sign in'}
        aria-haspopup="dialog"
        onclick={() => {
          showAccountAfter = '';
          showModal('account');
        }}
      >
        {#if $account}
          <span class="account-avatar" aria-hidden="true"><ProxyAvatar pubkey={$account.pubkey} profile={$profiles[$account.pubkey]} size={28}/></span>
          <span class="account-name">{displayName($account.pubkey, $profiles[$account.pubkey])}</span>
        {:else}
          <Icon name="user" size={16}/><span>Sign in</span>
        {/if}
      </button>
    </div>
  </div>
</header>

<div class="shell" class:no-rail={route.page === 'settings' || route.page === 'wallet'}>
  {#if menu}<button
      class="drawer-backdrop"
      aria-label="Close navigation"
      onclick={() => (menu = false)}
    ></button>{/if}
  <aside class="left-nav" class:shown={menu} aria-label="Main navigation">
    <div class="nav-group">
      <div class="feed-nav-heading"><div class="side-label">FEEDS</div><button aria-label="Customize feeds" title="Customize feeds" onclick={() => customize()}><Icon name="settings" size={15}/></button></div>
      {#each $feedPreferences as item (item.id)}<a
          class="nav-row"
          class:has-count={item.id === 'notifications' && $unreadNotificationCount > 0}
          class:active={selectedFeed?.id === item.id}
          aria-current={selectedFeed?.id === item.id ? 'page' : undefined}
          href={feedPath(item)}><Icon name={feedIcon(item)} size={18} />{item.name}
          {#if item.id === 'notifications' && $unreadNotificationCount}
            <span class="unread-count" aria-label={$unreadNotificationCount + ' unread'}>{$unreadNotificationCount}</span>
          {/if}</a
        >{/each}
    </div>
    <div class="nav-group">
      <div class="side-label">TOPICS</div>
      <a class="nav-row" class:active={route.page === 'topics'} href="/topics"
        ><Icon name="compass" />Explore all</a
      >
      {#each topics.map((t) => t.slug) as slug (slug)}<a
          class="nav-row topic-row"
          class:active={route.page === 'topic' && route.value === slug}
          href={topicPath(slug)}><TopicIcon {slug} small />{slug}</a
        >{/each}
    </div>
    <a class="nav-row" class:active={route.page === 'wallet'} aria-current={route.page === 'wallet' ? 'page' : undefined} href="/wallet" data-testid="nav-wallet"><Icon name="wallet" size={18} />Wallet</a>
    <a class="nav-row" class:active={route.page === 'settings'} aria-current={route.page === 'settings' ? 'page' : undefined} href="/settings"><Icon name="settings" size={18} />Settings</a>
    {#if $pendingWrites.length}<a class="sync-link" href="/settings/account">{$pendingWrites.length} pending {$pendingWrites.length === 1 ? 'change' : 'changes'}</a>{/if}
    <div class="left-foot" role="status">
      <span class="signal-dot" aria-hidden="true"
        class:offline={$relayCounts.connected === 0}
        class:partial={$relayCounts.connected > 0 && $relayCounts.connected < $relayCounts.total}></span>
      {$relayCounts.connected}/{$relayCounts.total} {$relayCounts.total === 1 ? 'relay' : 'relays'} connected
    </div>
  </aside>
  <main tabindex="-1">
    {#if route.page === 'topic'}
      <div class="mobile-topic-intro">
        <TopicIntro {title}/>
      </div>
    {:else if ['following', 'network', 'saved', 'custom'].includes(route.page) && selectedFeed}
      <section class="hero">
        <div class="hero-content">
          <div class="hero-kicker">
            <span></span>PERSONAL FEED
          </div>
          <h1>{title}</h1>
          <p>{subtitle}</p>
          <button class="edit-feed" onclick={() => customize(selectedFeed)}><Icon name="edit" size={13}/>Edit feed</button>
        </div>
      </section>
    {:else if ['topics', 'search', 'notifications'].includes(route.page)}
      <div class="page-head">
        <div class="eyebrow">
          {route.page === 'topics' ? 'DIRECTORY' : 'DISCOVERY'}
        </div>
        <h1>{title}</h1>
        {#if route.page === 'search'}
          <p class="search-summary">{route.value ? '“' + route.value + '” · ' : ''}{subtitle}</p>
          <form class="refine-search" aria-label="Refine search" onsubmit={e => { e.preventDefault(); submitSearch(); }}>
            {@render searchChip(chipId+'-refine')}
            <input aria-label="Refine search" aria-describedby={searchTopic ? chipId+'-refine' : undefined}
              bind:value={search} onpaste={pasteSearch} placeholder="Search discussions" enterkeyhint="search"/>
            <button type="submit" aria-label="Search discussions"><Icon name="search" size={18}/></button>
          </form>
        {:else}<p>{subtitle}</p>{/if}
      </div>
    {/if}
    {#if route.connections}
      {#key route.value + route.connections}
        {#await import('./components/ProfileConnections.svelte')}{@render loading()}
        {:then {default: ProfileConnections}}<ProfileConnections pubkey={route.value} direction={route.connections}/>
        {:catch}{@render componentError()}{/await}
      {/key}
    {:else if route.page === 'wallet'}
      {#await import('./components/WalletPage.svelte')}{@render loading()}
      {:then {default: WalletPage}}<WalletPage />
      {:catch}{@render componentError()}{/await}
    {:else if route.page === 'settings'}
      {#await import('./components/SettingsPage.svelte')}{@render loading()}
      {:then {default: SettingsPage}}<SettingsPage {active} tab={route.value as SettingsTab | ''} {sorting} {showPreviews} onOrderChange={changeOrder}
        onSignOut={showProfileSignOut}
        onPreviewsChange={(value) => { showPreviews = value; writeLocal('showPreviews', value); }} />
      {:catch}{@render componentError()}{/await}
    {:else if route.page === 'notifications'}
      {#await import('./components/Notifications.svelte')}{@render loading()}
      {:then {default: Notifications}}<Notifications active={pageVisible && !modal && !menu} onSignIn={() => showModal('account')} />
      {:catch}{@render componentError()}{/await}
    {:else if route.page === 'topics'}
      <label class="directory-input"
        ><Icon name="search" /><input
          bind:value={directoryFilter}
          placeholder="Find or open a topic"
          aria-label="Find or open a topic"
        /></label
      >
      <section class="directory">
        {#each discovered
          .filter((s) => s.includes(directoryFilter
                .trim()
                .toLowerCase()
                .replace(/^(?:[tr]\/|#)/, '')))
          .slice(0, 80) as slug}
          <div class="directory-row">
            <a href={topicPath(slug)}
              ><TopicIcon {slug} />
              <div>
                <strong>{slug}</strong>
              </div></a
            >
          </div>
        {/each}
        {#if directoryTopic && !discovered.includes(directoryTopic)}<a
            class="new-topic"
            href={topicPath(directoryTopic)}
            >Open {directoryTopic}
            <Icon name="next" size={15} /></a
          >{/if}
      </section>
    {:else if route.page === 'thread'}
      <a class="back-link" data-history-back={returnTo ? 'true' : undefined} href={returnTo ?? (threadTopic ? topicPath(threadTopic) : '/')}
        ><Icon name="back" size={15} />{returnTo ? 'Back' : thread
          ? 't/' + threadTopic
          : 'Home feed'}</a
      >
      {#if thread}
        {#if isEventId(thread.root)}<a class="back-link" href={postUrl(thread.root)}
            ><Icon name="comment" size={15} />View original discussion</a
          >{/if}
        {#if isEventId(thread.parent) && thread.parent !== thread.root}
          <a class="back-link" href={postUrl(thread.parent)}><Icon name="back" size={15}/>Parent comment</a>
        {/if}
        <Card
          active={mediaActive}
          post={thread}
          contextTopic={threadTopic}
          saved={savedIds.has(thread.id)}
          full
          onaction={action}
        />
        {#key thread.id}
          {#await import('./components/ThreadComments.svelte')}{@render loading()}
          {:then {default: ThreadComments}}<ThreadComments routeActive={active} {mediaActive} {thread} {saved} onaction={action} onSignIn={() => showModal('account')} {notify}/>
          {:catch}{@render componentError()}{/await}
        {/key}
      {:else if $hiddenPostIds.has(route.value) || saved.some(p => p.id === route.value && !$canSeeAuthor(p.pubkey))}
        <div class="empty loading-state"><Icon name="globe" size={28}/><h2>{$graphStatus === 'loading' ? 'Checking your network…' : 'Outside your graph settings'}</h2>
          <p>Visibility depends on the author’s follow distance and mutes.</p><a href="/settings/filters">Content filters</a></div>
      {:else}<div class="empty loading-state">
          <Icon name="comment" size={28} />
          <h2>Discussion not seen yet</h2>
          <a href="/">Back to the feed</a>
        </div>{/if}
    {:else if route.page === 'missing' || (route.page === 'custom' && !selectedFeed)}<div class="empty">
        <Icon name="compass" size={32} />
        <h1>{route.page === 'custom' ? 'Feed not found' : 'Page not found'}</h1>
        {#if route.page === 'custom'}<p>This feed isn’t saved in this browser.</p>{/if}
        <a class="primary" href="/">Back to the feed</a>
      </div>
    {:else}
      {#if route.page === 'profile'}<a class="back-link" href="/"
          ><Icon name="back" size={15} />Home feed</a
        >
              {#await import('./components/ProfileHeader.svelte')}
        <div class="profile-loading loading-state" role="status"><p class="state">Loading profile…</p></div>
      {:then {default: ProfileHeader}}
        <ProfileHeader {active} {mediaActive} pubkey={route.value} followBusy={busy.has('follow')} muteBusy={busy.has('mute')}
          onFollow={() => toggleFollow(route.value)} onMute={() => toggleMute(route.value)}
          onEdit={() => showModal('profile')}
          onTip={() => { tipProfilePubkey = route.value; zapPost = undefined; }}/>
      {:catch}
        {@render componentError()}
      {/await}
      {/if}
      {#if route.page === 'search'}
        {@const searchedProfile = !feedTopic ? (profileKeyFromPath(route.value) ?? resolvedAddressPubkey) : null}
        <div class="search-assist">
          <label><input type="checkbox" checked={related} onchange={e => {
            related = e.currentTarget.checked; writeLocal('relatedSearch', related);
          }}/> Match related meanings</label>
          <small role="status" class:loading-state={['loading','ranking'].includes($assistance.status)}>
            {({idle:'Keyword matches', loading:'Preparing on-device search…', ranking:'Finding related discussions…', ready:'Ranked on this device',
              unavailable:'On-device model unavailable. Showing keyword matches.'})[$assistance.status]}
          </small>
        </div>
        <div class="relay-search">
          {#if !searching}<button class="outline compact" disabled={route.value.length < 2} onclick={() => expandSearch()}><Icon name="search" size={15}/>{searchMessage ? 'Try again' : 'Search again'}</button>{/if}
          <small role="status" class:loading-state={searching}>{searching ? 'Searching discussions…' : searchMessage || (searched ? (ordered.length ? `Found ${ordered.length} matching discussion${ordered.length === 1 ? '' : 's'}.` : canSearchMore ? 'No matches in this batch. Load more to search older discussions.' : 'No matching discussions within your current filters.') : 'Enter at least two characters to search.')}</small>
        </div>
        {#if searchedProfile}
          {@const directMeta = $profiles[searchedProfile]}
          <a class="search-profile" href={profileUrl(searchedProfile)}>
            {#if resolvedAddressPubkey && searchedAddress}
              <ProxyAvatar pubkey={searchedProfile} profile={directMeta} size={32}/>
              <span class="search-profile-label">
                <strong>{$canSeeAuthor(searchedProfile) ? displayName(searchedProfile, directMeta) : searchedAddress.label}</strong>
                <small>{searchedAddress.label}</small>
              </span>
            {:else}
              <Icon name="user" /> Open Nostr profile
            {/if}
            <Icon name="next" size={15} />
          </a>
        {:else if searchedAddress && addressLookupState === 'loading'}
          <p class="quiet" role="status">Looking up {searchedAddress.label}…</p>
        {/if}
        {#if topicMatches.length}<div class="search-topics">{#each topicMatches as slug}<a href={topicPath(slug)}><TopicIcon {slug} small />{feedTopic ? 'Open ' : ''}t/{slug}</a>{/each}</div>{/if}
      {/if}
      {#if ['home','topic','following','network','custom'].includes(route.page)}<FeedComposer oncreate={compose}/>{/if}
      <div class="feed-heading">
        {#if route.page === 'home'}<h1 class="visually-hidden">Home feed</h1>{/if}
        {#if route.page === 'search'}
          <div class="search-controls">
            <select class="search-order" aria-label="Sort search results" bind:value={searchOrder}>
              {#each ['Best match','New','Top','Hot'] as order}<option value={order}>{order}</option>{/each}
            </select>
            <select class="search-order" aria-label="Time range" value={searchTime}
              onchange={e => changeSearchTime(e.currentTarget.value as SearchTimeRange)}>
              {#each searchTimeRanges as option}<option value={option.id}>{option.label}</option>{/each}
            </select>
          </div>
        {:else}
        <div class="sort-bar" role="group" aria-label="Sort discussions">
          {#each orders as o}<button
              class:selected={activeOrder === o.name}
              aria-pressed={activeOrder === o.name}
              onclick={() => changeOrder(o.name)}
              ><Icon name={o.icon} size={14} />{o.name}</button
            >{/each}
        </div>
        {/if}
        <button
          class="preview-toggle"
          aria-label="Show media previews"
          aria-pressed={showPreviews}
          title={showPreviews ? 'Hide media previews' : 'Show media previews'}
          onclick={() => {
            showPreviews = !showPreviews;
            writeLocal('showPreviews', showPreviews);
          }}
        ><Icon name="image" size={16} /><span>Previews</span></button>
      </div>
      {#if stableFeed}
        <div class="hot-controls">
          {#if hotActive && (route.page === 'home' || route.page === 'topic')}
          <a href="/settings/feeds" class="hot-status">{$hotPreferences.ai && hotInterest
            ? $hotAssistance.status === 'loading' ? 'Personalizing…' : $hotAssistance.status === 'ready' ? 'Personalized on this device'
              : $hotAssistance.status === 'unavailable' ? 'AI unavailable · social ranking' : 'Hot preferences'
            : 'Hot preferences'}</a>
          {:else}<span></span>{/if}
          {#if $feedPresentation.pending}<button class="pending-updates" onclick={showUpdatedPosts}>Show updated posts</button>
          {:else if hotActive && (route.page === 'home' || route.page === 'topic')}<button onclick={refreshHot}>Refresh Hot</button>{/if}
        </div>
      {:else if route.page === 'search'}
        <div class="hot-controls">
          <span></span>
          {#if searchUpdateAvailable}<button class="pending-updates" onclick={showUpdatedSearch}>Show updated results</button>{/if}
        </div>
      {/if}
      <section bind:this={feedList} use:watchFeedSize class="feed-list" aria-label="Discussions">
        {#each visible as p (p.id)}<Card
            active={mediaActive}
            contextTopic={feedTopic}
            {showPreviews}
            post={p}
            saved={savedIds.has(p.id)}
            onaction={action}
          />{:else}
          <!-- A connected relay can still be waiting for posts. Keep the delay
               for the entire empty interval, including loading/status changes. -->
          <!-- Posts held for their first ranked paint are not an empty feed. -->
          <div class="empty" style:display={stableFeed && ranked.length ? 'none' : undefined} class:loading-state={savedFeed ? saved.length > 0 : !followingFeed || !!$account}>
            <span class="empty-icon"><Icon name={savedFeed ? 'save' : followingFeed ? 'users' : 'wave'} size={24} /></span>
            {#if savedFeed && !saved.length}
              <h2>No saved posts yet</h2><p>Use the bookmark on any post to keep it here.</p><a href="/">Browse the feed</a>
            {:else if followingFeed && !$account}
              <h2>Your following feed</h2><p>Sign in to read posts from the people you follow.</p><button class="primary compact" onclick={() => showModal('account')}>Sign in</button>
            {:else if followingFeed && !$follows.length}
              <h2>You aren’t following anyone yet</h2><p>Follow people from their profiles to see their posts here.</p><a href="/">Explore the feed</a>
            {:else if followingFeed}
              <h2>No posts from follows yet</h2><p>Your filters may also hide some posts.</p><a href="/">Explore the feed</a>
            {:else if route.page === 'search'}
              <h2>{searching ? 'Looking for matches…' : 'No matching posts'}</h2><p>{searching ? 'Fetching discussions for your search.' : 'Try a different search or explore a topic.'}</p><a href="/topics">Browse topics</a>
            {:else if route.page === 'network' && $graphStatus === 'unavailable'}
              <h2>Social graph unavailable</h2><p>You can still browse all public discussions.</p><a href="/">Open home feed</a>
            {:else if selectedFeed && (route.page === 'custom' || selectedFeed.topics.length || selectedFeed.keywords.length || selectedFeed.exclude.length || selectedFeed.authors.length)}
              <h2>No posts match this feed yet</h2><p>Try adjusting your filters or check back for new discussions.</p><button class="outline compact" onclick={() => customize(selectedFeed)}>Edit feed</button>
            {:else}
              <h2>{route.page === 'topic' ? 'No discussions here yet' : 'Nothing seen yet'}</h2>
              {#if route.page === 'topic'}<p>Start a conversation in t/{route.value}.</p><button class="primary compact" onclick={()=>compose()}>Create a post</button>{:else}<a href="/topics">Explore topics</a>{/if}
            {/if}
          </div>{/each}
      </section>
      {#if ordered.length > limit}<button
          class="load-more outline"
          onclick={() => (limit += 24)}
          >Load more discussions <Icon name="down" size={15} /></button
        >{:else if route.page === 'topic' || (route.page === 'profile' && $canSeeAuthor(route.value))}
        {#if historyState === 'more' || historyState === 'retry' || (requestedOlder && historyState === 'loading')}
          <button class="load-more outline" disabled={historyState === 'loading'} onclick={loadMoreHistory}>
            {historyState === 'loading' ? 'Loading older discussions…' : historyState === 'retry' ? 'Retry loading discussions' : 'Load more discussions'}
            <Icon name="down" size={15}/>
          </button>
        {:else if requestedOlder && (historyState === 'end' || historyState === 'limited')}
          <div class="search-more"><p class="quiet" role="status">{historyState === 'end' ? 'No more discussions.' : 'Relay history limit reached.'}</p></div>
        {/if}
        {:else if route.page === 'search' && route.value.length >= 2 && searched && !searching && !searchMessage}
        <div class="search-more">
          {#if canSearchMore}
            <button class="load-more outline" disabled={searching} onclick={() => expandSearch(searched)}>
              Load more results
              <Icon name="down" size={15}/>
            </button>
            <small>Search older discussions.</small>
          {:else}<p class="quiet" role="status">No more results.</p>{/if}
        </div>
        {/if}
    {/if}
  </main>
  <aside class="right-rail" aria-label="Topic information">
    {#if route.page === 'topic'}
      <TopicIntro {title}/>
    {/if}
    <section class="rail-panel popular">
      <div class="rail-eyebrow"><Icon name="compass" size={14} /> DISCOVER</div>
      <h2>Explore topics</h2>
      {#each topics.slice(0, 4) as item}<a
          class="rail-topic"
          href={topicPath(item.slug)}
          ><TopicIcon slug={item.slug} />
          <div><strong>{item.slug}</strong></div>
          <Icon name="next" size={12} /></a
        >{/each}
      <a class="all-topics" href="/topics"
        >All topics <Icon name="next" size={14} /></a
      >
    </section>
    <div class="rail-footer">
      <a href="https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/nostreddit">git.iris.to</a>
      <a href="https://github.com/mmalmi/nostreddit">GitHub</a>
    </div>
  </aside>
</div>
{#if modal}
  <dialog
    bind:this={dialog}
    class="modal"
    class:post-modal={modal==='compose'}
    aria-label={({reactions:'Reactions', feeds:'Customize feeds', account:'Nostr profile', signout:'Nostr profile', compose:'Create post', zap:'Tip post'})[modal] ?? 'Edit profile'}
    oncancel={(e) => { e.preventDefault(); closeModal(); }}
    onpointerdown={event => { pressedBackdrop = onBackdrop(event); }}
    onpointercancel={() => { pressedBackdrop = false; }}
    onclick={event => { if (pressedBackdrop && onBackdrop(event)) closeModal(); pressedBackdrop = false; }}
  >
    <button class="modal-close" aria-label="Close dialog" onclick={closeModal}><Icon name="close" size={18} /></button>
    {#if modal === 'reactions' && reactionView}
      {#await import('./components/PostReactions.svelte')}{@render loading()}
      {:then {default: PostReactions}}<PostReactions post={reactionView.post} initialTab={reactionView.tab}/>
      {:catch}{@render componentError()}{/await}
    {:else if modal === 'feeds'}
      {#await import('./components/FeedManager.svelte')}{@render loading()}
      {:then {default: FeedManager}}<FeedManager initialFeed={editingFeed} ondone={closeModal}/>
      {:catch}{@render componentError()}{/await}
    {:else if modal === 'account' || modal === 'signout'}
      {#await import('./components/AccountPanel.svelte')}{@render loading()}
      {:then {default: AccountPanel}}<AccountPanel onclose={accountDone} {notify} {signOutProfileId} />
      {:catch}{@render componentError()}{/await}
    {:else if modal === 'compose' && $account}
      {#await import('./components/Composer.svelte')}{@render loading()}
      {:then {default: Composer}}<Composer initialTopic={route.page === 'topic' ? route.value : ''} initialMode={composeMode} owner={$account.pubkey} oncancel={closeModal}
        onpublish={(p) => { closeModal(); go(postUrl(p.id)); notify('Post saved'); }} />
      {:catch}{@render componentError()}{/await}
    {:else if modal === 'profile' && $account}
      {#await import('./components/EditProfile.svelte')}{@render loading()}
      {:then {default: EditProfile}}<EditProfile owner={$account.pubkey} ondone={() => { closeModal(); notify('Profile updated'); }} />
      {:catch}{@render componentError()}{/await}
    {/if}
  </dialog>
{/if}
{#if zapPost || tipProfilePubkey}
  {@const activeTipPubkey = zapPost ? zapPost.pubkey : tipProfilePubkey!}
  {#await import('./lib/ZapPanel.svelte') then {default: ZapPanel}}
    <ZapPanel
      event={zapPost?.event}
      recipientPubkey={activeTipPubkey}
      profile={$profiles[activeTipPubkey]}
      relays={relayUrls}
      sign={$account ? signEvent : undefined}
      targetLabel={zapPost ? zapPost.title.slice(0, 80) : undefined}
      onconfirmed={() => { if (zapPost && $hotPreferences.personal) recordHotEngagement($account?.pubkey, zapPost, 'zap'); }}
      onclose={() => { zapPost = undefined; tipProfilePubkey = undefined; }}
    />
  {/await}
{/if}
{#if toast}<div class="toast" role="status">
    {toast}<button
      aria-label="Dismiss notification"
      onclick={() => (toast = '')}><Icon name="close" size={14} /></button
    >
  </div>{/if}

<style>
  .feed-nav-heading{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
  .feed-nav-heading .side-label{margin-bottom:0}
  .feed-nav-heading button{display:flex;align-items:center;justify-content:center;width:28px;height:28px;color:var(--muted);border-radius:5px}
  .feed-nav-heading button:hover{background:var(--light);color:var(--accent)}
  .edit-feed{display:flex;align-items:center;gap:5px;margin-top:12px;font-size:12px;color:inherit;text-decoration:underline;text-underline-offset:3px}
  /* Match the header's reserved desktop/mobile layout while its code loads. */
  .profile-loading{box-sizing:border-box;border:1px solid var(--line);border-radius:13px;background:var(--paper)}
  .profile-loading::before{content:'';display:block;width:100%;aspect-ratio:4/1;min-height:96px;max-height:180px}
  .profile-loading > .state{box-sizing:border-box;min-height:372.75px;margin:0;padding:20px}

  .hot-controls{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:24px;margin:-4px 0 12px;font-size:12px;color:var(--muted)}
  .hot-status{color:var(--muted)}
  .hot-controls button{font-size:12px;color:var(--accent)}
  .pending-updates{display:inline-flex;align-items:center;gap:6px;font-weight:700}
  .pending-updates::before{content:'';width:7px;height:7px;border-radius:50%;background:light-dark(#bc3932,#ff8980)}
</style>
