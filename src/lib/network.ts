import { derived, get, readable, writable, type Writable } from 'svelte/store';
import type { EventTemplate } from 'nostr-tools/pure';
import { decode, nsecEncode } from 'nostr-tools/nip19';
import { readRawProfileFields } from '@iris/profile-events';
import {
  buildPollResponseEventDraft,
  parsePollResponseEvent,
  POLL_RESPONSE_KIND,
  type ParsedPoll,
} from '@iris/nostr-content/polls';
import type { NostrEvent, NostrFilter } from 'nostr-pubsub';
import { graphViewer, graphInfo, graphStatus, networkAuthors, observeEventAuthors, observeGraphEvent, observeDirectoryLists, observeProfile, profileRelations, setPendingEdges, setGraphPeers, setGraphRoot, setGraphRelays } from './graph';
import { asPost, discussionKinds, commentDraft, hexKey, pollDraft, postDraft, matchesTopic, mentionsTopic, resolveCommunityThreads, type Post } from './posts';
import { snapshotRoot, type RelationshipKind } from './graph-model';
import { authorPolicy, visibilitySettings } from './visibility';
import type { PostTipActor, ZapInvoice } from './zaps';
import { pendingWrites, outboxReady, outboxError, syncing, WriteSync } from './write-sync';
import { cacheOwnEvents, readOwnEvents, type Change } from './local-writes';
import { noExpansion } from './discovery/discussions';
import type { SearchCursors } from './discovery/relay-search';
import { relayUrls, type ContactQuery, type FeedPageEnd, type RelayConnection, type Request, type Response } from './relayTypes';
import { readStoredRelayUrls, validateRelayUrls } from './relay-settings';
import { readLocal, writeLocal } from './ui';
import { isBulkAddressed, isDirectNotificationReply } from './notification-audience';
import { groupNotifications, notificationAuthor, notificationPostId, notificationReadId, type InboxEvent } from './notification-groups';
import { loadInbox, rememberInbox, rememberSeen, previouslySeen, type InboxRecord } from './notification-history';
import { openFeedHistory, type FeedHistoryState } from './feed-history';
import { startTopicCatalog } from './topic-catalog-store';
import type { HotSignal } from './hot';
import { pairBunker, readBunkerSession, signWithBunker, type BunkerSession } from './bunker';
import {
  initSharedLoginFlag,
  sharedLogin,
  type SharedLoginAccount,
} from './sharedLogin';
export { relayUrls, pendingWrites, outboxReady, outboxError, syncing, type Post };
export { validateRelayUrls } from './relay-settings';

const relayStorageKey = 'nostreddit.relays.v1';
function savedRelays() {
  return readStoredRelayUrls(() => localStorage.getItem(relayStorageKey), relayUrls);
}
export const configuredRelays = writable(savedRelays());
export const relayConnections = writable<Record<string, RelayConnection>>({});
configuredRelays.subscribe(setGraphRelays);
export function saveRelays(input: string | readonly string[]) {
  const urls = validateRelayUrls(input);
  localStorage.setItem(relayStorageKey, urls.join('\n'));
  configuredRelays.set(urls);
  worker?.postMessage({type:'configure',urls} satisfies Request);
}

export interface Profile {name:string; about:string; picture:string; banner:string; website:string; lud16:string; lud06:string; nip05:string; display_name:string}
export interface Account {pubkey:string; method:'local'|'extension'|'bunker'|'shared'}
export const account = writable<Account|null>(null);
export const signerAuthUrl = writable('');
let bunkerSession: BunkerSession | undefined;
let signerRequests = new AbortController();
export function cancelSignerRequests() {
  signerRequests.abort(); signerRequests = new AbortController(); signerAuthUrl.set('');
}
const rawPosts = writable<Post[]>([]), rawComments = writable<Post[]>([]);
const rawProfiles = writable<Record<string,Profile>>({});
const rawLikes = writable<Record<string,string[]>>({});
const rawPollResponses = writable<Record<string,NostrEvent[]>>({});
const rawReceipts = writable<Record<string,NostrEvent[]>>({});
const reactionViewLimit = 1000;
const rawHotSignals = writable<HotSignal[]>([]);
export const follows = writable<string[]>([]), mutes = writable<string[]>([]);
export const relayCounts = derived([configuredRelays, relayConnections], ([urls, connections]) => ({
  connected: urls.filter(url => connections[url] === 'connected').length,
  total: urls.length,
}));
const rawNotifications = writable<NostrEvent[]>([]);
// Keep a separate bounded history for bulk posts. A run of suppressed
// notifications must not evict ordinary activity already in the inbox.
const bulkInboxPosts = writable<NostrEvent[]>([]);
const inboxReceipts = writable<NostrEvent[]>([]);
let relaySearchVersion = 0;
const relaySearchIds = new Set<string>();
let notificationOwner = '', pinnedThread = '', pinnedAuthor = '';
let pinnedHistory: {matches:(post:Post)=>boolean; limit:number} | undefined;
const roots = new Map<string,Post>(), replies = new Map<string,Post>();
const metadata = new Map<string,NostrEvent>(), contacts = new Map<string,NostrEvent>();
const muteEvents = new Map<string,NostrEvent>();
const reactions = new Map<string,Map<string,NostrEvent>>();
const reactionIds = writable(0);
const reactionTargets = new Map<string,string>();
const deleted = new Map<string,NostrEvent>();
const ownReactionTime = new Map<string,number>();
const keyStorage = 'nostreddit.account.v1';
let secret: Uint8Array | undefined;
let accountEpoch = 0;
const noop = () => {};
let pureMod: Promise<typeof import('nostr-tools/pure')> | undefined;
const loadPure = () => (pureMod ??= import('nostr-tools/pure'));
let verifyMod: Promise<typeof import('nostr-pubsub/verify')> | undefined;
const loadVerify = () => (verifyMod ??= import('nostr-pubsub/verify'));
let zapsMod: typeof import('./zaps') | undefined;
let zapsPromise: Promise<typeof import('./zaps')> | undefined;
const loadZaps = () => (zapsPromise ??= import('./zaps').then(mod => (zapsMod = mod)));
let pendingZaps: NostrEvent[] = [];
let zapsQueued = false;
function queueZap(event: NostrEvent) {
  if (pendingZaps.length < 2000) pendingZaps.push(event);
  if (zapsQueued) return;
  zapsQueued = true;
  void loadZaps().then(() => {
    zapsQueued = false;
    const batch = pendingZaps.splice(0);
    if (batch.length && active) apply(batch);
  }).catch(() => { zapsQueued = false; pendingZaps = []; });
}
const newest = (a:NostrEvent, b?:NostrEvent) => !b || a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

// Keep verified source records available to relay routing, replaceable-event merges and deletions.
// Public readers see a projection that changes immediately with graph settings and viewer identity.
const listRevision = writable(0);
const changesForViewer = derived([account,pendingWrites], ([session,rows]) =>
  rows.filter(row=>row.owner===session?.pubkey && row.change).map(row=>row.change!));
export const pendingPersonEdits = derived(changesForViewer, changes => changes.flatMap(change =>
  change.kind === 3 ? [{pubkey:change.key,followed:change.enabled}] : []));
export const viewerLists = derived([account,listRevision,changesForViewer], ([session, ,changes]) => {
  const viewer = session?.pubkey ?? snapshotRoot;
  const keys = (event?: NostrEvent) => new Set(event?.tags.filter(t => t[0] === 'p' && hexKey.test(t[1])).map(t => t[1]));
  const following = keys(contacts.get(viewer)), muted = keys(muteEvents.get(viewer));
  for (const change of changes) {
    if (change.kind === 0) continue;
    const list = change.kind === 3 ? following : muted;
    if (change.enabled) list.add(change.key); else list.delete(change.key);
  }
  return {viewer,follows:following,mutes:muted};
});
function syncKeys(store:Writable<string[]>, keys:Set<string>) {
  const next=[...keys], prev=get(store);
  if (next.length !== prev.length || next.some((key,i)=>key!==prev[i])) store.set(next);
}
export const canSeeAuthor = derived([viewerLists, visibilitySettings, graphViewer, graphInfo, graphStatus],
  ([lists, options, graphRoot, info, status]) => {
    const sameViewer = lists.viewer === graphRoot;
    return authorPolicy(lists, options, sameViewer ? info : {}, sameViewer && status === 'ready');
  });
