import test from 'node:test';
import assert from 'node:assert/strict';
import { asPost, matchesTopic, type Post } from '../src/lib/posts';
import { hotScores, rankHot, type HotSignal } from '../src/lib/hot';
import {
  HOT_LINEAR_FEATURE_COUNT,
  HOT_LINEAR_PRIOR,
  HOT_LINEAR_STORAGE_KEY,
  MAX_LOCAL_SIGNALS,
  MAX_STORED_AUTHORS,
  MAX_STORED_KEYWORDS,
  MAX_STORED_TOPICS,
  applyLiveHotSignal,
  createEmptyHotLinearModel,
  createHotLinearRuntime,
  dwellMultiplier,
  extractHotKeywords,
  extractPostTopicsList,
  fitNonNegativeBayesianRidge,
  sanitizeStoredHotLinearModel,
  scoreHotLinearComments,
  scoreHotLinearPosts,
  signalTarget,
  signalWeight,
  trainHotLinearModel,
  type LinearExample,
  type LocalPersonalSignal,
} from '../src/lib/hot-linear';

const now = Math.floor(Date.now() / 1000);
const key = (n: number) => n.toString(16).padStart(64, '0');

function makePost(
  n: number,
  options: {
    hours?: number;
    author?: number;
    title?: string;
    body?: string;
    topics?: string[];
  } = {},
): Post {
  const author = options.author ?? n;
  const title = options.title ?? `Discussion ${n}`;
  const body = options.body ?? '';
  const topics = options.topics ?? ['nostr'];
  const content = body ? `${title}\n\n${body}` : title;
  return asPost({
    id: key(n),
    pubkey: key(author),
    sig: '',
    kind: 1,
    created_at: now - Math.round((options.hours ?? 1) * 3600),
    content,
    tags: [['subject', title], ...topics.map(t => ['t', t])],
  })!;
}

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
      clear: () => { map.clear(); },
      key: (i: number) => [...map.keys()][i] ?? null,
      get length() { return map.size; },
    } as Storage,
  };
}

function withMockStorage<T>(fn: (mem: ReturnType<typeof makeMemoryStorage>) => T): T {
  const mem = makeMemoryStorage();
  const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: mem.storage,
  });
  try {
    return fn(mem);
  } finally {
    if (prev) Object.defineProperty(globalThis, 'localStorage', prev);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
}

test('fitNonNegativeBayesianRidge enforces non-negativity and learns predictive features', () => {
  const examples: LinearExample[] = [];
  for (let i = 0; i < 40; i++) {
    const pos = i < 20;
    const f = new Float64Array(HOT_LINEAR_FEATURE_COUNT);
    // Feature 4 (topicAffinity) strongly predicts positives; feature 9 negatively correlates; feature 7 is constant.
    f[4] = pos ? 2.0 + (i % 3) * 0.1 : 0.1;
    f[9] = pos ? 0.0 : 2.5;
    f[7] = 1.0;
    examples.push({ features: f, isPositive: pos, target: pos ? 0.85 : 0, sampleWeight: 1 });
  }
  const fitted = fitNonNegativeBayesianRidge(examples, { lambda: 4 });
  assert.equal(fitted.weights.length, HOT_LINEAR_FEATURE_COUNT);
  for (const w of fitted.weights) assert.ok(w >= 0 && Number.isFinite(w), `weight ${w} must be >= 0`);
  assert.ok(fitted.weights[4] > fitted.weights[9] + 0.1, 'predictive topic feature should outweigh inverse feature');
  assert.equal(fitted.stds[7], 1, 'zero-variance feature std should safely fall back to 1');

  // High regularization shrinks cleanly toward the prior.
  const shrunk = fitNonNegativeBayesianRidge(examples.slice(0, 4), { lambda: 10_000 });
  for (let j = 0; j < HOT_LINEAR_FEATURE_COUNT; j++) {
    assert.ok(Math.abs(shrunk.weights[j] - HOT_LINEAR_PRIOR.weights[j]) < 0.01);
  }
});

