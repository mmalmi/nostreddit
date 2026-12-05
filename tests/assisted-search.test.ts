import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { asPost } from '../src/lib/posts';
import {
  checkSearch, clearProfileAddressCache, parseProfileAddress, resolveProfileAddress, searchTopics,
} from '../src/lib/search';
import {
  allowModel, keywordScore, matchesRetrieval, noExpansion, postSearchQuality,
  rankSearchResults, relevance, relayFilters, searchAuthorTrust,
} from '../src/lib/discovery/discussions';
import { foldSearchText, planPostSearch, stemWord } from '../src/lib/discovery/query';
import { hasBetterTopResults, stabilizeSearchOrder } from '../src/lib/discovery/stabilize';

const event = finalizeEvent({kind:1,created_at:10,content:'An archive of images from the launch party.',
  tags:[['t','film-lab'],['subject','Behind the lens']]}, generateSecretKey());
const post = asPost(event)!;
test('search suggests the literal topic first, including topics not yet seen', () => {
  assert.deepEqual(searchTopics(planPostSearch('cats'), ['catstr', 'cats', 'catsofinternet']), ['cats', 'catstr', 'catsofinternet']);
  assert.deepEqual(searchTopics(planPostSearch('find posts about Nature'), []), ['nature']);
  assert.deepEqual(searchTopics(planPostSearch('coffee brewing #coffee'), ['coffee']), ['coffee']);
  assert.deepEqual(searchTopics(planPostSearch('日本'), []), ['日本']);
});
test('titles, authors, hashtags and Unicode text are searchable without the model', () => {
  assert.ok(keywordScore(planPostSearch('show me discussions about behind the lens'), post, '') > 1);
  assert.equal(keywordScore(planPostSearch('Zoë'), post, 'Zoe\u0308'), 1);
  assert.equal(keywordScore(planPostSearch('Zoe'), post, 'Zoë'), 1);
  assert.equal(keywordScore(planPostSearch('art'), post, ''), 0);
  assert.equal(keywordScore(planPostSearch('images #film-lab'), post, ''), 1);
  assert.equal(relevance(keywordScore(planPostSearch('images #music'), post, ''), 1), 0);
  assert.ok(relevance(1, undefined) > relevance(0, 1));
  assert.equal(relevance(0.3, undefined), 0);
  assert.equal(allowModel(planPostSearch('🔭')), false);
  assert.equal(allowModel(planPostSearch('a'.repeat(64))), false);
  assert.equal(allowModel(planPostSearch('alice@example.com')), false);
  assert.equal(allowModel(planPostSearch('iris.to/sirius')), false);
});
test('diacritic folding and light stemming improve recall without false substring hits', () => {
  assert.equal(foldSearchText('Café Zoë'), 'cafe zoe');
  assert.equal(foldSearchText('が'), 'が');
  assert.notEqual(foldSearchText('が'), foldSearchText('か'));
  assert.equal(stemWord('portraits'), 'portrait');
  assert.equal(stemWord('beaches'), 'beach');
  assert.equal(stemWord('running'), 'run');
  assert.equal(stemWord('stories'), 'story');
  assert.equal(stemWord('art'), 'art');
  const note = asPost(finalizeEvent({
    kind: 1, created_at: 20, content: 'Morning café portraits near the beaches',
    tags: [['subject', 'Morning café portraits']],
  }, generateSecretKey()))!;
  assert.ok(keywordScore(planPostSearch('cafe portrait beach'), note, '') >= 0.9);
  assert.ok(relevance(keywordScore(planPostSearch('cafe portrait'), note, ''), undefined) > 0);
  assert.equal(keywordScore(planPostSearch('art'), note, ''), 0);
});
test('structured query operators filter phrases, exclusions, authors, media and time bounds', () => {
  const now = 1_750_000_000;
  const authorKey = generateSecretKey();
  const recent = asPost(finalizeEvent({
    kind: 1, created_at: now - 3600,
    content: 'Lightning wallet review with clean UX https://example.com/review',
    tags: [['subject', 'Lightning wallet review'], ['t', 'bitcoin']],
  }, authorKey))!;
  const spam = asPost(finalizeEvent({
    kind: 1, created_at: now - 3600,
    content: 'Lightning wallet price prediction giveaway',
    tags: [['subject', 'Lightning wallet price prediction'], ['t', 'bitcoin']],
  }, generateSecretKey()))!;
  const old = asPost(finalizeEvent({
    kind: 1, created_at: now - 40 * 86400,
    content: 'Lightning wallet notes from last month',
    tags: [['subject', 'Lightning wallet notes'], ['t', 'bitcoin']],
  }, authorKey))!;

  const excludedPlan = planPostSearch('"lightning wallet" -price -"last month"', now);
  assert.deepEqual(excludedPlan.phrases, ['lightning wallet']);
  assert.deepEqual(excludedPlan.excludedTerms, ['price']);
  assert.deepEqual(excludedPlan.excludedPhrases, ['last month']);
  assert.ok(keywordScore(excludedPlan, recent, 'Alice') > 1);
  assert.equal(keywordScore(excludedPlan, spam, 'Bob'), -1);
  assert.equal(keywordScore(excludedPlan, old, 'Alice'), -1);
  // Even semantic score cannot override an explicit exclusion.
  assert.equal(relevance(keywordScore(excludedPlan, spam, 'Bob'), 1), 0);

  const npub = npubEncode(recent.pubkey);
  const byNpub = planPostSearch(`from:${npub} since:7d has:link sort:new`, now);
  assert.deepEqual(byNpub.fromAuthors, [recent.pubkey]);
  assert.equal(byNpub.since, now - 7 * 86400);
  assert.deepEqual(byNpub.has, ['link']);
  assert.equal(byNpub.sort, 'New');
  assert.ok(keywordScore(byNpub, recent, 'Alice') >= 1);
  assert.equal(keywordScore(byNpub, spam, 'Bob'), -1);
  assert.equal(keywordScore(byNpub, old, 'Alice'), -1);

  const byHandle = planPostSearch('from:@alice lightning', now);
  assert.ok(keywordScore(byHandle, recent, 'Alice', { nip05: 'alice@example.com' }) >= 1);
  assert.equal(keywordScore(byHandle, spam, 'Bob'), -1);

  const filters = relayFilters(byNpub, noExpansion);
  assert.equal(filters.length, 1);
  assert.deepEqual(filters[0].authors, [recent.pubkey]);
  assert.equal(filters[0].since, now - 7 * 86400);
  assert.ok(matchesRetrieval(recent.event, filters));
  assert.equal(matchesRetrieval(old.event, filters), false);
});
test('anti-spam quality, Web-of-Trust ranking and author diversity improve Best match', () => {
  const now = 1_750_000_000;
  const followKey = generateSecretKey();
  const hop2FamousKey = generateSecretKey();
  const hop2WeakKey = generateSecretKey();
  const strangerKey = generateSecretKey();
  const prolificKey = generateSecretKey();

  const make = (key: Uint8Array, title: string, body: string, created_at: number, tags: string[][] = [['t', 'bitcoin']]) =>
    asPost(finalizeEvent({ kind: 1, created_at, content: `${title}\n\n${body}`, tags: [['subject', title], ...tags] }, key))!;

  const fromFollow = make(followKey, 'Hardware wallet backups', 'Practical bitcoin backup notes for families.', now - 7200);
  const fromHop2Famous = make(hop2FamousKey, 'Cold storage guide', 'Practical bitcoin signing workflow.', now - 3600);
  const fromHop2Weak = make(hop2WeakKey, 'Cold storage thoughts', 'Practical bitcoin notes.', now - 1800);
  const fromStranger = make(strangerKey, 'Cold storage update', 'Practical bitcoin thoughts.', now - 60);
  const stuffed = make(strangerKey, 'bitcoin bitcoin bitcoin bitcoin', 'bitcoin bitcoin bitcoin bitcoin spam', now - 10);
  const tagOnly = asPost(finalizeEvent({ kind: 1, created_at: now - 5, content: '#bitcoin #crypto #nostr', tags: [['t', 'bitcoin']] }, strangerKey))!;
  const mentionWall = make(
    strangerKey,
    `nostr:${npubEncode(followKey.length ? fromFollow.pubkey : '')} nostr:${npubEncode(fromHop2Famous.pubkey)} bitcoin`,
    'bitcoin',
    now - 10,
  );

  assert.equal(keywordScore(planPostSearch('bitcoin'), tagOnly, ''), -1);
  assert.ok(postSearchQuality(stuffed) < 0.5);
  assert.ok(postSearchQuality(mentionWall) < 0.5);
  assert.equal(postSearchQuality(fromFollow), 1);

  const opts = {
    now,
    follows: new Set([fromFollow.pubkey]),
    distance: (pk: string) => pk === fromFollow.pubkey ? 1 : (pk === fromHop2Famous.pubkey || pk === fromHop2Weak.pubkey) ? 2 : 5,
    knownBy: (pk: string) => pk === fromHop2Famous.pubkey ? 28 : pk === fromHop2Weak.pubkey ? 1 : 0,
  };
  assert.ok(searchAuthorTrust(fromFollow.pubkey, opts) > searchAuthorTrust(fromHop2Famous.pubkey, opts));
  assert.ok(searchAuthorTrust(fromHop2Famous.pubkey, opts) > searchAuthorTrust(fromHop2Weak.pubkey, opts));
  assert.ok(searchAuthorTrust(fromHop2Weak.pubkey, opts) > searchAuthorTrust(fromStranger.pubkey, opts));

  const posts = [stuffed, mentionWall, fromStranger, fromHop2Weak, fromHop2Famous, fromFollow];
  const scores = new Map(posts.map(p => [p.id, 1]));
  const ranked = rankSearchResults(posts, scores, opts);
  assert.deepEqual(
    ranked.slice(0, 4).map(p => p.id),
    [fromFollow.id, fromHop2Famous.id, fromHop2Weak.id, fromStranger.id],
  );
  assert.ok(ranked.indexOf(fromStranger) < ranked.indexOf(stuffed));
  assert.ok(ranked.indexOf(fromStranger) < ranked.indexOf(mentionWall));

  // Author diversity spreads multiple equal-relevance posts from one prolific author.
  const flood1 = make(prolificKey, 'Relay note 1', 'Nostr relay thoughts.', now - 10);
  const flood2 = make(prolificKey, 'Relay note 2', 'Nostr relay thoughts.', now - 20);
  const flood3 = make(prolificKey, 'Relay note 3', 'Nostr relay thoughts.', now - 30);
  const other = make(strangerKey, 'Relay note other', 'Nostr relay thoughts.', now - 40);
  const diverse = rankSearchResults([flood1, flood2, flood3, other], new Map([
    [flood1.id, 1], [flood2.id, 1], [flood3.id, 1], [other.id, 1],
  ]), { now });
  assert.deepEqual(diverse.slice(0, 2).map(p => p.id), [flood1.id, other.id]);

  // Single-author list preserves exact recency order.
  const singleAuthor = rankSearchResults([flood3, flood1, flood2], new Map([
    [flood1.id, 1], [flood2.id, 1], [flood3.id, 1],
  ]), { now });
  assert.deepEqual(singleAuthor.map(p => p.id), [flood1.id, flood2.id, flood3.id]);
});
test('stabilizeSearchOrder locks visible hits and flags better top arrivals', () => {
  const initial = [{ id: 'b' }, { id: 'c' }];
  const updated = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const stabilized = stabilizeSearchOrder(updated, initial.map(x => x.id), x => x.id);
  assert.deepEqual(stabilized.map(x => x.id), ['b', 'c', 'a', 'd']);
  assert.equal(hasBetterTopResults(updated, stabilized, x => x.id, 5), true);
  assert.equal(hasBetterTopResults(updated, updated, x => x.id, 5), false);
});
test('NIP-05 and iris.to profile addresses parse, resolve, and cache cleanly', async () => {
  clearProfileAddressCache();
  assert.deepEqual(parseProfileAddress('Alice@Example.COM'), { name: 'alice', domain: 'example.com', label: 'alice@example.com' });
  assert.deepEqual(parseProfileAddress('https://iris.to/sirius/'), { name: 'sirius', domain: 'iris.to', label: 'sirius@iris.to' });
  assert.equal(parseProfileAddress('alice@127.0.0.1'), null);
  assert.equal(parseProfileAddress('plain query'), null);

  const pubkey = 'b'.repeat(64);
  let calls = 0;
  const mockFetch = (async (input: RequestInfo | URL) => {
    calls++;
    const url = new URL(String(input));
    if (url.searchParams.get('name') === 'alice') {
      return new Response(JSON.stringify({ names: { alice: pubkey } }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const addr = parseProfileAddress('alice@example.com')!;
  assert.equal(await resolveProfileAddress(addr, undefined, mockFetch), pubkey);
  assert.equal(await resolveProfileAddress(addr, undefined, mockFetch), pubkey);
  assert.equal(calls, 1);

  const missing = parseProfileAddress('nobody@example.com')!;
  assert.equal(await resolveProfileAddress(missing, undefined, mockFetch), null);
  assert.equal(calls, 2);
  clearProfileAddressCache();
});
test('reader-initiated relay filters are bounded, retain term/tag spelling and discard ignored search filters', () => {
  const plan = planPostSearch('find me posts about seaside walks #film-lab');
  assert.equal(plan.relayQuery, 'seaside walks');
  const filters = relayFilters(plan,{terms:['beaches','walking','ignored'], tags:['CoastalTrails','film-lab']});
  assert.equal(filters.length, 6);
  assert.deepEqual(filters.at(-1)?.['#t'], ['film-lab','CoastalTrails']);
  assert.ok(matchesRetrieval(event,filters));
  const image = {...event, kind:20, content:'', tags:[['imeta','alt Tern at the breakwater']]};
  const mediaFilters = relayFilters(planPostSearch('breakwater'),noExpansion);
  assert.ok(mediaFilters[0].kinds?.includes(image.kind));
  assert.ok(matchesRetrieval(image, mediaFilters));
  assert.equal(matchesRetrieval(event,relayFilters(planPostSearch('seaside walks'),noExpansion)),false);
  assert.throws(()=>checkSearch('about nsec1deadbeef'));
  assert.ok(!JSON.stringify(relayFilters(plan,{terms:['nsec1deadbeef'],tags:[]})).includes('nsec'));
});

test('scoped relay searches keep related terms inside the topic and cover written hashtags', () => {
  const filters = relayFilters(planPostSearch('lens'), {terms:['portrait'], tags:['gardening']}, 'film-lab');
  const keyword = filters.find(filter => filter.search === 'lens')!;
  assert.deepEqual(keyword['#t'], ['film-lab']);
  assert.ok(matchesRetrieval(event, [keyword]));
  assert.equal(matchesRetrieval({...event,tags:[['subject','Behind the lens'],['t','gardening']]}, [keyword]),false);
  assert.equal(matchesRetrieval({...event,content:'',tags:[['t','film-lab']]}, [keyword]),false);
  assert.ok(filters.some(filter => filter.search === 'portrait' && filter['#t']?.includes('film-lab')));
  assert.ok(filters.some(filter => filter.search === '#film-lab'));
  assert.ok(!filters.some(filter => filter['#t']?.includes('gardening')));
});