function visibleList<T extends {pubkey:string}>(raw: Writable<T[]>) {
  return derived([raw, canSeeAuthor], ([items, allowed]) => items.filter(item => allowed(item.pubkey)));
}
export const posts = visibleList(rawPosts), comments = visibleList(rawComments);
export const replyCounts = derived(comments, items => {
  const byRoot = new Map<string, number>(), byParent = new Map<string, number>();
  for (const c of items) {
    if (c.root) byRoot.set(c.root, (byRoot.get(c.root) ?? 0) + 1);
    if (c.parent) byParent.set(c.parent, (byParent.get(c.parent) ?? 0) + 1);
  }
  return { roots: byRoot, parents: byParent };
});
export const pendingEventIds = derived(pendingWrites, rows => {
  const ids = new Set<string>();
  for (const row of rows) if (row.event) ids.add(row.event.id);
  return ids;
});
export const profiles = derived([rawProfiles, canSeeAuthor, changesForViewer, account], ([items, allowed,changes,session]) => {
  const visible = Object.fromEntries(Object.entries(items).filter(([key]) => allowed(key)));
  if (session) for (const change of changes) if (change.kind===0) {
    const profile = {...emptyProfile,...visible[session.pubkey]};
    for (const key of Object.keys(emptyProfile) as (keyof Profile)[]) if (Object.hasOwn(change.fields, key)) {
      const field = change.fields[key];
      const value = change.encoding === 'raw-json' && typeof field === 'string' ? JSON.parse(field) : field;
      profile[key] = typeof value === 'string' ? value : '';
    }
    visible[session.pubkey] = profile;
  }
  return visible;
});
const verifiedTipEndpoints = writable(new Map<string, string>());
let hadIncomingTips = false;
const incomingTips = derived([inboxReceipts, profiles, account, verifiedTipEndpoints], ([receipts, known, viewer, verified], set) => {
  let current = true;
  if (!viewer || !receipts.length) {
    if (hadIncomingTips) { hadIncomingTips = false; set([]); }
    return;
  }
  void loadZaps().then(zaps => {
    if (!current) return;
    const endpoint = zaps.lightningEndpoint(known[viewer.pubkey]);
    if (!endpoint) { if (hadIncomingTips) { hadIncomingTips = false; set([]); } return; }
    const show = (payments: Awaited<ReturnType<typeof zaps.receivedTips>>) => {
      if (!current) return;
      const rows = payments.filter(tip => tip.sender !== viewer.pubkey).map(({event, ...tip}) => ({...event, tip}));
      if (rows.length || hadIncomingTips) { hadIncomingTips = rows.length > 0; set(rows); }
    };
    show(zaps.restoredTips(viewer.pubkey, endpoint, receipts, verified));
    if (receipts.some(event => verified.get(event.id) !== endpoint)) {
      void zaps.receivedTips(viewer.pubkey, endpoint, receipts, verified).then(payments => {
        if (!current) return;
        if (payments.some(({event}) => verified.get(event.id) !== endpoint)) {
          verifiedTipEndpoints.set(new Map(payments.map(({event}) => [event.id, endpoint])));
        } else show(payments);
      }).catch(noop);
    }
  }).catch(noop);
  return () => { current = false; };
}, [] as InboxEvent[]);
let hadBulkInbox = false;
const allowedBulkInboxPosts = derived([bulkInboxPosts, viewerLists, rawPosts, rawComments], ([candidates, lists], set) => {
  if (!candidates.length) { if (hadBulkInbox) { hadBulkInbox = false; set([]); } return; }
  hadBulkInbox = true;
  const authorOf = (id: string) => (roots.get(id) ?? replies.get(id))?.pubkey;
  set(candidates.filter(event => lists.follows.has(event.pubkey) || isDirectNotificationReply(event, lists.viewer, authorOf)));
}, [] as NostrEvent[]);
let hadNotifications = false;
export const notifications = derived([rawNotifications, allowedBulkInboxPosts, incomingTips, canSeeAuthor, account], ([events, bulkPosts, tips, allowed, viewer], set) => {
  if (!viewer) { if (hadNotifications) { hadNotifications = false; set([]); } return; }
  const list = [...events, ...bulkPosts, ...tips].filter(event => {
    const author = notificationAuthor(event);
    return (author === null || allowed(author)) && event.tags.some(tag => tag[0] === 'p' && tag[1] === viewer.pubkey);
  }).sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id)).slice(0,100);
  if (list.length || hadNotifications) { hadNotifications = list.length > 0; set(list); }
}, [] as InboxEvent[]);
export const notificationGroups = derived(notifications, groupNotifications);
const readNotificationIds = writable(new Set<string>());
export const unreadNotificationIds = derived([notifications, readNotificationIds], ([events, read]) =>
  new Set(events.filter(event => !read.has(notificationReadId(event))).map(notificationReadId)));
export const unreadNotificationCount = derived([notificationGroups, unreadNotificationIds], ([groups, unread]) =>
  groups.filter(group => group.events.some(event => unread.has(notificationReadId(event)))).length);
function filterRecord<T>(items: Record<string, T[]>, keep: (item: T) => boolean, prev: Record<string, T[]>): Record<string, T[]> {
  const next: Record<string, T[]> = {};
  for (const [id, list] of Object.entries(items)) {
    const filtered = list.filter(keep);
    const old = prev[id];
    next[id] = old && old.length === filtered.length && old.every((item, i) => item === filtered[i]) ? old : filtered;
  }
  return next;
}
let prevLikes: Record<string, string[]> = {};
export const likes = derived([rawLikes, canSeeAuthor], ([items, allowed]) =>
  (prevLikes = filterRecord(items, allowed, prevLikes)));
let prevPollResponses: Record<string, NostrEvent[]> = {};
export const pollResponses = derived([rawPollResponses, canSeeAuthor], ([items, allowed]) =>
  (prevPollResponses = filterRecord(items, event => allowed(event.pubkey), prevPollResponses)));

const tipActors = new WeakMap<NostrEvent, PostTipActor | null>();
function cachedTipActor(receipt: NostrEvent): PostTipActor | null {
  if (tipActors.has(receipt)) return tipActors.get(receipt)!;
  const actor = zapsMod ? zapsMod.postTipActor(receipt) : null;
  if (zapsMod) tipActors.set(receipt, actor);
  return actor;
}
let prevReceipts: Record<string, NostrEvent[]> = {};
export const receipts = derived([rawReceipts, canSeeAuthor], ([items, allowed]) =>
  (prevReceipts = filterRecord(items, event => {
    const actor = cachedTipActor(event);
    return actor !== null && (actor.sender === null || allowed(actor.sender));
  }, prevReceipts)));
export const hotSignals = derived([rawHotSignals,comments,canSeeAuthor], ([signals,replies,allowed]) => [
  ...signals.filter(signal=>allowed(signal.actor)),
  ...replies.flatMap(reply=>[...new Set([reply.root,reply.parent])].filter(Boolean)
    .map(target=>({target,actor:reply.pubkey,at:reply.created_at,kind:'reply' as const}))),
]);
export const hiddenPostIds = derived([rawPosts, rawComments, canSeeAuthor], ([roots, replies, allowed]) =>
  new Set([...roots, ...replies].filter(post => !allowed(post.pubkey)).map(post => post.id)));

// Paying an invoice is an explicit user action, including guest zaps from an ephemeral key.
// Confirm it only against the exact signed request and provider; never expose raw receipt records.
export function watchZapPayment(id: string, zap: ZapInvoice, set: (confirmed:boolean) => void) {
  let paid = false, live = true;
  const check = (records: Record<string, NostrEvent[]>) => {
    if (paid || !live) return;
    const list = records[id];
    if (!list?.length) { set(false); return; }
    if (!zapsMod) { void loadZaps().then(() => check(get(rawReceipts))); return; }
    paid = list.some(event => event.pubkey === zap.provider &&
      event.tags.some(t => t[0] === 'description' && t[1] === zap.description) && zapsMod!.matchesZapReceipt(event, zap));
    set(paid);
  };
  const unsub = rawReceipts.subscribe(check);
  return () => { live = false; unsub(); };
}