test('dwellMultiplier smoothly weights engaged reading time without unbounded growth', () => {
  assert.equal(dwellMultiplier(undefined), 1);
  assert.equal(dwellMultiplier(0), 1);
  assert.equal(dwellMultiplier(3_999), 1);
  assert.equal(dwellMultiplier(4_000), 1);
  assert.ok(dwellMultiplier(12_000) > 1.2);
  assert.ok(dwellMultiplier(30_000) > dwellMultiplier(12_000));
  assert.equal(dwellMultiplier(45_000), 1.75);
  assert.equal(dwellMultiplier(999_999), 1.75);
  assert.ok(signalWeight('open', 30_000) > signalWeight('open', 1_000));
  assert.ok(signalTarget('open', 30_000) > signalTarget('open', 1_000));
  assert.ok(signalWeight('zap') > signalWeight('reply'));
  assert.ok(signalWeight('reply') > signalWeight('save'));
  assert.ok(signalWeight('save') > signalWeight('like'));
  assert.ok(signalWeight('like') > signalWeight('open'));
});

test('readiness stages gate scoring, prior boosts engaged topics, and full fit personalizes causally', () => {
  const viewer = key(9999);
  const woodPosts = Array.from({ length: 14 }, (_, i) =>
    makePost(i + 1, {
      hours: 2,
      author: 100 + (i % 4),
      title: `Hand-cut dovetail joinery bench ${i}`,
      body: 'Walnut chisel planes and cabinet making notes.',
      topics: ['woodworking'],
    }),
  );
  const spacePosts = Array.from({ length: 16 }, (_, i) =>
    makePost(i + 100, {
      hours: 2,
      author: 200 + (i % 6),
      title: `Exoplanet transit photometry report ${i}`,
      body: 'Telescope calibration and spectral observations.',
      topics: ['astronomy'],
    }),
  );
  const allPosts = [...woodPosts, ...spacePosts];

  // Fewer than 3 engagements -> insufficient-data, empty scores.
  const sparseSignals: LocalPersonalSignal[] = woodPosts.slice(0, 2).map(p => ({
    targetId: p.id, author: p.pubkey, kind: 'open', at: now - 60,
    topics: extractPostTopicsList(p), keywords: extractHotKeywords(p),
  }));
  const sparseModel = trainHotLinearModel({
    viewer, follows: new Set(), localSignals: sparseSignals, posts: allPosts, signals: [], now,
  });
  assert.equal(sparseModel.stage, 'insufficient-data');
  assert.equal(scoreHotLinearPosts(sparseModel, allPosts, [], new Set()).size, 0);

  // 4 engagements -> prior stage lifts unseen woodworking posts above astronomy posts.
  const priorSignals: LocalPersonalSignal[] = woodPosts.slice(0, 4).map(p => ({
    targetId: p.id, author: p.pubkey, kind: 'save', at: now - 60,
    topics: extractPostTopicsList(p), keywords: extractHotKeywords(p),
  }));
  const priorModel = trainHotLinearModel({
    viewer, follows: new Set(), localSignals: priorSignals, posts: allPosts, signals: [], now,
  });
  assert.equal(priorModel.stage, 'prior');
  const priorScores = scoreHotLinearPosts(priorModel, allPosts, [], new Set());
  const unseenWood = woodPosts[13];
  const unseenSpace = spacePosts[15];
  assert.ok((priorScores.get(unseenWood.id) ?? 0) > (priorScores.get(unseenSpace.id) ?? 0) + 0.15);

  // 12 positives + 16 negatives -> personalized stage fits non-negative weights.
  const fullSignals: LocalPersonalSignal[] = woodPosts.slice(0, 12).map((p, i) => ({
    targetId: p.id, author: p.pubkey, kind: i % 2 === 0 ? 'save' : 'like', at: now - i * 300,
    topics: extractPostTopicsList(p), keywords: extractHotKeywords(p),
  }));
  const fullModel = trainHotLinearModel({
    viewer, follows: new Set(), localSignals: fullSignals, posts: allPosts, signals: [], now,
  });
  assert.equal(fullModel.stage, 'personalized');
  assert.ok(fullModel.stats.positives >= 10 && fullModel.stats.negatives >= 12);
  for (const w of fullModel.weights) assert.ok(w >= 0);

  const personal = scoreHotLinearPosts(fullModel, [unseenSpace, unseenWood], [], new Set());
  assert.ok((personal.get(unseenWood.id) ?? 0) > (personal.get(unseenSpace.id) ?? 0) + 0.2);

  // Rank integration boosts matching post while preserving baseline identity when empty.
  const baseOrder = rankHot([unseenSpace, unseenWood], { now });
  const emptyPersonalOrder = rankHot([unseenSpace, unseenWood], { now, personal: new Map() });
  assert.deepEqual(emptyPersonalOrder.map(p => p.id), baseOrder.map(p => p.id));
  assert.equal(
    hotScores([unseenSpace], { now })[0].score,
    hotScores([unseenSpace], { now, personal: new Map([[unseenSpace.id, NaN]]) })[0].score,
  );
  const personalizedOrder = rankHot([unseenSpace, unseenWood], { now, personal });
  assert.equal(personalizedOrder[0].id, unseenWood.id);

  // Topic membership is never overridden by personal scores.
  const filtered = allPosts.filter(p => matchesTopic(p, 'astronomy'));
  const topicRanked = rankHot(filtered, { now, topic: 'astronomy', personal });
  assert.ok(topicRanked.every(p => matchesTopic(p, 'astronomy')));
});