function jsonObject(input:string): Record<string,unknown> {
  try { const value = JSON.parse(input); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  catch { return {}; }
}
const emptyProfile: Profile = {name:'',about:'',picture:'',banner:'',website:'',lud16:'',lud06:'',nip05:'',display_name:''};
function readProfile(event:NostrEvent) {
  const raw = jsonObject(event.content), clean = {...emptyProfile};
  for (const key of Object.keys(clean) as (keyof Profile)[]) {
    if (typeof raw[key] === 'string') clean[key] = (raw[key] as string).slice(0,5000);
  }
  return clean;
}
function ordered(map: Map<string,Post>, limit:number) {
  const result = [...map.values()].sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id));
  if (result.length <= limit) return result;
  const retained = new Set(result.filter(p => p.id===pinnedThread || p.root===pinnedThread && !!pinnedThread ||
    p.parent===pinnedThread && !!pinnedThread || p.pubkey===pinnedAuthor).slice(0,160).map(p=>p.id));
  if (pinnedHistory) {
    for (const post of result.filter(pinnedHistory.matches).slice(0,pinnedHistory.limit)) retained.add(post.id);
  }
  for (const id of relaySearchIds) if (map.has(id)) retained.add(id);
  if (map.has(pinnedThread)) retained.add(pinnedThread);
  for (const post of result) {
    if (retained.size < limit) retained.add(post.id);
    else if (!retained.has(post.id)) map.delete(post.id);
  }
  return result.filter(p=>map.has(p.id));
}
function trimRecord<T>(record:Record<string,T>, limit:number) {
  const keys = Object.keys(record);
  for (const key of keys.slice(0,Math.max(0,keys.length-limit))) delete record[key];
}
function addInboxEvents(store: Writable<NostrEvent[]>, events: NostrEvent[]) {
  if (!events.length) return;
  const previous = get(store), byId = new Map(previous.map(e => [e.id, e]));
  for (const event of events) byId.set(event.id, event);
  if (byId.size !== previous.length) {
    store.set([...byId.values()].sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id)).slice(0,100));
  }
}
function apply(events:NostrEvent[]) {
  const viewer = get(account)?.pubkey;
  const authors = new Set<string>();
  for (const event of events) {
    if (event.kind === 9735) {
      if (!zapsMod) { queueZap(event); continue; }
      const sender = cachedTipActor(event)?.sender;
      if (sender) authors.add(sender);
    } else if ([0,7,POLL_RESPONSE_KIND,...discussionKinds].includes(event.kind)) authors.add(event.pubkey);
  }
  if (authors.size) observeEventAuthors([...authors]);
  if (notificationOwner && viewer === notificationOwner) {
    const addressed = events.filter(e => e.tags.some(t => t[0] === 'p' && t[1] === notificationOwner));
    const posts = addressed.filter(e => [1,7,1111].includes(e.kind) && e.pubkey !== notificationOwner);
    addInboxEvents(rawNotifications, posts.filter(e => !isBulkAddressed(e)));
    addInboxEvents(bulkInboxPosts, posts.filter(isBulkAddressed));
    addInboxEvents(inboxReceipts, addressed.filter(e => e.kind === 9735));
  }
  let rootsDirty = false, repliesDirty = false, profilesDirty = false, likesDirty = false, pollsDirty = false, hotDirty = false, listsDirty = false, reactionsAdded = false;
  const changedReceipts = new Set<string>();
  const ps = get(rawProfiles), ls = get(rawLikes), pr = get(rawPollResponses), rs = get(rawReceipts);
  for (const event of events) {
    if (event.kind === 3 || event.kind === 10000) observeGraphEvent(event);
    if (event.kind === 3 && event.pubkey === viewer && newest(event,contacts.get(event.pubkey))) {
      contacts.set(event.pubkey,event);
      listsDirty = true;
      void cacheOwnEvents([event]).catch(noop);
    } else if (event.kind === 10000 && event.pubkey === (viewer ?? snapshotRoot) && newest(event,muteEvents.get(event.pubkey))) {
      muteEvents.set(event.pubkey,event);
      listsDirty = true;
      if (event.pubkey === viewer) void cacheOwnEvents([event]).catch(noop);
    } else if (event.kind === 0 && newest(event,metadata.get(event.pubkey))) {
      metadata.set(event.pubkey,event); ps[event.pubkey] = readProfile(event); profilesDirty = true;
      if (event.pubkey === viewer) void cacheOwnEvents([event]).catch(noop);
    } else if (event.kind === 5) {
      for (const tag of event.tags.filter(t => t[0] === 'e' && hexKey.test(t[1]))) {
        const key = event.pubkey+':'+tag[1], prior = deleted.get(key);
        if (prior && !newest(event,prior)) continue;
        deleted.set(key,event);
        const root = roots.get(tag[1]), comment = replies.get(tag[1]);
        if (root?.pubkey === event.pubkey && root.created_at <= event.created_at) { roots.delete(root.id); rootsDirty = true; }
        if (comment?.pubkey === event.pubkey && comment.created_at <= event.created_at) { replies.delete(comment.id); repliesDirty = true; }
        const target = reactionTargets.get(tag[1]);
        const entries = target && reactions.get(target);
        const reaction = entries && entries.get(tag[1]);
        if (!target || !entries || !reaction || reaction.pubkey !== event.pubkey || reaction.created_at > event.created_at) continue;
        reactionTargets.delete(reaction.id);
        entries.delete(reaction.id);
        if (![...entries.values()].some(r => r.pubkey === event.pubkey)) {
          ls[target] = (ls[target] || []).filter(k => k !== event.pubkey);
          likesDirty = true;
        }
      }
      while (deleted.size > 3000) deleted.delete(deleted.keys().next().value!);
    } else if (event.kind === 7 || event.kind === 9735) {
      const target = event.tags.filter(t => t[0] === 'e' && hexKey.test(t[1])).at(-1)?.[1];
      if (!target) continue;
      if (event.kind === 7 && ['', '+'].includes(event.content)) {
        if (event.pubkey === viewer) {const key=event.pubkey+':'+target; ownReactionTime.set(key,Math.max(ownReactionTime.get(key) ?? 0,event.created_at));}
        const tombstone = deleted.get(event.pubkey+':'+event.id);
        if (tombstone && tombstone.created_at >= event.created_at) continue;
        const entries = reactions.get(target) || new Map<string,NostrEvent>();
        if (!entries.has(event.id) && entries.size < reactionViewLimit) {
          entries.set(event.id,event); reactions.set(target,entries); reactionTargets.set(event.id,target);
          hotDirty = true;
          reactionsAdded = true;
          if (!ls[target]?.includes(event.pubkey)) { ls[target] = [...(ls[target] || []),event.pubkey]; likesDirty = true; }
        }
      } else if (event.kind === 9735 && zapsMod && cachedTipActor(event) && !rs[target]?.some(receipt => receipt.id === event.id)) {
        rs[target] = [...(rs[target] || []),event];
        changedReceipts.add(target);
      }
    } else if (event.kind === POLL_RESPONSE_KIND) {
      const parsedVote = parsePollResponseEvent(event);
      if (!parsedVote) continue;
      const tombstone = deleted.get(event.pubkey+':'+event.id);
      if (tombstone && tombstone.created_at >= event.created_at) continue;
      const existing = pr[parsedVote.pollId] ?? [];
      if (!existing.some(vote => vote.id === event.id) && existing.length < reactionViewLimit) {
        pr[parsedVote.pollId] = [...existing, event];
        pollsDirty = true;
      }
    } else if (!roots.has(event.id) && !replies.has(event.id)) {
      const tombstone = deleted.get(event.pubkey+':'+event.id);
      if (tombstone && tombstone.created_at >= event.created_at) continue;
      const post = asPost(event);
      if (!post) continue;
      if (post.parent) { replies.set(post.id,post); repliesDirty = true; }
      else { roots.set(post.id,post); rootsDirty = true; }
    }
  }
  if (listsDirty) listRevision.update(n => n + 1);
  if (reactionsAdded) reactionIds.update(count => count + 1);
  if (rootsDirty) rawPosts.set(ordered(roots,700));
  if (repliesDirty) {
    resolveCommunityThreads(replies);
    rawComments.set(ordered(replies,1400));
  }
  if (profilesDirty) {
    while (metadata.size > 1500) {
      const key = metadata.keys().next().value!;
      if (key === viewer) { const own = metadata.get(key)!; metadata.delete(key); metadata.set(key,own); continue; }
      metadata.delete(key); delete ps[key];
    }
    rawProfiles.set(ps);
  }
  if (likesDirty || reactionTargets.size > 4000) {
    trimRecord(ls,1200);
    for (const [key,entries] of reactions) {
      if (ls[key]) continue;
      for (const id of entries.keys()) reactionTargets.delete(id);
      reactions.delete(key);
    }
    while (reactionTargets.size > 4000) {
      const [id,key] = reactionTargets.entries().next().value!;
      reactionTargets.delete(id);
      const entries = reactions.get(key), old = entries?.get(id);
      entries?.delete(id);
      if (old && entries && ![...entries.values()].some(e=>e.pubkey===old.pubkey))
        ls[key] = (ls[key] || []).filter(k=>k !== old.pubkey);
    }
    rawLikes.set(ls);
  }
  if (pollsDirty) {
    trimRecord(pr, 600);
    rawPollResponses.set({...pr});
  }
  if (changedReceipts.size) {
    for (const id of changedReceipts) {
      rs[id].sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id));
      if (rs[id].length > reactionViewLimit) rs[id].length = reactionViewLimit;
    }
    trimRecord(rs,600);
    // A few busy posts can use a larger share of the existing receipt budget.
    const histories = Object.entries(rs);
    let count = histories.reduce((sum,[,events]) => sum + events.length, 0);
    for (const [id, events] of histories) {
      if (count <= 96_000) break;
      delete rs[id];
      count -= events.length;
    }
    rawReceipts.set(rs);
  }
  if (likesDirty || changedReceipts.size || hotDirty) {
    const signals:HotSignal[]=[];
    for(const [target,entries] of reactions) {
      const people=new Map<string,number>();
      for(const event of entries.values()) people.set(event.pubkey,Math.min(people.get(event.pubkey)??Infinity,event.created_at));
      for(const [actor,at] of people) signals.push({target,actor,at,kind:'like'});
    }
    for(const [target,events] of Object.entries(rs)) for(const event of events) {
      const actor=cachedTipActor(event)?.sender;if(actor) signals.push({target,actor,at:event.created_at,kind:'zap'});
    }
    rawHotSignals.set(signals);
  }
}

type Interest = Extract<Request,{type:'watch'}>;
const interests = new Map<number,Interest>();
const historyPages = new Map<number,(page:FeedPageEnd)=>void>();
type Result = Extract<Response,{type:'result'}>;
const waiting = new Map<number,{resolve:(result:Result)=>void; reject:(reason:Error)=>void; found?:(events:NostrEvent[])=>void}>();
let seq = 0, worker: Worker|undefined, active = false, watching = false;
function shutdown() {
  worker?.terminate(); worker = undefined; watching = false;
  relayConnections.set({});
  for (const {reject} of waiting.values()) reject(new Error('The connection closed. Please try again.'));
  waiting.clear();
}
function visible() { return document.visibilityState !== 'hidden'; }
function connect() {
  if (worker) return worker;
  const next = new Worker(new URL('./relay.worker.ts', import.meta.url), {type:'module'});
  worker = next;
  next.postMessage({type:'configure',urls:get(configuredRelays)} satisfies Request);
  next.onmessage = ({data}:MessageEvent<Response>) => {
    if (worker !== next) return;
    if (data.type === 'events') apply(data.events);
    else if (data.type === 'feedPageEnd') historyPages.get(data.id)?.(data.page);
    else if (data.type === 'status') relayConnections.set(data.relays);
    else if (data.type === 'found') waiting.get(data.id)?.found?.(data.events);
    else {
      const pending = waiting.get(data.id); waiting.delete(data.id);
      if (data.error) pending?.reject(new Error(data.error));
      else pending?.resolve(data);
      if (!visible() && !waiting.size) shutdown();
    }
  };
  next.onerror = () => {
    if (worker !== next) return;
    shutdown();
    for (const done of [...historyPages.values()]) done({state:'retry'});
  };
  watching = visible();
  if (watching) for (const interest of interests.values()) next.postMessage(interest);
  return next;
}
function watch(filters:NostrFilter[], live = false, historyPage?: {relay:string; done:(page:FeedPageEnd)=>void}) {
  if (!filters.length) return noop;
  const id = ++seq, interest:Interest = {type:'watch',id,filters,live,historyRelay:historyPage?.relay};
  if (historyPage) historyPages.set(id,historyPage.done);
  if (active && visible()) {
    const existing = worker;
    if (!existing) connect();
    worker?.postMessage(interest);
  }
  interests.set(id,interest);
  return () => { interests.delete(id); historyPages.delete(id); worker?.postMessage({type:'close',id} satisfies Request); };
}
type RequestPayload = ContactQuery|{type:'publish';event:NostrEvent}|{type:'latest';kind:number;pubkey:string}|
  Omit<Extract<Request,{type:'search'}>,'id'>;
// `found` receives results while relays are still answering; the promise only
// settles the request's bookkeeping once its history has finished.
function requestResult(payload: RequestPayload, found?: (events:NostrEvent[])=>void) {
  return new Promise<Result>((resolve,reject) => {
    const id = ++seq;
    let owner:Worker;
    try { owner = connect(); } catch { reject(new Error('Nostr connections are unavailable in this browser.')); return; }
    waiting.set(id,{resolve,reject,found}); owner.postMessage({...payload,id});
  });
}
function request(payload: RequestPayload, found?: (events:NostrEvent[])=>void) {
  return requestResult(payload,found).then(result => result.events);
}

const localSync = new WriteSync({
  current:()=>get(account)?.pubkey ?? '',
  apply,
  sign:signEvent,
  baseline:(owner,kind)=>(kind===0 ? metadata : kind===3 ? contacts : muteEvents).get(owner),
  latest:(pubkey,kind)=>request({type:'latest',pubkey,kind}),
  send:event=>request({type:'publish',event}),
});
export function retrySync() { return localSync.retry(); }
export function clearRelaySearch() { relaySearchVersion++; relaySearchIds.clear(); }
// Matches reach `found` as each relay delivers them. The returned promise ends
// the page: it carries where older results continue, never the results themselves.
export async function searchRelays(query: string, expansion = noExpansion, cursors?: SearchCursors,
    found: (ids:Set<string>)=>void = noop, topic?: string, since?: number) {
  const version = ++relaySearchVersion;
  const replaced = {ids:new Set<string>(),cursors:[] as SearchCursors};
  const show = (events:NostrEvent[]) => {
    if (version !== relaySearchVersion || !events.length) return;
    for (const event of events) relaySearchIds.add(event.id);
    while (relaySearchIds.size > 700) relaySearchIds.delete(relaySearchIds.values().next().value!);
    apply(events);
    found(new Set(relaySearchIds));
  };
  let next: SearchCursors;
  try {
    const result = await requestResult({type:'search',query,expansion,cursors,topic,since},show);
    show(result.events);
    next = result.cursors ?? [];
  } catch (error) {
    if (version !== relaySearchVersion) return replaced;
    throw error;
  }
  if (version !== relaySearchVersion) return replaced;
  return {ids:new Set(relaySearchIds),cursors:next};
}

export const homeTopics = ['nostr','bitcoin','technology','art','photography','music','science','gaming','books','asknostr','memes','general'];
export function loadHome(live = true) {
  return watch([{kinds:discussionKinds, '#t':homeTopics, limit:80}], live);
}
export function start(preloadHome = true) {
  active = true;
  const stopTopicCatalog = startTopicCatalog(posts,comments,canSeeAuthor,observeEventAuthors);
  const stopOutbox = localSync.start();
  restoreAccount();
  const localLists = viewerLists.subscribe(lists => {
    syncKeys(follows, get(account) ? lists.follows : new Set());
    syncKeys(mutes, lists.mutes);
  });
  const home = preloadHome ? loadHome(false) : noop;
  const unsub = account.subscribe(current => {
    setGraphRoot(current?.pubkey ?? null);
    localSync.setOwner(current?.pubkey ?? '');
  });
  const stopEdges = changesForViewer.subscribe(changes => {
    const follows:Record<string,boolean> = {}, mutes:Record<string,boolean> = {};
    for (const change of changes) if (change.kind!==0) (change.kind===3 ? follows : mutes)[change.key]=change.enabled;
    setPendingEdges({follows,mutes});
  });
  let ownStop = noop, stopNotifications = noop, friendsStop = noop;
  const own = account.subscribe(current => {
    ownStop();
    stopNotifications();
    stopNotifications = current ? loadNotifications(current.pubkey) : noop;
    ownStop = current ? watch([{kinds:[0,3,10000],authors:[current.pubkey],limit:3},{kinds:discussionKinds,authors:[current.pubkey],limit:40}], true) : noop;
  });
  const friends = follows.subscribe(keys => {
    friendsStop();
    setGraphPeers(keys);
    const filters:NostrFilter[] = [];
    if (keys.length) filters.push({kinds:[3,10000], authors:keys.slice(0,64), limit:128});
    for (let i = 0; i < Math.min(2048, keys.length); i += 256) filters.push({kinds:discussionKinds,authors:keys.slice(i,i+256),limit:40});
    friendsStop = watch(filters);
  });
  function syncVisibility() {
    if (visible()) {
      if (!worker) connect();
      else if (!watching) {
        watching = true;
        for (const interest of interests.values()) worker.postMessage(interest);
      }
    } else if (!waiting.size) shutdown();
    else if (worker && watching) {
      watching = false;
      for (const id of interests.keys()) worker.postMessage({type:'close',id} satisfies Request);
    }
  }
  document.addEventListener('visibilitychange',syncVisibility);
  const reconnect = () => {
    if (!visible()) return;
    if (!worker) { connect(); return; }
    for (const interest of interests.values()) {
      worker.postMessage({type:'close',id:interest.id} satisfies Request);
      worker.postMessage(interest);
    }
  };
  window.addEventListener('online',reconnect);
  return () => {
    document.removeEventListener('visibilitychange',syncVisibility);
    stopTopicCatalog();
    window.removeEventListener('online',reconnect);
    unsub(); localLists(); stopEdges(); stopOutbox(); own(); friends(); ownStop(); stopNotifications(); friendsStop(); home(); shutdown(); active = false;
  };
}
// Renew existing discussion subscriptions without disturbing their owners.
export function refreshFeed() {
  if (!active || !visible()) return;
  if (!worker) { connect(); return; }
  for (const interest of interests.values()) {
    if (!interest.filters.some(filter => filter.kinds?.some(kind => discussionKinds.includes(kind)))) continue;
    worker.postMessage({type:'close',id:interest.id} satisfies Request);
    worker.postMessage(interest);
  }
}
export function loadDiscussionHistory(scope:{topic:string} | {author:string}, changed:(state:FeedHistoryState, canFill:boolean)=>void) {
  const filter = 'topic' in scope ? {'#t':[scope.topic]} : {authors:[scope.author]};
  const pin = {limit:160, matches:(post:Post) => 'topic' in scope
    ? (post.parent ? mentionsTopic(post,scope.topic) : matchesTopic(post,scope.topic))
    : !post.parent && post.pubkey === scope.author};
  pinnedHistory = pin;
  let history: ReturnType<typeof openFeedHistory>;
  const unsubscribe = configuredRelays.subscribe(relays => {
    history?.close();
    pin.limit = 160;
    history = openFeedHistory(relays, (relay, until, limit, live, done) => {
      // Keep the requested depth available even when the shared feed cache is full.
      pin.limit += limit;
      return watch([{kinds:discussionKinds,...filter,limit,...(until === undefined ? {} : {until})}],live,{relay,done});
    },changed);
  });
  return {
    more: (mode?:'manual'|'automatic') => history.more(mode),
    close() { unsubscribe(); history.close(); if (pinnedHistory === pin) pinnedHistory = undefined; },
  };
}
export function loadFeed(filters: NostrFilter[]) {
  return filters.length ? watch(filters, true) : noop;
}
export function loadNetwork() {
  let scope='', close=noop;
  const stop=derived([networkAuthors,canSeeAuthor],([authors,allowed])=>authors.filter(allowed)).subscribe(authors=>{
    const next=authors.join(',');
    if(next===scope)return;
    scope=next;close();
    close=authors.length ? watch([{kinds:discussionKinds,authors,limit:80}],true) : noop;
  });
  return ()=>{stop();close();};
}
const directoryProgress = writable({loading:false,coverage:false});
let checkDirectoryMembers: ((keys: string[])=>void) | undefined;
const pageStarts = new Map<number,string>();