test('co-engager similarity lifts unseen discussions endorsed by peers with shared taste', () => {
  const viewer = key(8888);
  const twin = key(7777);
  const otherPeer = key(6666);

  const shared = Array.from({ length: 4 }, (_, i) =>
    makePost(i + 1, { author: 10 + i, title: `Shared thread ${i}`, topics: ['design'] }),
  );
  // Candidate has an unseen topic, author, and unrelated title — only twin endorsed it.
  const twinPick = makePost(50, { author: 500, title: 'Quiet fermentation cellar log', topics: ['culinary'] });
  const neutral = makePost(51, { author: 501, title: 'Unrelated bicycle tire pressure guide', topics: ['cycling'] });
  const posts = [...shared, twinPick, neutral];

  const relaySignals: HotSignal[] = [
    ...shared.map(p => ({ target: p.id, actor: twin, at: now - 120, kind: 'like' as const })),
    { target: twinPick.id, actor: twin, at: now - 60, kind: 'zap' },
    { target: neutral.id, actor: otherPeer, at: now - 60, kind: 'like' },
  ];
  const localSignals: LocalPersonalSignal[] = shared.map(p => ({
    targetId: p.id, author: p.pubkey, kind: 'save', at: now - 90,
    topics: extractPostTopicsList(p), keywords: extractHotKeywords(p),
  }));

  const model = trainHotLinearModel({
    viewer, follows: new Set(), localSignals, posts, signals: relaySignals, now,
  });
  assert.ok((model.coEngagers[twin] ?? 0) > 0, 'twin peer should be discovered as a co-engager');
  assert.equal(model.coEngagers[otherPeer], undefined);

  const scores = scoreHotLinearPosts(model, [twinPick, neutral], relaySignals, new Set());
  assert.ok((scores.get(twinPick.id) ?? 0) > (scores.get(neutral.id) ?? 0));
});

test('applyLiveHotSignal updates affinities incrementally and enforces storage caps', () => {
  const viewer = key(10000);
  let model = createEmptyHotLinearModel(viewer, now);

  // Self-authored signals are ignored.
  model = applyLiveHotSignal(model, {
    targetId: key(1), author: viewer, kind: 'zap', at: now, topics: ['self'], keywords: ['self'],
  });
  assert.equal(model.stats.engaged, 0);

  // Feed 110 distinct authors/topics/keywords to verify pruning caps hold.
  for (let i = 1; i <= 110; i++) {
    model = applyLiveHotSignal(model, {
      targetId: key(i),
      author: key(i),
      kind: i % 3 === 0 ? 'save' : 'open',
      at: now + i,
      topics: [`topic-${i}`],
      keywords: [`keyword${i}`],
    });
  }
  assert.equal(model.stage, 'prior');
  assert.equal(model.stats.engaged, 110);
  assert.ok(Object.keys(model.authors).length <= MAX_STORED_AUTHORS);
  assert.ok(Object.keys(model.topics).length <= MAX_STORED_TOPICS);
  assert.ok(Object.keys(model.keywords).length <= MAX_STORED_KEYWORDS);
});