export function loadProfile(pubkey:string, directory:RelationshipKind|null = null) {
  if (!hexKey.test(pubkey)) return noop;
  pinnedAuthor = pubkey;
  pageStarts.clear();
  const stop = watch([{kinds:[0],authors:[pubkey],limit:1}]);
  let scope = '', labels = '', closeLists = noop, closeNames = noop, run = 0, active = true;
  let peers: string[] = [];
  const checked = new Set<string>();
  const checkMembers = (keys:string[]) => {
    const fresh = keys.filter(key=>!checked.has(key) && key !== pubkey).slice(0,30);
    if (!fresh.length || !get(canSeeAuthor)(pubkey) || navigator.onLine === false) return;
    fresh.forEach(key=>checked.add(key));
    const token = run;
    const observeChecked = (records:NostrEvent[]) => { if (active && token === run) observeDirectoryLists(pubkey,records); };
    void request({type:'contacts',subject:pubkey,mode:'check',authors:fresh},observeChecked).then(observeChecked).catch(noop);
  };
  checkDirectoryMembers = directory === 'followers' ? checkMembers : undefined;
  const readLists = async (token:number) => {
    const current = () => active && token === run && get(canSeeAuthor)(pubkey);
    const mode = directory || (peers.length ? 'mutual' : 'following');
    const query:ContactQuery = {type:'contacts',subject:pubkey,mode,authors:peers};
    let coverage = false;
    directoryProgress.set({loading:true,coverage});
    try {
      const cached = await request({...query,cacheOnly:true});
      if (!current()) return;
      coverage = mode === 'followers' || cached.some(event=>event.pubkey === pubkey);
      observeDirectoryLists(pubkey,cached);
      directoryProgress.set({loading:true,coverage});
    } catch { /* A first visit may have no cached records. */ }
    if (!current()) return;
    if (navigator.onLine !== false) {
      try {
        // Each list is shown as its relay delivers it; the await only ends "loading".
        const observeLists = (events:NostrEvent[]) => {
          if (!current()) return;
          const covered = mode === 'followers' || events.some(event=>event.pubkey === pubkey) || coverage;
          observeDirectoryLists(pubkey,events);
          if (covered !== coverage) { coverage = covered; directoryProgress.set({loading:true,coverage}); }
        };
        const events = await request(query,observeLists);
        if (!current()) return;
        observeLists(events);
      } catch { /* Snapshot and previously verified relationships remain available. */ }
    }
    if (current()) directoryProgress.set({loading:false,coverage});
  };
  const syncLists = () => {
    const viewer = get(account)?.pubkey || '';
    const direct = viewer ? get(follows).slice(0,256) : [];
    const allowed = get(canSeeAuthor)(pubkey);
    const key = [viewer || 'guest', allowed, ...direct].join(',');
    if (scope === key) return;
    scope = key; peers = direct; checked.clear(); run++;
    observeProfile(pubkey, direct, directory);
    closeLists();
    if (!allowed) {directoryProgress.set({loading:false,coverage:false}); return;}
    // The ordinary profile header watches its subject's own latest list too.
    closeLists = directory ? noop : watch([{kinds:[3],authors:[pubkey],limit:1}]);
    void readLists(run);
  };
  observeEventAuthors([pubkey]);
  const stopViewer = account.subscribe(syncLists), stopPeers = follows.subscribe(syncLists);
  const stopAccess = canSeeAuthor.subscribe(syncLists);
  const syncNames = () => {
    const social = get(profileRelations);
    const candidates = social?.subject === pubkey ? social.mutuals : [];
    observeEventAuthors([pubkey, ...candidates]);
    const permitted = get(canSeeAuthor);
    const known = permitted(pubkey) ? candidates.filter(permitted) : [];
    const key = [scope, ...known].join(',');
    if (labels === key) return;
    labels = key; closeNames();
    closeNames = known.length ? watch([{kinds:[0],authors:known,limit:known.length}]) : noop;
    if (!directory) checkMembers(known.filter(peer=>peers.includes(peer)).slice(0,6));
  };
  const stopLabels = profileRelations.subscribe(syncNames), stopPolicy = canSeeAuthor.subscribe(syncNames);
  const reconnect = () => {scope='';syncLists();};
  window.addEventListener('online',reconnect);
  return () => {
    active = false; run++;
    window.removeEventListener('online',reconnect);
    stop(); stopViewer(); stopPeers(); stopAccess(); stopLabels(); stopPolicy(); closeLists(); closeNames();
    if (pinnedAuthor === pubkey) {
      pinnedAuthor=''; checkDirectoryMembers=undefined; observeProfile('',[]);
      directoryProgress.set({loading:false,coverage:false});
    }
  };
}

type PageStatus = 'loading'|'ready'|'filtered'|'unknown'|'hidden'|'limited';
type RelationshipPage = {keys:string[]; loading:boolean; hasNext:boolean; status:PageStatus; scanMore:()=>void};
const pageSize = 30, scanStep = 64, scanBudget = 256;

export function relationshipPage(subject:string, kind:RelationshipKind, pageIndex:number) {
  return readable<RelationshipPage>({keys:[], loading:true, hasNext:false, status:'loading', scanMore:noop}, set => {
    const start = pageStarts.get(pageIndex) || '';
    let cursor = start, retained:string[] = [], extent = scanStep, nameKey = '', stopNames = noop;
    let active = true, scheduled = false;
    const later = () => {
      if (!active || scheduled) return;
      scheduled = true;
      queueMicrotask(() => {scheduled=false; if (active) sync();});
    };
    const emit = (keys:string[], status:PageStatus, hasNext = false, scanMore = noop) => {
      const signature = keys.join(',');
      if (signature !== nameKey) {
        nameKey=signature; stopNames();
        stopNames=keys.length ? watch([{kinds:[0],authors:keys,limit:keys.length}]) : noop;
        if (kind === 'followers') checkDirectoryMembers?.(keys);
      }
      set({keys, status, loading:status==='loading', hasNext, scanMore});
    };
    const sync = () => {
      const all = get(graphInfo), status = get(graphStatus), permit = get(canSeeAuthor);
      observeEventAuthors([subject]);
      if (!permit(subject)) return emit([], !all[subject] && status !== 'unavailable' ? 'loading' : 'hidden');
      const social = get(profileRelations), dir = social?.subject === subject ? social.directory : null;
      const progress = get(directoryProgress);
      const keys = new Set(dir?.kind === kind ? dir.keys : []);
      const viewer = get(account)?.pubkey;
      const edits = get(pendingPersonEdits);
      let hasPending = false;
      if (viewer) for (const edit of edits) {
        const person = kind === 'following' && viewer === subject ? edit.pubkey :
          kind === 'followers' && edit.pubkey === subject ? viewer : '';
        if (person) { hasPending=true; if (edit.followed) keys.add(person); else keys.delete(person); }
      }
      if (!dir && !hasPending && status !== 'unavailable') return emit([], 'loading');
      const ordered = [...keys].filter(key=>key>cursor).sort();
      const batch = ordered.slice(0,extent);
      observeEventAuthors(batch);
      const held = retained.filter(key=>keys.has(key) && permit(key));
      const permitted = [...held,...batch.filter(permit)];
      const rows = permitted.slice(0,pageSize);
      if (status !== 'unavailable' && batch.some(key=>!all[key] && !permit(key))) return emit(rows,'loading');
      if (permitted.length > pageSize) {
        pageStarts.set(pageIndex+1,rows[pageSize-1]);
        return emit(rows,'ready',true);
      }
      if (batch.length < ordered.length) {
        if (extent < scanBudget) {extent+=scanStep; later();return emit(rows,'loading');}
        return emit(rows,'limited',false,() => {
          retained=rows; cursor=batch[batch.length-1]; extent=scanStep; later();
        });
      }
      if (!rows.length && progress.loading) return emit([], 'loading');
      if (!rows.length && keys.size) return emit([], 'filtered');
      if (!rows.length && !dir?.known && !progress.coverage) return emit([], 'unknown');
      emit(rows,'ready');
    };
    // All subscriptions coalesce into one computed page; there is no idle timer.
    const stops = [profileRelations.subscribe(later), canSeeAuthor.subscribe(later), directoryProgress.subscribe(later),
      pendingPersonEdits.subscribe(later), account.subscribe(later)];
    return () => {active=false; stops.forEach(stop=>stop()); stopNames();};
  });
}
export function loadThread(id:string) {
  if (!hexKey.test(id)) return noop;
  pinnedThread = id;
  const stop = watch([{ids:[id]}, {kinds:[1,1111,7,POLL_RESPONSE_KIND,9735],'#e':[id],limit:180},{kinds:[1111],'#E':[id],limit:140}],true);
  let scope = '', closeScope = noop;
  const check = () => {
    const thread = roots.get(id) || replies.get(id);
    if (!thread) return;
    const address = thread.event.tags.find(t => t[0] === 'A' && t[1]?.startsWith('34550:'))?.[1] || '';
    // A permalink to a nested NIP-10 comment needs its original root's replies.
    // Later descendants generally tag the root and immediate parent, not this focus.
    const root = thread.root !== id && hexKey.test(thread.root) ? thread.root : '';
    const next = root + '/' + address;
    if (next === scope) return;
    scope = next;
    closeScope();
    const filters: NostrFilter[] = [];
    if (root) filters.push({kinds:discussionKinds, '#e':[root], limit:180}, {kinds:[1111], '#E':[root], limit:140});
    if (address) filters.push({kinds:[1111], '#A':[address], limit:180});
    closeScope = filters.length ? watch(filters, !!root) : noop;
  };
  const stopRoots = rawPosts.subscribe(check), stopReplies = rawComments.subscribe(check);
  return () => { stop(); stopRoots(); stopReplies(); closeScope(); if (pinnedThread === id) pinnedThread = ''; };
}
export function observeNotificationPosts(ids: string[]) {
  const missing = ids.filter(id => !roots.has(id) && !replies.has(id));
  return missing.length ? watch([{ids:missing, limit:missing.length}]) : noop;
}
function storedReadIds(pubkey:string): string[] {
  const ids = readLocal<unknown>('readNotifications.'+pubkey, []);
  return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && hexKey.test(id)) : [];
}
export function markNotificationsSeen(owner:string, eventIds:string[]) {
  if (!owner || notificationOwner !== owner || get(account)?.pubkey !== owner) return;
  const read = get(readNotificationIds);
  const added = eventIds.filter(id => !read.has(id));
  if (!added.length) return;
  const recent = [...new Set([...storedReadIds(owner), ...read, ...added])].slice(-1000);
  readNotificationIds.set(new Set([...recent, ...get(notifications).map(notificationReadId).filter(id => read.has(id))]));
  void rememberSeen(owner, added).catch(noop);
  writeLocal('readNotifications.'+owner, recent);
}
export function readPostNotifications(id:string, events:NostrEvent[]) {
  const matches = events.filter(event => notificationPostId(event) === id || (event.kind !== 7 && asPost(event)?.parent === id));
  markNotificationsSeen(notificationOwner, matches.map(notificationReadId));
}
function watchInboxHistory(pubkey: string) {
  void rememberSeen(pubkey, [...get(readNotificationIds)]).catch(noop);
  let closed = false;
  let previous = new Map<string, InboxRecord>();
  const stop = derived([notifications, rawProfiles], ([events]) => events).subscribe(events => {
    if (closed || get(account)?.pubkey !== pubkey) return;
    const current = new Map<string, InboxRecord>(), changes: InboxRecord[] = [], unknown: string[] = [];
    const read = get(readNotificationIds);
    for (const item of events) {
      const author = notificationAuthor(item);
      const profile = author ? metadata.get(author) : undefined;
      const wallet = item.tip ? metadata.get(pubkey) : undefined;
      const parentId = isBulkAddressed(item) ? asPost(item)?.parent : undefined;
      const parent = parentId ? (roots.get(parentId) ?? replies.get(parentId))?.event : undefined;
      let row = previous.get(item.id);
      if (!row && !read.has(notificationReadId(item))) unknown.push(notificationReadId(item));
      if (!row || row.profile !== profile || row.wallet !== wallet || row.parent !== parent) {
        const {tip, ...event} = item;
        const endpoint = tip && zapsMod?.lightningEndpoint(get(profiles)[pubkey]);
        row = {event, profile, wallet, parent, verification: endpoint ? {receiptId: event.id, endpoint} : undefined};
        changes.push(row);
      }
      current.set(item.id, row);
    }
    previous = current;
    if (changes.length) void rememberInbox(pubkey, changes).catch(noop);
    if (unknown.length) void previouslySeen(pubkey, unknown).then(ids => {
      if (!closed && ids.length) readNotificationIds.update(read => new Set([...read, ...ids]));
    }).catch(noop);
  });
  void loadInbox(pubkey).then(rows => {
    if (closed || get(account)?.pubkey !== pubkey || !rows.length) return;
    const verified = new Map(get(verifiedTipEndpoints));
    for (const {verification} of rows) {
      if (verification && !verified.has(verification.receiptId)) verified.set(verification.receiptId, verification.endpoint);
    }
    verifiedTipEndpoints.set(verified);
    const batch = new Map<string, NostrEvent>();
    for (const row of rows) for (const event of [row.wallet, row.profile, row.parent, row.event]) {
      if (event) batch.set(event.id, event);
    }
    apply([...batch.values()]);
  }).catch(noop);
  return () => { closed = true; stop(); };
}
export function loadNotifications(pubkey:string) {
  if (!hexKey.test(pubkey) || get(account)?.pubkey !== pubkey) return noop;
  notificationOwner = pubkey; rawNotifications.set([]); bulkInboxPosts.set([]); inboxReceipts.set([]);
  const syncRead = () => readNotificationIds.set(new Set(storedReadIds(pubkey)));
  syncRead();
  const stopHistory = watchInboxHistory(pubkey);
  const storageChanged = (event:StorageEvent) => {
    if (event.key === null || (event.key === 'nostreddit.ui.readNotifications.'+pubkey && event.newValue === null)) {
      syncRead();
    } else if (event.key === 'nostreddit.ui.readNotifications.'+pubkey) {
      // Two tabs can append before either receives a storage event. Preserve
      // seen events still in this inbox when reconciling the bounded history.
      const stored = new Set(storedReadIds(pubkey));
      const prior = get(readNotificationIds);
      const missing = get(notifications).map(notificationReadId).filter(id => prior.has(id) && !stored.has(id));
      const merged = [...stored, ...missing].slice(-1000);
      readNotificationIds.set(new Set([...merged, ...missing]));
      if (missing.length) writeLocal('readNotifications.'+pubkey, merged);
    }
  };
  globalThis.addEventListener?.('storage',storageChanged);
  const stop = watch([{kinds:[1,7,1111],'#p':[pubkey],limit:100},{kinds:[9735],'#p':[pubkey],limit:100}],true);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true; stopHistory(); stop();
    globalThis.removeEventListener?.('storage',storageChanged);
    if (notificationOwner === pubkey) { notificationOwner = ''; rawNotifications.set([]); bulkInboxPosts.set([]); inboxReceipts.set([]); verifiedTipEndpoints.set(new Map()); readNotificationIds.set(new Set()); }
  };
  const stopAccount = account.subscribe(current => { if (current?.pubkey !== pubkey) close(); });
  return () => { stopAccount(); close(); };
}
export function observeNotificationAuthors() {
  let authorKey = '', stopAuthors = noop, timer:ReturnType<typeof setTimeout>|undefined;
  const stopNames = notifications.subscribe(events => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const authors = [...new Set(events.map(notificationAuthor).filter((key): key is string => !!key))].sort().slice(0,60);
      if (authorKey === authors.join()) return;
      authorKey = authors.join(); stopAuthors();
      stopAuthors = authors.length ? watch([{kinds:[0],authors,limit:authors.length}]) : noop;
    },150);
  });
  return () => { stopNames(); clearTimeout(timer); stopAuthors(); };
}
// Quoted posts need only the referenced records and names, never a live thread
// subscription. Keep this separate from loadThread's active-page ownership.
export function observeReferences(eventIds:string[], people:string[]) {
  const ids = [...new Set(eventIds)].filter(id=>hexKey.test(id)).slice(0,4);
  const named = [...new Set(people)].filter(key=>hexKey.test(key)).slice(0,24);
  if (!ids.length && !named.length) return noop;
  observeEventAuthors(named);
  const missing = ids.filter(id=>!roots.has(id) && !replies.has(id));
  const stops = [missing.length ? watch([{ids:missing,limit:missing.length}]) : noop];
  const requested = new Set<string>();
  function names() {
    const allowed = get(canSeeAuthor);
    const authors = [...new Set([...named,...ids.flatMap(id=>{
      const post = roots.get(id) || replies.get(id);
      return post ? [post.pubkey] : [];
    })])].filter(key=>allowed(key) && !metadata.has(key) && !requested.has(key));
    if (!authors.length) return;
    authors.forEach(key=>requested.add(key));
    stops.push(watch([{kinds:[0],authors,limit:authors.length}]));
  }
  const stopPosts = rawPosts.subscribe(names), stopReplies = rawComments.subscribe(names), stopPolicy = canSeeAuthor.subscribe(names);
  return () => { stopPosts(); stopReplies(); stopPolicy(); stops.forEach(stop=>stop()); };
}
export function observePostReactions(id:string, tab:'upvotes'|'tips') {
  if (!hexKey.test(id)) return noop;
  return watch([{kinds:[tab === 'tips' ? 9735 : 7], '#e':[id], limit:reactionViewLimit}], true);
}

export function observe(ids:string[]) {
  const visibleIds = [...new Set(ids)].filter(id => hexKey.test(id)).slice(0,60);
  if (!visibleIds.length) return noop;
  // Saved discussions can render before their relay record arrives. Refresh the
  // author query when that record loads, even though the displayed ID is stable.
  let authorScope='',closeNames=noop;
  const names=()=>{
    const authors = [...new Set(visibleIds.map(id => (roots.get(id) || replies.get(id))?.pubkey).filter((key):key is string => Boolean(key)))];
    const next=authors.join(',');
    if(next===authorScope)return;
    authorScope=next;closeNames();
    closeNames=authors.length ? watch([{kinds:[0],authors,limit:authors.length}]) : noop;
  };
  const stopRoots=rawPosts.subscribe(names),stopReplies=rawComments.subscribe(names);
  const stats = watch([{kinds:[7,9735,POLL_RESPONSE_KIND,1,1111,5],'#e':visibleIds,limit:190}]);
  let timer:ReturnType<typeof setTimeout>|undefined, last = '', closeDeletions = noop;
  const stop = reactionIds.subscribe(() => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const ids = visibleIds.flatMap(id => [...(reactions.get(id)?.keys() || [])]).slice(0,220);
      const key = ids.join();
      if (key === last) return;
      last = key; closeDeletions();
      closeDeletions = ids.length ? watch([{kinds:[5],'#e':ids,limit:120}]) : noop;
    },220);
  });
  return () => { stop(); stopRoots(); stopReplies(); closeNames(); clearTimeout(timer); stats(); closeDeletions(); };
}
// Fetch engagement independently of the ranked viewport. Otherwise the first
// visible posts monopolize evidence and a popular post lower down never rises.
export function createHotObserver() {
  let scope='',pending:string[]=[],seen=new Set<string>(),stops:(()=>void)[]=[];
  let discovery=false,stopSignals=noop;
  const fetched=new Set<string>();
  let timer:ReturnType<typeof setTimeout>;
  const reset=()=>{clearTimeout(timer);stopSignals();stopSignals=noop;stops.forEach(stop=>stop());stops=[];seen.clear();fetched.clear();pending=[];scope='';discovery=false;};
  const flush=()=>{
    const ids=pending.filter(id=>!seen.has(id)).slice(0,160-seen.size);
    for(let i=0;i<ids.length;i+=32) {
      const batch=ids.slice(i,i+32);batch.forEach(id=>seen.add(id));
      stops.push(watch([{kinds:[7,9735,POLL_RESPONSE_KIND,1,1111,5],'#e':batch,limit:128},{kinds:[1111],'#E':batch,limit:64}]));
    }
  };
  return {reset,update(ids:string[],key:string,actors:string[]=[]){
    if(!key){if(scope)reset();return;}
    if(key!==scope){reset();scope=key;}
    if(!discovery && key.startsWith('home:') && actors.length) {
      discovery=true;
      const authors=actors.filter(get(canSeeAuthor)).slice(0,64);
      if(authors.length) {
        const since=Math.floor(Date.now()/1000)-48*3600;
        stops.push(watch([{kinds:[7],authors,since,limit:180}]));
        stopSignals=rawHotSignals.subscribe(signals=>{
          const allowed=get(canSeeAuthor);
          const ids=[...new Set(signals.filter(signal=>signal.kind==='like'&&signal.at>=since&&authors.includes(signal.actor)&&allowed(signal.actor))
            .map(signal=>signal.target))].filter(id=>!roots.has(id)&&!replies.has(id)&&!fetched.has(id)).slice(0,48-fetched.size);
          if(ids.length){ids.forEach(id=>fetched.add(id));stops.push(watch([{ids,limit:ids.length}]))}
        });
      }
    }
    pending=[...new Set(ids)].filter(id=>hexKey.test(id)).slice(0,160);
    // Coalesce incoming relay batches into bounded one-shot reads.
    if(pending.some(id=>!seen.has(id))&&seen.size<160){clearTimeout(timer);timer=setTimeout(flush,seen.size?350:60);}
  }};
}
export interface SavedLocalAccount {
  pubkey: string;
  method: 'local' | 'extension' | 'bunker';
}