test('runtime compact storage roundtrips, survives corrupt data, bounds size, and resets cleanly', () => {
  withMockStorage(mem => {
    // 1. Corrupt localStorage never throws.
    mem.storage.setItem(HOT_LINEAR_STORAGE_KEY, '{broken json');
    const rt0 = createHotLinearRuntime();
    assert.equal(rt0.summary('guest').hasData, false);

    // 2. Record MAX_LOCAL_SIGNALS + 20 posts, flush, and verify bounded compact storage.
    const rt1 = createHotLinearRuntime();
    const recorded: Post[] = [];
    for (let i = 1; i <= MAX_LOCAL_SIGNALS + 20; i++) {
      const p = makePost(i, {
        author: 300 + (i % 60),
        title: `Compact woodworking project notes number ${i}`,
        topics: ['woodworking', `craft${i % 12}`],
      });
      recorded.push(p);
      rt1.record('guest', p, i % 4 === 0 ? 'save' : 'open', i % 2 === 0 ? 18_000 : undefined);
    }
    rt1.flush();

    const raw = mem.storage.getItem(HOT_LINEAR_STORAGE_KEY);
    assert.ok(raw && raw.length > 0);
    assert.ok(raw.length < 36_000, `maxed-out tuple storage should stay compact, got ${raw.length} B`);

    // 3. Hydrate into a fresh runtime and verify persisted model immediately scores.
    const rt2 = createHotLinearRuntime();
    const summary = rt2.summary('guest');
    assert.equal(summary.hasData, true);
    assert.equal(summary.stage, 'prior');
    assert.ok(summary.engaged >= MAX_LOCAL_SIGNALS);

    const unseen = makePost(999, {
      author: 305,
      title: 'Compact woodworking dovetail fixture',
      topics: ['woodworking'],
    });
    const scores = rt2.score('guest', [unseen], [], new Set());
    assert.ok((scores.get(unseen.id) ?? 0) > 0.2);

    // 4. Sanitizer rejects invalid schemas cleanly.
    assert.equal(sanitizeStoredHotLinearModel({ v: 999 }), null);
    assert.equal(sanitizeStoredHotLinearModel(null), null);

    // 5. Reset removes stored taste cleanly.
    rt2.reset('guest');
    assert.equal(rt2.summary('guest').hasData, false);
    assert.equal(mem.storage.getItem(HOT_LINEAR_STORAGE_KEY), null);
  });
});

test('performance regression: 700 posts, 2000 signals, 128 engagements train & score within budget', t => {
  const viewer = key(99999);
  const topics = ['nostr', 'woodworking', 'photography', 'linux', 'cooking', 'music', 'bitcoin', 'science'];
  const posts = Array.from({ length: 700 }, (_, i) =>
    makePost(i + 1, {
      hours: i / 80,
      author: (i % 90) + 1,
      title: `Field report ${i} exploring ${topics[i % topics.length]} craft and open tools`,
      body: 'Detailed writeup with practical notes, measurements, and community feedback.',
      topics: [topics[i % topics.length]],
    }),
  );
  const signals: HotSignal[] = posts.slice(0, 100).flatMap((p, idx) =>
    Array.from({ length: 20 }, (_, j) => ({
      target: p.id,
      actor: key(5000 + ((idx * 7 + j) % 120)),
      at: now - j * 300,
      kind: j % 5 === 0 ? 'reply' as const : 'like' as const,
    })),
  );
  const localSignals: LocalPersonalSignal[] = posts.slice(0, MAX_LOCAL_SIGNALS).map((p, i) => ({
    targetId: p.id,
    author: p.pubkey,
    kind: i % 5 === 0 ? 'save' : i % 3 === 0 ? 'like' : 'open',
    at: now - i * 600,
    dwellMs: i % 2 === 0 ? 15_000 : undefined,
    topics: extractPostTopicsList(p),
    keywords: extractHotKeywords(p),
  }));
  const follows = new Set(Array.from({ length: 40 }, (_, i) => key(5000 + i)));

  const t0 = performance.now();
  const model = trainHotLinearModel({ viewer, follows, localSignals, posts, signals, now });
  const trainMs = performance.now() - t0;

  const t1 = performance.now();
  const scored = scoreHotLinearPosts(model, posts, signals, follows);
  const scoreMs = performance.now() - t1;

  assert.equal(model.stage, 'personalized');
  assert.ok(scored.size > 0);
  assert.ok(trainMs < 250, `train took ${trainMs.toFixed(2)} ms (budget 250 ms)`);
  assert.ok(scoreMs < 150, `score took ${scoreMs.toFixed(2)} ms (budget 150 ms)`);

  // Verify runtime reference-equality memoization hits quickly and returns identical Map ref.
  withMockStorage(() => {
    const rt = createHotLinearRuntime();
    for (const p of posts.slice(0, 6)) rt.record(viewer, p, 'save');
    const first = rt.score(viewer, posts, signals, follows);
    const t2 = performance.now();
    const second = rt.score(viewer, posts, signals, follows);
    const cacheMs = performance.now() - t2;
    assert.equal(second, first, 'unchanged inputs should hit cached score map');
    assert.ok(cacheMs < 5, `cached score took ${cacheMs.toFixed(3)} ms`);
    t.diagnostic(
      `700 posts, 2000 signals, 128 local: train ${trainMs.toFixed(2)} ms, score ${scoreMs.toFixed(2)} ms, cache ${cacheMs.toFixed(4)} ms`,
    );
  });
});