function readStoredLocalAccountRaw(): {
  pubkey: string;
  method: 'local' | 'extension' | 'bunker';
  nsec?: string;
  bunker?: BunkerSession;
} | null {
  try {
    const raw = JSON.parse(localStorage.getItem(keyStorage) || 'null');
    if (!raw || !hexKey.test(raw.pubkey)) return null;
    if (raw.method === 'local' && typeof raw.nsec === 'string') {
      const decoded = decode(raw.nsec as string);
      if (decoded.type !== 'nsec') return null;
      return { pubkey: raw.pubkey, method: 'local', nsec: raw.nsec };
    }
    if (raw.method === 'bunker') {
      const parsedBunker = readBunkerSession(raw.bunker);
      if (!parsedBunker) return null;
      return { pubkey: raw.pubkey, method: 'bunker', bunker: parsedBunker };
    }
    if (raw.method === 'extension') {
      return { pubkey: raw.pubkey, method: 'extension' };
    }
  } catch { /* Invalid or unavailable storage. */ }
  return null;
}

export function getSavedLocalAccount(): SavedLocalAccount | null {
  const stored = readStoredLocalAccountRaw();
  if (!stored) return null;
  return { pubkey: stored.pubkey, method: stored.method };
}

function remember(
  session: Account,
  sk?: Uint8Array,
  bunker?: BunkerSession,
  sharedName?: string,
  options: { writeSelection?: boolean } = {},
) {
  if (session.method !== 'shared') {
    try { localStorage.setItem(keyStorage,JSON.stringify({...session,...(sk ? {nsec:nsecEncode(sk)} : {}),...(bunker ? {bunker} : {})})); }
    catch { throw new Error('Allow local storage to save your sign-in on this device.'); }
  }
  accountEpoch++;
  cancelSignerRequests(); bunkerSession = bunker;
  secret?.fill(0); secret = sk; account.set(session);
  if (options.writeSelection !== false && sharedLogin.isEnabled()) {
    if (session.method === 'shared') {
      void sharedLogin.selectSharedAccount(session.pubkey, sharedName ? { name: sharedName } : undefined);
    } else {
      sharedLogin.selectLocalAccount(session.pubkey);
    }
  }
}
async function hydrateSharedAccount(startupEpoch: number) {
  if (!sharedLogin.isEnabled()) return;
  const current = get(account);
  const resolution = await sharedLogin.resolveStartupSession({
    currentAccountKind: current ? (current.method === 'shared' ? 'shared' : 'local') : 'none',
    currentPubkey: current?.pubkey ?? null,
    timeoutMs: 3_500,
  });
  if (startupEpoch !== accountEpoch || !sharedLogin.isEnabled()) return;
  if (resolution.action === 'activate') {
    const latest = get(account);
    if (latest?.pubkey !== resolution.account.pubkey || latest?.method !== 'shared') {
      account.set({ pubkey: resolution.account.pubkey, method: 'shared' });
    }
  } else if (resolution.action === 'sign_out') {
    if (get(account)?.method === 'shared') {
      cancelSignerRequests();
      account.set(null);
    }
  }
}
function restoreAccount() {
  initSharedLoginFlag();
  const sharedEnabled = sharedLogin.isEnabled();
  const selection = sharedEnabled ? sharedLogin.readSelection() : null;
  if (sharedEnabled && selection?.kind === 'shared') {
    account.set({ pubkey: selection.pubkey, method: 'shared' });
    void hydrateSharedAccount(accountEpoch);
    return;
  }
  if (sharedEnabled && selection?.kind === 'signed_out') {
    void hydrateSharedAccount(accountEpoch);
    return;
  }
  let restoredLocal = false;
  try {
    const raw = JSON.parse(localStorage.getItem(keyStorage) || 'null');
    if (raw && hexKey.test(raw.pubkey)) {
      if (raw.method === 'local') {
        if (typeof raw.nsec === 'string') {
          const data = decode(raw.nsec as string);
          if (data.type === 'nsec') {
            restoredLocal = true;
            const epoch = accountEpoch;
            void loadPure().then(({ getPublicKey }) => {
              if (epoch !== accountEpoch || getPublicKey(data.data) !== raw.pubkey) return;
              secret = data.data;
              account.set({pubkey:raw.pubkey,method:'local'});
            }).catch(noop);
          }
        }
      } else if (raw.method === 'bunker') {
        bunkerSession = readBunkerSession(raw.bunker);
        if (bunkerSession) {
          restoredLocal = true;
          account.set({pubkey:raw.pubkey,method:'bunker'});
        }
      } else if (raw.method === 'extension') {
        restoredLocal = true;
        account.set({pubkey:raw.pubkey,method:'extension'});
      }
    }
  } catch { /* Invalid or unavailable local account storage leaves guest mode active. */ }
  if (!restoredLocal && sharedEnabled) {
    void hydrateSharedAccount(accountEpoch);
  }
}
export async function switchToLocalAccount(pubkey?: string): Promise<boolean> {
  const stored = readStoredLocalAccountRaw();
  if (!stored) return false;
  if (pubkey && stored.pubkey !== pubkey.trim().toLowerCase()) return false;
  if (stored.method === 'local') {
    if (!stored.nsec) return false;
    const decoded = decode(stored.nsec);
    if (decoded.type !== 'nsec') return false;
    const { getPublicKey } = await loadPure();
    if (getPublicKey(decoded.data) !== stored.pubkey) return false;
    remember({ pubkey: stored.pubkey, method: 'local' }, decoded.data);
    return true;
  }
  if (stored.method === 'bunker') {
    if (!stored.bunker) return false;
    remember({ pubkey: stored.pubkey, method: 'bunker' }, undefined, stored.bunker);
    return true;
  }
  remember({ pubkey: stored.pubkey, method: 'extension' });
  return true;
}
export function removeLocalAccount(pubkey: string): boolean {
  const normalized = pubkey.trim().toLowerCase();
  const stored = readStoredLocalAccountRaw();
  if (!stored || stored.pubkey !== normalized) return false;
  try { localStorage.removeItem(keyStorage); } catch {}
  const current = get(account);
  if (current && current.method !== 'shared' && current.pubkey === normalized) {
    accountEpoch++;
    cancelSignerRequests();
    bunkerSession = undefined;
    secret?.fill(0);
    secret = undefined;
    account.set(null);
    if (sharedLogin.isEnabled()) {
      void sharedLogin.signOut({ localOnly: true });
    }
  }
  return true;
}
export async function removeSharedAccount(pubkey: string): Promise<boolean> {
  const normalized = pubkey.trim().toLowerCase();
  if (!normalized || !sharedLogin.isEnabled()) return false;
  const removed = await sharedLogin.removeAccount(normalized);
  if (!removed) return false;
  const current = get(account);
  if (current?.method === 'shared' && current.pubkey === normalized) {
    accountEpoch++;
    cancelSignerRequests();
    account.set(null);
    void sharedLogin.signOut({ localOnly: true });
  }
  return true;
}
export async function listSharedAccounts(): Promise<SharedLoginAccount[]> {
  if (!sharedLogin.isEnabled()) return [];
  try {
    const session = await sharedLogin.getSession({ timeoutMs: 3_500 });
    return session.accounts;
  } catch {
    return [];
  }
}
export async function signInShared(pubkey?: string) {
  const session = await sharedLogin.getSession();
  const normalized = pubkey?.trim().toLowerCase();
  const target = normalized
    ? session.accounts.find((item) => item.pubkey === normalized)
    : (session.activeAccount ?? session.accounts.at(-1));
  if (!target) throw new Error('No Iris Login profile was found.');
  const verified = await sharedLogin.getClient().getPublicKey(target.pubkey);
  await sharedLogin.selectSharedAccount(verified, { name: target.name });
  remember({ pubkey: verified, method: 'shared' }, undefined, undefined, target.name, { writeSelection: false });
}
type Extension = {getPublicKey():Promise<string>; signEvent(event:EventTemplate):Promise<NostrEvent>};
function extension() {
  const signer = (window as Window & {nostr?:Extension}).nostr;
  if (!signer) throw new Error('No Nostr signing extension was found. Install a NIP-07 signer or use a local key.');
  return signer;
}
export async function signInExtension() {
  const pubkey = await extension().getPublicKey();
  if (!hexKey.test(pubkey)) throw new Error('The extension returned an invalid public key.');
  if (sharedLogin.isEnabled()) {
    const shared = await sharedLogin.registerExtension({ pubkey });
    if (shared) {
      remember({ pubkey: shared.pubkey, method: 'shared' }, undefined, undefined, shared.name, { writeSelection: false });
      return;
    }
  }
  remember({pubkey,method:'extension'});
}
export async function signInBunker(connection:string, signal:AbortSignal, onAuth:(url:string)=>void) {
  const paired = await pairBunker(connection, {signal,onAuth});
  signal.throwIfAborted();
  if (sharedLogin.isEnabled()) {
    const shared = await sharedLogin.importRemoteSigner(
      { pubkey: paired.pubkey, connection: paired.bunker.connection, clientKey: paired.bunker.clientKey },
      { signal },
    );
    signal.throwIfAborted();
    if (shared) {
      remember({ pubkey: shared.pubkey, method: 'shared' }, undefined, undefined, shared.name, { writeSelection: false });
      return;
    }
  }
  remember({pubkey:paired.pubkey, method:'bunker'}, undefined, paired.bunker);
}
export async function importAccount(input:string) {
  const trimmed = input.trim();
  const { getPublicKey } = await loadPure();
  let sk:Uint8Array;
  try {
    if (/^[0-9a-f]{64}$/i.test(trimmed)) {
      sk = new Uint8Array(32);
      for (let i = 0; i < 32; i += 1) sk[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
      getPublicKey(sk);
    } else {
      const decoded = decode(trimmed);
      if (decoded.type !== 'nsec') throw Error();
      sk = decoded.data;
      getPublicKey(sk);
    }
  }
  catch { throw new Error('Enter a valid Nostr secret key starting with nsec1.'); }
  if (sharedLogin.isEnabled()) {
    try {
      const shared = await sharedLogin.importNsec(trimmed);
      if (shared) {
        sk.fill(0);
        remember({ pubkey: shared.pubkey, method: 'shared' }, undefined, undefined, shared.name, { writeSelection: false });
        return;
      }
    } catch (error) {
      sk.fill(0);
      throw error;
    }
  }
  remember({pubkey:getPublicKey(sk),method:'local'},sk);
}
export async function createProfile(name: string) {
  const displayName = name.trim();
  if (!displayName || displayName.length > 60) throw new Error('Choose a display name of up to 60 characters.');
  if (/nsec1[0-9a-z]+/i.test(displayName)) throw new Error('Use the secret key to sign in to your existing profile.');
  if (sharedLogin.isEnabled()) {
    const created = await sharedLogin.createAccount({ name: displayName });
    if (created) {
      remember({ pubkey: created.pubkey, method: 'shared' }, undefined, undefined, displayName, { writeSelection: false });
      await publish({kind:0, tags:[], content:JSON.stringify({name:displayName, display_name:displayName})});
      return;
    }
  }
  const { generateSecretKey, getPublicKey } = await loadPure();
  const sk = generateSecretKey();
  remember({ pubkey: getPublicKey(sk), method: 'local' }, sk);
  await publish({kind:0, tags:[], content:JSON.stringify({name:displayName, display_name:displayName})});
}
export function exportKey() {
  if (!secret) throw new Error('Your signer manages this key.');
  return nsecEncode(secret);
}
export function signOut() {
  const current = get(account);
  const isShared = current?.method === 'shared';
  accountEpoch++;
  if (!isShared) {
    try { localStorage.removeItem(keyStorage); } catch {}
  }
  cancelSignerRequests(); bunkerSession = undefined;
  secret?.fill(0); secret = undefined; account.set(null);
  if (sharedLogin.isEnabled()) {
    void sharedLogin.signOut(isShared ? undefined : { localOnly: true });
  }
}
export async function signEvent(template:EventTemplate):Promise<NostrEvent> {
  const session = get(account);
  if (!session) throw new Error('Sign in to continue.');
  const [{ finalizeEvent }, { verifyEvent }] = await Promise.all([loadPure(), loadVerify()]);
  let signed: NostrEvent;
  if (session.method === 'bunker') {
    if (!bunkerSession) throw new Error('Sign in with your bunker again.');
    const signal = signerRequests.signal;
    try { signed = await signWithBunker(bunkerSession, session.pubkey, structuredClone(template), {signal,onAuth:url=>signerAuthUrl.set(url)}); }
    finally { if (signal === signerRequests.signal) signerAuthUrl.set(''); }
  } else if (session.method === 'shared') {
    if (!sharedLogin.isEnabled()) throw new Error('Shared login is disabled.');
    const signer = sharedLogin.createEventSigner(session.pubkey);
    signed = structuredClone(await signer.signEvent(structuredClone(template)));
  } else signed = session.method === 'local' && secret ? finalizeEvent(template,secret) : structuredClone(await extension().signEvent(structuredClone(template)));
  if (!verifyEvent(signed) || signed.pubkey !== session.pubkey || signed.kind !== template.kind ||
      signed.content !== template.content || signed.created_at !== template.created_at || JSON.stringify(signed.tags) !== JSON.stringify(template.tags))
    throw new Error('Your signer returned an event that does not match this action.');
  if (get(account) !== session) throw new Error('The signed-in profile changed. Please try again.');
  return signed;
}
type Draft = Omit<EventTemplate,'created_at'> & {created_at?:number};
async function publish(draft:Draft) {
  const event = await signEvent({...draft,created_at:draft.created_at ?? Math.floor(Date.now()/1000)});
  await localSync.enqueue({event},event.pubkey);
  return event;
}
export async function publishPost(data:Parameters<typeof postDraft>[0]) {
  return asPost(await publish(postDraft(data)))!;
}
export async function publishPoll(data: Omit<Parameters<typeof pollDraft>[0], 'relays'>) {
  return asPost(await publish(pollDraft({...data, relays: get(configuredRelays)})))!;
}
export async function publishPollVote(
  poll: Pick<ParsedPoll, 'id' | 'pollType' | 'endsAt' | 'options'>,
  optionIds: readonly string[],
) {
  return publish(buildPollResponseEventDraft(poll, optionIds));
}
export async function publishComment(parent:Post, body:string) {
  return asPost(await publish(commentDraft(parent,body)))!;
}
export async function like(post:Post) {
  const me = get(account);
  if (!me) throw new Error('Sign in to like a post.');
  if (get(rawLikes)[post.id]?.includes(me.pubkey)) return;
  const key = me.pubkey+':'+post.id;
  const created_at = Math.max(Math.floor(Date.now()/1000), (ownReactionTime.get(key) ?? 0)+1);
  const event = await publish({kind:7, created_at,tags:[['e',post.id,'',post.pubkey],['p',post.pubkey],['k',String(post.event.kind)]],content:'+'});
  ownReactionTime.set(key,event.created_at);
}
export async function unlike(post:Post) {
  const me = get(account);
  if (!me) throw new Error('Sign in to change your like.');
  const mine = [...(reactions.get(post.id)?.values() || [])].filter(event => event.pubkey === me.pubkey);
  if (!mine.length) return;
  const time = Math.max(Math.floor(Date.now()/1000),...mine.map(e => e.created_at));
  await publish({kind:5,created_at:time,tags:[...mine.map(e => ['e',e.id]),['k','7']],content:''});
  ownReactionTime.set(me.pubkey+':'+post.id,time);
}
function changeLocally(change:Change) {
  const owner=get(account)?.pubkey;
  if (!owner) throw new Error('Sign in to continue.');
  return localSync.enqueue({change},owner);
}
export async function profileForEditor(owner:string):Promise<NostrEvent|null> {
  const { verifyEvent, warmupVerifier } = await loadVerify();
  await warmupVerifier();
  const local = () => metadata.get(owner);
  const stored = (await readOwnEvents(owner)).filter(event => event.kind === 0 && event.pubkey === owner && verifyEvent(event));
  const observed = local();
  if (observed && verifyEvent(observed)) stored.push(observed);
  if (owner !== get(account)?.pubkey) throw new Error('The signed-in profile changed.');
  if (stored.length) return stored.sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id))[0];
  const remote = await request({type:'latest',kind:0,pubkey:owner});
  if (owner !== get(account)?.pubkey) throw new Error('The signed-in profile changed.');
  const candidates = remote.filter(event => event.kind === 0 && event.pubkey === owner && verifyEvent(event));
  const current = local();
  if (current && verifyEvent(current)) candidates.push(current);
  return candidates.sort((a,b) => b.created_at-a.created_at || a.id.localeCompare(b.id))[0] ?? null;
}
export const discardConflictingProfileEdits = () => localSync.discardConflictingProfileEdits();
export function saveProfile(fields:Record<string,unknown>) {
  return saveRawProfile(Object.fromEntries(Object.entries(fields).map(([key,v]) => [key,JSON.stringify(v)])));
}
export async function saveRawProfile(fields:Record<string,string|undefined>, base?:NostrEvent|null) {
  if (!Object.keys(fields).length) return;
  const { verifyEvent, warmupVerifier } = await loadVerify();
  await warmupVerifier();
  if (base && (base.pubkey !== get(account)?.pubkey || base.kind !== 0 || !verifyEvent(base))) throw new Error('The signed-in profile changed.');
  const original = base ? readRawProfileFields(base.content) : {};
  const previous = base === undefined ? undefined : Object.fromEntries(Object.keys(fields).map(key => [key, Object.hasOwn(original,key) ? original[key] : undefined]));
  await changeLocally({kind:0,encoding:'raw-json',fields,previous});
}
async function changePerson(kind:3|10000, key:string, enabled:boolean) {
  if (!hexKey.test(key)) throw new Error('This profile has an invalid public key.');
  await changeLocally({kind,key,enabled});
}
export const follow = (pubkey:string, followed:boolean) => changePerson(3,pubkey,followed);
export const mute = (pubkey:string, muted:boolean) => changePerson(10000,pubkey,muted);