test('scoreHotLinearComments ranks engaged authors, co-engager picks, and follow-upvoted replies cleanly', () => {
  const viewer = key(8100);
  const twin = key(8101);
  const follow = key(8102);
  const engagedAuthor = 8201;
  const coAuthor = 8202;
  const neutralAuthor = 8203;
  const followLikedAuthor = 8204;

  const shared = Array.from({ length: 4 }, (_, i) =>
    makePost(8300 + i, { author: i < 2 ? engagedAuthor : 8210 + i, title: `Shared woodwork ${i}`, topics: ['woodworking'] }),
  );
  const coAuthorPast = makePost(8350, { author: coAuthor, title: 'Chisel honing jig notes', topics: ['woodworking'] });
  const posts = [...shared, coAuthorPast];

  const relaySignals: HotSignal[] = [
    ...shared.map(p => ({ target: p.id, actor: twin, at: now - 120, kind: 'like' as const })),
    { target: coAuthorPast.id, actor: twin, at: now - 60, kind: 'zap' },
  ];
  const localSignals: LocalPersonalSignal[] = shared.map(p => ({
    targetId: p.id, author: p.pubkey, kind: 'save', at: now - 90,
    topics: extractPostTopicsList(p), keywords: extractHotKeywords(p),
  }));

  const model = trainHotLinearModel({
    viewer, follows: new Set([follow]), localSignals, posts, signals: relaySignals, now,
  });

  const cEngaged = makePost(8401, { author: engagedAuthor, title: '', body: 'Direct engaged author reply' });
  const cCoAuthor = makePost(8402, { author: coAuthor, title: '', body: 'Co-engager author reply' });
  const cFollowUpvoted = makePost(8403, { author: followLikedAuthor, title: '', body: 'Follow upvoted reply' });
  const cTwinUpvoted = makePost(8404, { author: neutralAuthor, title: '', body: 'Twin upvoted reply' });
  const cNeutral = makePost(8405, { author: neutralAuthor, title: '', body: 'Neutral stranger reply' });
  const cSelf = makePost(8406, { author: 8100, title: '', body: 'Viewer own reply' });

  const comments = [cEngaged, cCoAuthor, cFollowUpvoted, cTwinUpvoted, cNeutral, cSelf];
  const likes = {
    [cFollowUpvoted.id]: [follow],
    [cTwinUpvoted.id]: [twin],
    [cNeutral.id]: [key(8999)],
  };

  const scores = scoreHotLinearComments(model, comments, likes, new Set([follow]));
  assert.ok((scores.get(cEngaged.id) ?? 0) > 0, 'engaged author comment should receive positive lift');
  assert.ok((scores.get(cCoAuthor.id) ?? 0) > 0, 'co-engager author comment should receive positive lift');
  assert.ok((scores.get(cFollowUpvoted.id) ?? 0) > 0, 'follow-upvoted comment should receive positive lift');
  assert.ok((scores.get(cTwinUpvoted.id) ?? 0) > 0, 'co-engager-upvoted comment should receive positive lift');
  assert.equal(scores.get(cNeutral.id), undefined, 'neutral comment with unrelated vote should have 0 personal lift');
  assert.equal(scores.get(cSelf.id), undefined, 'viewer own comment should not self-boost');

  // Runtime memoization returns the exact cached map for unchanged inputs.
  withMockStorage(() => {
    const rt = createHotLinearRuntime();
    for (const p of shared) rt.record(viewer, p, 'save');
    const followsSet = new Set([follow]);
    const first = rt.scoreComments(viewer, comments, likes, followsSet);
    const second = rt.scoreComments(viewer, comments, likes, followsSet);
    assert.equal(second, first);
    assert.ok((first.get(cEngaged.id) ?? 0) > 0);
  });
});
