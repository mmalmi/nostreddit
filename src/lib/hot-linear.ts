/**
 * Resource-optimized Non-Negative Bayesian Ridge personalization model for Hot.
 *
 * Pure TypeScript with zero DOM or Svelte dependencies. Uses flat Float64Array
 * normal equations, WeakMap-cached keyword/peer projections, leave-one-post-out
 * causal training, and zero-allocation candidate scoring (~1–3 ms fit/rank).
 */
import { postTopics, type Post } from './posts';
import type { HotSignal } from './hot';
import { foldSearchText } from './discovery/query';

export type PersonalSignalKind = 'zap' | 'reply' | 'save' | 'like' | 'open';
export type HotLinearStage = 'insufficient-data' | 'prior' | 'personalized';

export const HOT_LINEAR_VERSION = 1;
export const HOT_LINEAR_FEATURE_COUNT = 10;
export const MIN_DWELL_MS = 4_000;
export const MAX_DWELL_MS = 45_000;
export const MIN_ENGAGED_FOR_PRIOR = 3;
export const MIN_TRAIN_POSITIVES = 10;
export const MIN_TRAIN_NEGATIVES = 12;

export const MAX_STORED_AUTHORS = 96;
export const MAX_STORED_TOPICS = 48;
export const MAX_STORED_KEYWORDS = 96;
export const MAX_STORED_CO_ENGAGERS = 32;
export const MAX_STORED_CO_ENGAGER_AUTHORS = 96;
export const MAX_LOCAL_SIGNALS = 128;

const MAX_TRAIN_POSITIVES = 96;
const MAX_TRAIN_NEGATIVES = 192;
const DEFAULT_LAMBDA = 24;
const COORDINATE_DESCENT_SWEEPS = 60;
const HALF_LIFE_DAYS = 60;

export const SIGNAL_WEIGHTS: Readonly<Record<PersonalSignalKind, number>> = Object.freeze({
  zap: 4.0,
  reply: 3.0,
  save: 2.5,
  like: 1.0,
  open: 0.65,
});

export const SIGNAL_TARGETS: Readonly<Record<PersonalSignalKind, number>> = Object.freeze({
  zap: 1.0,
  reply: 0.80,
  save: 0.70,
  like: 0.45,
  open: 0.30,
});

/**
 * Calibrated non-negative prior over the 10 forum features:
 * [authorStrong, authorLike, authorRead, authorEngRate,
 *  topicAff, keywordAff, coEngagerPost, coEngagerAuthor, followEndorse, socialBase]
 */
export const HOT_LINEAR_PRIOR = Object.freeze({
  intercept: 0.30,
  weights: Object.freeze([
    0.050, // authorStrong (zap / reply / bookmark)
    0.020, // authorLike
    0.016, // authorRead (thread open + dwell)
    0.065, // authorEngRate
    0.070, // topicAffinity (forum topics)
    0.045, // keywordAffinity (title/prose keywords)
    0.075, // coEngagerPost
    0.028, // coEngagerAuthor
    0.050, // followEndorse
    0.012, // socialBase
  ] as readonly number[]),
  means: Object.freeze([
    0.12, 0.22, 0.26, 0.22, 0.35, 0.24, 0.24, 0.30, 0.55, 0.45,
  ] as readonly number[]),
  stds: Object.freeze([
    0.32, 0.44, 0.48, 0.34, 0.52, 0.40, 0.42, 0.40, 0.88, 0.75,
  ] as readonly number[]),
});

export interface LocalPersonalSignal {
  targetId: string;
  author: string;
  kind: PersonalSignalKind;
  at: number;
  dwellMs?: number;
  topics?: readonly string[];
  keywords?: readonly string[];
}

export interface AuthorAffinity {
  /** Weighted strong intents (zap/reply/save). */
  s: number;
  /** Weighted likes. */
  l: number;
  /** Weighted reads (open + dwell). */
  r: number;
  /** Total recency-decayed engagement weight. */
  w: number;
  /** Distinct seen posts by this author. */
  n: number;
}

export interface HotLinearStats {
  engaged: number;
  authors: number;
  topics: number;
  keywords: number;
  coEngagers: number;
  positives: number;
  negatives: number;
  trainMs: number;
}

export interface HotLinearModelState {
  v: number;
  viewer: string;
  stage: HotLinearStage;
  updatedAt: number;
  intercept: number;
  weights: number[];
  means: number[];
  stds: number[];
  authors: Record<string, AuthorAffinity>;
  topics: Record<string, number>;
  keywords: Record<string, number>;
  coEngagers: Record<string, number>;
  coAuthors: Record<string, number>;
  stats: HotLinearStats;
}

export interface LinearExample {
  features: Float64Array;
  isPositive: boolean;
  target: number;
  sampleWeight: number;
}

export interface TrainHotLinearInput {
  viewer: string;
  follows: ReadonlySet<string>;
  localSignals: readonly LocalPersonalSignal[];
  posts: readonly Post[];
  signals: readonly HotSignal[];
  now?: number;
  lambda?: number;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const URL_RE = /https?:\/\/\S+/gi;
const NOSTR_RE = /\b(?:nostr:)?(?:npub|nsec|note|nprofile|nevent|naddr|nhash)1[0-9a-z]+\b/gi;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const PURE_NUM_RE = /^\d+$/;

const KEYWORD_STOPWORDS = new Set(
  'the and for are but not you all can had her was one our out day get has him his how its may new now old see two way who did let put say she too use this that with from have your about just more what when where which their there they them then than been were will would could should into onto over under some such only very also here even most much many make made like time know take year good come back after first well work want give look think really still being going doing these those because through before while without other every always never today tonight post posts thread threads comment comments reply replies link http https www com org net nostr general'.split(' '),
);

const keywordCache = new WeakMap<Post, readonly string[]>();
const topicListCache = new WeakMap<Post, readonly string[]>();

function tokenizeKeywords(text: string, maxChars: number): string[] {
  if (!text) return [];
  const cleaned = foldSearchText(text.slice(0, maxChars))
    .replace(URL_RE, ' ')
    .replace(NOSTR_RE, ' ')
    .replace(NON_WORD_RE, ' ')
    .trim();
  if (!cleaned) return [];
  const out: string[] = [];
  for (const part of cleaned.split(' ')) {
    if (part.length < 3 || part.length > 24) continue;
    if (PURE_NUM_RE.test(part) || KEYWORD_STOPWORDS.has(part)) continue;
    out.push(part);
  }
  return out;
}

/** Extract up to 8 informative keywords from a post's title and body (WeakMap-cached). */
export function extractHotKeywords(post: Post): readonly string[] {
  let cached = keywordCache.get(post);
  if (cached) return cached;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (tokens: string[], limit: number) => {
    let added = 0;
    for (const token of tokens) {
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (++added >= limit || out.length >= 8) break;
    }
  };
  add(tokenizeKeywords(post.title, 200), 5);
  if (out.length < 8 && post.body) add(tokenizeKeywords(post.body, 360), 8 - out.length);
  keywordCache.set(post, out);
  return out;
}

export function extractPostTopicsList(post: Post): readonly string[] {
  let cached = topicListCache.get(post);
  if (cached) return cached;
  const out: string[] = [];
  for (const tag of postTopics(post)) {
    if (tag && tag !== 'general') out.push(tag);
    if (out.length >= 6) break;
  }
  topicListCache.set(post, out);
  return out;
}

export function dwellMultiplier(dwellMs: number | undefined): number {
  if (!dwellMs || !Number.isFinite(dwellMs) || dwellMs < MIN_DWELL_MS) return 1;
  const clamped = Math.min(MAX_DWELL_MS, dwellMs);
  const ratio = Math.log1p((clamped - MIN_DWELL_MS) / 5_000)
    / Math.log1p((MAX_DWELL_MS - MIN_DWELL_MS) / 5_000);
  return 1 + 0.75 * Math.max(0, Math.min(1, ratio));
}

export function signalWeight(kind: PersonalSignalKind, dwellMs?: number): number {
  return kind === 'open' ? SIGNAL_WEIGHTS.open * dwellMultiplier(dwellMs) : SIGNAL_WEIGHTS[kind];
}

export function signalTarget(kind: PersonalSignalKind, dwellMs?: number): number {
  if (kind !== 'open') return SIGNAL_TARGETS[kind];
  const bonus = Math.max(0, Math.min(1, (dwellMultiplier(dwellMs) - 1) / 0.75));
  return SIGNAL_TARGETS.open + 0.12 * bonus;
}

export function recencyDecay(at: number, now: number, halfLifeDays = HALF_LIFE_DAYS): number {
  const ageDays = Math.max(0, (now - at) / 86_400);
  return Math.pow(0.5, ageDays / halfLifeDays);
}

function round3(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Exact Non-Negative Bayesian Ridge Regression via cyclic coordinate descent on
 * a flat Float64Array (d+1)x(d+1) normal equations matrix (zero nested arrays).
 */
export function fitNonNegativeBayesianRidge(
  examples: readonly LinearExample[],
  options: {
    lambda?: number;
    priorWeights?: readonly number[];
  } = {},
): { intercept: number; weights: number[]; means: number[]; stds: number[] } {
  const d = HOT_LINEAR_FEATURE_COUNT;
  const n = examples.length;
  const lambda = options.lambda ?? DEFAULT_LAMBDA;
  const priorWeights = options.priorWeights ?? HOT_LINEAR_PRIOR.weights;

  const means = new Float64Array(d);
  const stds = new Float64Array(d);
  stds.fill(1);
  if (n > 0) {
    for (let j = 0; j < d; j++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += examples[i].features[j];
      const mean = sum / n;
      means[j] = mean;
      let variance = 0;
      for (let i = 0; i < n; i++) {
        const diff = examples[i].features[j] - mean;
        variance += diff * diff;
      }
      const std = Math.sqrt(variance / n);
      stds[j] = std > 1e-6 ? std : 1;
    }
  }

  const p = d + 1;
  const prior = new Float64Array(p);
  for (let j = 0; j < d; j++) prior[j + 1] = Math.max(0, priorWeights[j] ?? 0);

  let posWeightSum = 0;
  let negCount = 0;
  for (let i = 0; i < n; i++) {
    if (examples[i].isPositive) posWeightSum += examples[i].sampleWeight;
    else negCount++;
  }
  const negScale = posWeightSum > 0 && negCount > 0 ? posWeightSum / negCount : 1;

  const G = new Float64Array(p * p);
  const rhs = new Float64Array(p);
  G[0] = 1e-4;
  for (let j = 1; j < p; j++) {
    G[j * p + j] = lambda;
    rhs[j] = lambda * prior[j];
  }

  const z = new Float64Array(p);
  z[0] = 1;
  for (let i = 0; i < n; i++) {
    const ex = examples[i];
    const sw = ex.isPositive ? ex.sampleWeight : negScale;
    for (let j = 0; j < d; j++) z[j + 1] = (ex.features[j] - means[j]) / stds[j];
    for (let r = 0; r < p; r++) {
      const zr = z[r] * sw;
      rhs[r] += zr * ex.target;
      const rowOffset = r * p;
      for (let c = r; c < p; c++) G[rowOffset + c] += zr * z[c];
    }
  }
  for (let r = 0; r < p; r++) {
    for (let c = 0; c < r; c++) G[r * p + c] = G[c * p + r];
  }

  const theta = new Float64Array(prior);
  theta[0] = HOT_LINEAR_PRIOR.intercept;
  for (let sweep = 0; sweep < COORDINATE_DESCENT_SWEEPS; sweep++) {
    let maxDelta = 0;
    for (let j = 0; j < p; j++) {
      let acc = rhs[j];
      const rowOffset = j * p;
      for (let k = 0; k < p; k++) {
        if (k !== j) acc -= G[rowOffset + k] * theta[k];
      }
      let next = acc / G[rowOffset + j];
      if (j > 0 && next < 0) next = 0;
      const delta = Math.abs(next - theta[j]);
      if (delta > maxDelta) maxDelta = delta;
      theta[j] = next;
    }
    if (maxDelta < 1e-9) break;
  }

  return {
    intercept: theta[0],
    weights: Array.from(theta.subarray(1)),
    means: Array.from(means),
    stds: Array.from(stds),
  };
}

export function createEmptyHotLinearModel(
  viewer: string,
  now = Math.floor(Date.now() / 1_000),
): HotLinearModelState {
  return {
    v: HOT_LINEAR_VERSION,
    viewer: viewer || 'guest',
    stage: 'insufficient-data',
    updatedAt: now,
    intercept: HOT_LINEAR_PRIOR.intercept,
    weights: [...HOT_LINEAR_PRIOR.weights],
    means: [...HOT_LINEAR_PRIOR.means],
    stds: [...HOT_LINEAR_PRIOR.stds],
    authors: {},
    topics: {},
    keywords: {},
    coEngagers: {},
    coAuthors: {},
    stats: {
      engaged: 0, authors: 0, topics: 0, keywords: 0, coEngagers: 0,
      positives: 0, negatives: 0, trainMs: 0,
    },
  };
}

export function isHotLinearActive(model: HotLinearModelState | null | undefined): model is HotLinearModelState {
  return Boolean(
    model
    && model.v === HOT_LINEAR_VERSION
    && model.stage !== 'insufficient-data'
    && model.weights.length === HOT_LINEAR_FEATURE_COUNT,
  );
}

interface ViewerPostAgg {
  postId: string;
  author: string;
  strong: number;
  like: number;
  read: number;
  weight: number;
  target: number;
  latestAt: number;
  topics: readonly string[];
  keywords: readonly string[];
}

function peerSignalStrength(kind: HotSignal['kind']): number {
  return kind === 'zap' ? 3.5 : kind === 'reply' ? 2.0 : 1.0;
}

// Cache peer aggregation per signals array reference so re-scoring without new
// relay signals avoids rescanning thousands of HotSignal entries.
type PeerByPost = Map<string, Map<string, number>>;
const peerIndexCache = new WeakMap<readonly HotSignal[], PeerByPost>();

function getPeerByPost(signals: readonly HotSignal[]): PeerByPost {
  let cached = peerIndexCache.get(signals);
  if (cached) return cached;
  cached = new Map();
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i];
    if (!Number.isFinite(s.at)) continue;
    let actors = cached.get(s.target);
    if (!actors) {
      actors = new Map();
      cached.set(s.target, actors);
    }
    const w = peerSignalStrength(s.kind);
    const prev = actors.get(s.actor) ?? 0;
    if (w > prev) actors.set(s.actor, w);
  }
  peerIndexCache.set(signals, cached);
  return cached;
}

function topNObject<T>(
  entries: Iterable<[string, T]>,
  score: (value: T) => number,
  max: number,
  mapValue: (value: T) => T,
): Record<string, T> {
  const sorted = [...entries]
    .filter(([, v]) => score(v) > 0)
    .sort((a, b) => score(b[1]) - score(a[1]) || a[0].localeCompare(b[0]))
    .slice(0, max);
  const out: Record<string, T> = {};
  for (const [k, v] of sorted) out[k] = mapValue(v);
  return out;
}

function topKMean(values: readonly string[], lookup: (key: string) => number, k: number): number {
  if (!values.length) return 0;
  let s0 = 0, s1 = 0, s2 = 0;
  for (let i = 0; i < values.length; i++) {
    const v = lookup(values[i]);
    if (v <= 0) continue;
    if (v >= s0) { s2 = s1; s1 = s0; s0 = v; }
    else if (v >= s1) { s2 = s1; s1 = v; }
    else if (v > s2) { s2 = v; }
  }
  if (s0 <= 0) return 0;
  if (k <= 1 || s1 <= 0) return s0;
  if (k === 2 || s2 <= 0) return (s0 + s1) / 2;
  return (s0 + s1 + s2) / 3;
}

export function trainHotLinearModel(input: TrainHotLinearInput): HotLinearModelState {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const viewer = input.viewer || 'guest';
  const now = input.now ?? Math.floor(Date.now() / 1_000);
  const postById = new Map<string, Post>();
  for (let i = 0; i < input.posts.length; i++) postById.set(input.posts[i].id, input.posts[i]);

  // 1. Aggregate viewer's local + on-network signals per target post.
  const viewerMap = new Map<string, ViewerPostAgg>();
  const addViewer = (
    targetId: string,
    author: string,
    kind: PersonalSignalKind,
    at: number,
    dwellMs?: number,
    topics?: readonly string[],
    keywords?: readonly string[],
  ) => {
    if (!author || author === viewer) return;
    const post = postById.get(targetId);
    const resolvedTopics = topics?.length ? topics : post ? extractPostTopicsList(post) : [];
    const resolvedKeywords = keywords?.length ? keywords : post ? extractHotKeywords(post) : [];
    const w = signalWeight(kind, dwellMs);
    const t = signalTarget(kind, dwellMs);
    let agg = viewerMap.get(targetId);
    if (!agg) {
      agg = {
        postId: targetId, author, strong: 0, like: 0, read: 0, weight: 0,
        target: 0, latestAt: at, topics: resolvedTopics, keywords: resolvedKeywords,
      };
      viewerMap.set(targetId, agg);
    } else {
      if (at > agg.latestAt) agg.latestAt = at;
      if (!agg.topics.length && resolvedTopics.length) agg.topics = resolvedTopics;
      if (!agg.keywords.length && resolvedKeywords.length) agg.keywords = resolvedKeywords;
    }
    if (kind === 'zap' || kind === 'reply' || kind === 'save') {
      agg.strong = Math.max(agg.strong, w);
    } else if (kind === 'like') {
      agg.like = Math.max(agg.like, w);
    } else {
      agg.read = Math.max(agg.read, w);
    }
    agg.weight = agg.strong + agg.like + agg.read;
    if (t > agg.target) agg.target = t;
  };

  for (let i = 0; i < input.localSignals.length; i++) {
    const s = input.localSignals[i];
    addViewer(s.targetId, s.author, s.kind, s.at, s.dwellMs, s.topics, s.keywords);
  }
  if (HEX_64_RE.test(viewer)) {
    for (let i = 0; i < input.signals.length; i++) {
      const s = input.signals[i];
      if (s.actor !== viewer) continue;
      const post = postById.get(s.target);
      if (post) addViewer(post.id, post.pubkey, s.kind, s.at);
    }
  }

  const viewerPosts = [...viewerMap.values()];

  // 2. Recency-decayed author, topic, and keyword affinities + LOO deltas.
  const authorMap = new Map<string, AuthorAffinity>();
  const topicMap = new Map<string, number>();
  const kwMap = new Map<string, number>();
  const looPost = new Map<string, { s: number; l: number; r: number; w: number; dec: number }>();

  for (let i = 0; i < viewerPosts.length; i++) {
    const vp = viewerPosts[i];
    const dec = recencyDecay(vp.latestAt, now);
    const sC = dec * vp.strong;
    const lC = dec * vp.like;
    const rC = dec * vp.read;
    const wC = dec * vp.weight;
    let a = authorMap.get(vp.author);
    if (!a) {
      a = { s: 0, l: 0, r: 0, w: 0, n: 0 };
      authorMap.set(vp.author, a);
    }
    a.s += sC; a.l += lC; a.r += rC; a.w += wC;
    looPost.set(vp.postId, { s: sC, l: lC, r: rC, w: wC, dec });

    const topicStep = Math.min(3, wC);
    for (let t = 0; t < vp.topics.length; t++) {
      const tag = vp.topics[t];
      topicMap.set(tag, (topicMap.get(tag) ?? 0) + topicStep);
    }
    const kwStep = Math.min(2.5, wC) * 0.7;
    for (let k = 0; k < vp.keywords.length; k++) {
      const kw = vp.keywords[k];
      kwMap.set(kw, (kwMap.get(kw) ?? 0) + kwStep);
    }
  }

  const seenByAuthor = new Map<string, number>();
  for (let i = 0; i < input.posts.length; i++) {
    const p = input.posts[i];
    if (p.pubkey === viewer) continue;
    seenByAuthor.set(p.pubkey, (seenByAuthor.get(p.pubkey) ?? 0) + 1);
  }
  for (const [pk, entry] of authorMap) entry.n = seenByAuthor.get(pk) ?? 0;

  // 3. Peer co-engager similarities from already-observed Hot signals (0 extra network calls).
  const peerByPost = getPeerByPost(input.signals);
  const peerActivity = new Map<string, number>();
  const peerAuthorWeight = new Map<string, Map<string, number>>();
  for (const [postId, actors] of peerByPost) {
    const author = postById.get(postId)?.pubkey;
    for (const [actor, w] of actors) {
      if (actor === viewer) continue;
      peerActivity.set(actor, (peerActivity.get(actor) ?? 0) + w);
      if (author && actor !== author) {
        let byAuthor = peerAuthorWeight.get(actor);
        if (!byAuthor) { byAuthor = new Map(); peerAuthorWeight.set(actor, byAuthor); }
        byAuthor.set(author, (byAuthor.get(author) ?? 0) + w);
      }
    }
  }

  let viewerDecayedTotal = 0;
  for (let i = 0; i < viewerPosts.length; i++) {
    viewerDecayedTotal += recencyDecay(viewerPosts[i].latestAt, now) * viewerPosts[i].weight;
  }
  const viewerNorm = Math.sqrt(Math.max(1, viewerDecayedTotal));

  const coEngagerSim = new Map<string, number>();
  const looCoSim = new Map<string, Map<string, number>>();
  for (let i = 0; i < viewerPosts.length; i++) {
    const vp = viewerPosts[i];
    const peers = peerByPost.get(vp.postId);
    if (!peers || !peers.size) continue;
    const dec = recencyDecay(vp.latestAt, now);
    const idf = 1 / Math.log2(2 + peers.size);
    const contrib = new Map<string, number>();
    for (const [peer, pw] of peers) {
      if (peer === viewer || peer === vp.author) continue;
      const pNorm = Math.sqrt((peerActivity.get(peer) ?? pw) + 8);
      const c = (dec * Math.sqrt(vp.weight * pw) * idf) / (viewerNorm * pNorm);
      if (c <= 0) continue;
      coEngagerSim.set(peer, (coEngagerSim.get(peer) ?? 0) + c);
      contrib.set(peer, c);
    }
    if (contrib.size) looCoSim.set(vp.postId, contrib);
  }

  const topCoEngagers = new Map(
    [...coEngagerSim.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_STORED_CO_ENGAGERS),
  );
  const coAuthorMap = new Map<string, number>();
  for (const [peer, sim] of topCoEngagers) {
    const byAuthor = peerAuthorWeight.get(peer);
    if (!byAuthor) continue;
    for (const [author, w] of byAuthor) {
      if (author === viewer) continue;
      coAuthorMap.set(author, (coAuthorMap.get(author) ?? 0) + sim * Math.log1p(w));
    }
  }
  const topCoAuthors = new Map(
    [...coAuthorMap.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_STORED_CO_ENGAGER_AUTHORS),
  );

  // 4. Leave-one-post-out training examples over known feed posts.
  const positives: { post: Post; agg: ViewerPostAgg }[] = [];
  const negatives: Post[] = [];
  for (let i = 0; i < input.posts.length; i++) {
    const p = input.posts[i];
    if (p.pubkey === viewer) continue;
    const agg = viewerMap.get(p.id);
    if (agg) positives.push({ post: p, agg });
    else negatives.push(p);
  }
  positives.sort((a, b) => b.post.created_at - a.post.created_at || a.post.id.localeCompare(b.post.id));
  const selectedPos = positives.slice(0, MAX_TRAIN_POSITIVES);
  negatives.sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  const selectedNeg = negatives.length <= MAX_TRAIN_NEGATIVES
    ? negatives
    : Array.from({ length: MAX_TRAIN_NEGATIVES }, (_, i) =>
        negatives[Math.floor((i * negatives.length) / MAX_TRAIN_NEGATIVES)]);

  const buildExampleFeatures = (post: Post): Float64Array => {
    const f = new Float64Array(HOT_LINEAR_FEATURE_COUNT);
    const aff = authorMap.get(post.pubkey);
    const loo = looPost.get(post.id);
    const aS = Math.max(0, (aff?.s ?? 0) - (loo?.s ?? 0));
    const aL = Math.max(0, (aff?.l ?? 0) - (loo?.l ?? 0));
    const aR = Math.max(0, (aff?.r ?? 0) - (loo?.r ?? 0));
    const aW = Math.max(0, (aff?.w ?? 0) - (loo?.w ?? 0));
    const engRate = aW / (Math.max(0, (seenByAuthor.get(post.pubkey) ?? 0) - 1) + 4);

    const topicStep = loo ? Math.min(3, loo.w) : 0;
    const kwStep = loo ? Math.min(2.5, loo.w) * 0.7 : 0;
    const topics = extractPostTopicsList(post);
    const keywords = extractHotKeywords(post);
    const topicScore = topKMean(topics, tag => Math.max(0, (topicMap.get(tag) ?? 0) - topicStep), 2);
    const kwScore = topKMean(keywords, kw => Math.max(0, (kwMap.get(kw) ?? 0) - kwStep), 3);

    const peers = peerByPost.get(post.id);
    const looSim = looCoSim.get(post.id);
    let coPost = 0, followW = 0, socialW = 0;
    if (peers) {
      for (const [actor, w] of peers) {
        if (actor === viewer || actor === post.pubkey) continue;
        const sim = Math.max(0, (topCoEngagers.get(actor) ?? 0) - (looSim?.get(actor) ?? 0));
        if (sim > 1e-6) coPost += sim * w;
        if (input.follows.has(actor)) followW += w;
        socialW += w;
      }
    }
    let coAuthor = topCoAuthors.get(post.pubkey) ?? 0;
    if (looSim && peers) {
      for (const [actor, delta] of looSim) {
        const pw = peerAuthorWeight.get(actor)?.get(post.pubkey) ?? 0;
        if (pw > 0) coAuthor = Math.max(0, coAuthor - delta * Math.log1p(pw));
      }
    }
    f[0] = Math.log1p(aS);
    f[1] = Math.log1p(aL);
    f[2] = Math.log1p(aR);
    f[3] = Math.log1p(engRate);
    f[4] = Math.log1p(topicScore);
    f[5] = Math.log1p(kwScore);
    f[6] = Math.log1p(coPost * 10);
    f[7] = Math.log1p(coAuthor * 5);
    f[8] = Math.log1p(followW);
    f[9] = Math.log1p(socialW * 0.35);
    return f;
  };

  // 5. Readiness gate & Bayesian Ridge fit.
  const engaged = viewerPosts.length;
  let stage: HotLinearStage = 'insufficient-data';
  let intercept: number = HOT_LINEAR_PRIOR.intercept;
  let weights = [...HOT_LINEAR_PRIOR.weights];
  let means = [...HOT_LINEAR_PRIOR.means];
  let stds = [...HOT_LINEAR_PRIOR.stds];

  if (
    engaged >= MIN_ENGAGED_FOR_PRIOR
    && selectedPos.length >= MIN_TRAIN_POSITIVES
    && selectedNeg.length >= MIN_TRAIN_NEGATIVES
  ) {
    const examples: LinearExample[] = [
      ...selectedPos.map(({ post, agg }) => ({
        features: buildExampleFeatures(post),
        isPositive: true,
        target: agg.target,
        sampleWeight: Math.min(5, agg.weight),
      })),
      ...selectedNeg.map(post => ({
        features: buildExampleFeatures(post),
        isPositive: false,
        target: 0,
        sampleWeight: 1,
      })),
    ];
    const fitted = fitNonNegativeBayesianRidge(examples, {
      lambda: input.lambda,
      priorWeights: HOT_LINEAR_PRIOR.weights,
    });
    if (fitted.weights.reduce((sum, w) => sum + w, 0) > 1e-4) {
      stage = 'personalized';
      intercept = fitted.intercept;
      weights = fitted.weights;
      means = fitted.means;
      stds = fitted.stds;
    } else {
      stage = 'prior';
    }
  } else if (engaged >= MIN_ENGAGED_FOR_PRIOR) {
    stage = 'prior';
  }

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    v: HOT_LINEAR_VERSION,
    viewer,
    stage,
    updatedAt: now,
    intercept: round3(intercept),
    weights: weights.map(round3),
    means: means.map(round3),
    stds: stds.map(s => round3(s > 1e-6 ? s : 1)),
    authors: topNObject(authorMap.entries(), v => v.w, MAX_STORED_AUTHORS, v => ({
      s: round3(v.s), l: round3(v.l), r: round3(v.r), w: round3(v.w), n: v.n,
    })),
    topics: topNObject(topicMap.entries(), v => v, MAX_STORED_TOPICS, round3),
    keywords: topNObject(kwMap.entries(), v => v, MAX_STORED_KEYWORDS, round3),
    coEngagers: topNObject(topCoEngagers.entries(), v => v, MAX_STORED_CO_ENGAGERS, round3),
    coAuthors: topNObject(topCoAuthors.entries(), v => v, MAX_STORED_CO_ENGAGER_AUTHORS, round3),
    stats: {
      engaged,
      authors: authorMap.size,
      topics: topicMap.size,
      keywords: kwMap.size,
      coEngagers: topCoEngagers.size,
      positives: selectedPos.length,
      negatives: selectedNeg.length,
      trainMs: Math.round((endedAt - startedAt) * 100) / 100,
    },
  };
}

// Reused scratch buffer so scoring 700+ posts allocates zero per-post arrays.
const scoreScratch = new Float64Array(HOT_LINEAR_FEATURE_COUNT);

/**
 * Score candidate posts against a populated linear model, returning non-negative
 * personalized lift values in (0, 1] relative to a zero-feature baseline post.
 */
export function scoreHotLinearPosts(
  model: HotLinearModelState,
  posts: readonly Post[],
  signals: readonly HotSignal[],
  follows: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!isHotLinearActive(model) || !posts.length) return out;
  const peerByPost = getPeerByPost(signals);
  const { weights, means, stds, intercept, authors, topics, keywords, coEngagers, coAuthors, viewer } = model;

  let baseline = intercept;
  for (let j = 0; j < HOT_LINEAR_FEATURE_COUNT; j++) {
    const std = stds[j] > 1e-6 ? stds[j] : 1;
    baseline -= weights[j] * (means[j] / std);
  }
  const denom = Math.max(0.25, 1 - baseline);

  for (let i = 0; i < posts.length; i++) {
    const post = posts[i];
    if (post.pubkey === viewer) continue;
    const aff = authors[post.pubkey];
    const engRate = aff ? aff.w / (aff.n + 4) : 0;
    const topicScore = topKMean(extractPostTopicsList(post), tag => topics[tag] ?? 0, 2);
    const kwScore = topKMean(extractHotKeywords(post), kw => keywords[kw] ?? 0, 3);

    let coPost = 0, followW = 0, socialW = 0;
    const peers = peerByPost.get(post.id);
    if (peers) {
      for (const [actor, w] of peers) {
        if (actor === viewer || actor === post.pubkey) continue;
        const sim = coEngagers[actor];
        if (sim) coPost += sim * w;
        if (follows.has(actor)) followW += w;
        socialW += w;
      }
    }
    const coAuthor = coAuthors[post.pubkey] ?? 0;

    scoreScratch[0] = aff ? Math.log1p(aff.s) : 0;
    scoreScratch[1] = aff ? Math.log1p(aff.l) : 0;
    scoreScratch[2] = aff ? Math.log1p(aff.r) : 0;
    scoreScratch[3] = engRate ? Math.log1p(engRate) : 0;
    scoreScratch[4] = topicScore ? Math.log1p(topicScore) : 0;
    scoreScratch[5] = kwScore ? Math.log1p(kwScore) : 0;
    scoreScratch[6] = coPost ? Math.log1p(coPost * 10) : 0;
    scoreScratch[7] = coAuthor ? Math.log1p(coAuthor * 5) : 0;
    scoreScratch[8] = followW ? Math.log1p(followW) : 0;
    scoreScratch[9] = socialW ? Math.log1p(socialW * 0.35) : 0;

    let raw = intercept;
    for (let j = 0; j < HOT_LINEAR_FEATURE_COUNT; j++) {
      const std = stds[j] > 1e-6 ? stds[j] : 1;
      raw += weights[j] * ((scoreScratch[j] - means[j]) / std);
    }
    const lift = clamp01((raw - baseline) / denom);
    if (lift > 0.005) out.set(post.id, lift);
  }
  return out;
}

/**
 * Score thread comments against a populated Hot linear model using author
 * affinities, co-engager author affinity, and co-engager/follow upvotes on
 * each comment (omitting thread-wide topic/keyword and raw socialBase to
 * avoid double-counting raw vote totals under Top sorting).
 */
export function scoreHotLinearComments(
  model: HotLinearModelState,
  comments: readonly Post[],
  likes: Readonly<Record<string, readonly string[]>>,
  follows: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (!isHotLinearActive(model) || !comments.length) return out;
  const { weights, means, stds, intercept, authors, coEngagers, coAuthors, viewer } = model;

  let baseline = intercept;
  for (let j = 0; j < HOT_LINEAR_FEATURE_COUNT; j++) {
    const std = stds[j] > 1e-6 ? stds[j] : 1;
    baseline -= weights[j] * (means[j] / std);
  }
  const denom = Math.max(0.25, 1 - baseline);

  for (let i = 0; i < comments.length; i++) {
    const comment = comments[i];
    const isSelf = comment.pubkey === viewer;
    const aff = isSelf ? undefined : authors[comment.pubkey];
    const coAuthor = isSelf ? 0 : (coAuthors[comment.pubkey] ?? 0);
    const voters = likes[comment.id];

    let coPost = 0;
    let followW = 0;
    if (voters && voters.length) {
      for (let v = 0; v < voters.length; v++) {
        const actor = voters[v];
        if (actor === viewer || actor === comment.pubkey) continue;
        const sim = coEngagers[actor];
        if (sim) coPost += sim;
        if (follows.has(actor)) followW += 1;
      }
    }
    if (!aff && coAuthor <= 0 && coPost <= 0 && followW <= 0) continue;

    const engRate = aff ? aff.w / (aff.n + 4) : 0;
    let positiveLift = 0;
    const add = (idx: number, val: number) => {
      if (val <= 0) return;
      const w = weights[idx];
      if (w <= 0) return;
      const std = stds[idx] > 1e-6 ? stds[idx] : 1;
      positiveLift += w * (val / std);
    };
    if (aff) {
      add(0, Math.log1p(aff.s));
      add(1, Math.log1p(aff.l));
      add(2, Math.log1p(aff.r));
      add(3, Math.log1p(engRate));
    }
    if (coPost > 0) add(6, Math.log1p(coPost * 10));
    if (coAuthor > 0) add(7, Math.log1p(coAuthor * 5));
    if (followW > 0) add(8, Math.log1p(followW));

    const lift = clamp01(positiveLift / denom);
    if (lift > 0.005) out.set(comment.id, lift);
  }
  return out;
}

/** O(1) incremental online update when the viewer likes, replies, tips, bookmarks, or reads a thread. */
export function applyLiveHotSignal(
  model: HotLinearModelState,
  signal: LocalPersonalSignal,
  change: 'added' | 'upgraded' = 'added',
  previousWeight = 0,
): HotLinearModelState {
  if (!signal.author || signal.author === model.viewer) return model;
  const fullWeight = signalWeight(signal.kind, signal.dwellMs);
  const deltaW = change === 'upgraded' ? Math.max(0, fullWeight - previousWeight) : fullWeight;
  if (deltaW <= 0) return model;

  const existing = model.authors[signal.author] ?? { s: 0, l: 0, r: 0, w: 0, n: 0 };
  const isStrong = signal.kind === 'zap' || signal.kind === 'reply' || signal.kind === 'save';
  const nextAuthor: AuthorAffinity = {
    s: round3(existing.s + (isStrong ? deltaW : 0)),
    l: round3(existing.l + (signal.kind === 'like' ? deltaW : 0)),
    r: round3(existing.r + (signal.kind === 'open' ? deltaW : 0)),
    w: round3(existing.w + deltaW),
    n: existing.n,
  };
  const nextAuthors = { ...model.authors, [signal.author]: nextAuthor };
  const nextTopics = { ...model.topics };
  const topicStep = Math.min(3, deltaW);
  for (const tag of signal.topics ?? []) {
    if (tag && tag !== 'general') nextTopics[tag] = round3((nextTopics[tag] ?? 0) + topicStep);
  }
  const nextKeywords = { ...model.keywords };
  const kwStep = Math.min(2.5, deltaW) * 0.7;
  for (const kw of signal.keywords ?? []) {
    if (kw) nextKeywords[kw] = round3((nextKeywords[kw] ?? 0) + kwStep);
  }

  const engaged = model.stats.engaged + (change === 'added' ? 1 : 0);
  const stage: HotLinearStage = model.stage === 'personalized'
    ? 'personalized'
    : engaged >= MIN_ENGAGED_FOR_PRIOR ? 'prior' : 'insufficient-data';

  return {
    ...model,
    stage,
    updatedAt: signal.at,
    authors: Object.keys(nextAuthors).length > MAX_STORED_AUTHORS
      ? topNObject(Object.entries(nextAuthors), v => v.w, MAX_STORED_AUTHORS, v => v)
      : nextAuthors,
    topics: Object.keys(nextTopics).length > MAX_STORED_TOPICS
      ? topNObject(Object.entries(nextTopics), v => v, MAX_STORED_TOPICS, v => v)
      : nextTopics,
    keywords: Object.keys(nextKeywords).length > MAX_STORED_KEYWORDS
      ? topNObject(Object.entries(nextKeywords), v => v, MAX_STORED_KEYWORDS, v => v)
      : nextKeywords,
    stats: {
      ...model.stats,
      engaged,
      authors: Math.min(MAX_STORED_AUTHORS, Object.keys(nextAuthors).length),
      topics: Math.min(MAX_STORED_TOPICS, Object.keys(nextTopics).length),
      keywords: Math.min(MAX_STORED_KEYWORDS, Object.keys(nextKeywords).length),
    },
  };
}

function finiteArray(value: unknown, len: number): value is number[] {
  return Array.isArray(value) && value.length === len && value.every(n => typeof n === 'number' && Number.isFinite(n));
}

export function sanitizeStoredHotLinearModel(raw: unknown): HotLinearModelState | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Partial<HotLinearModelState>;
  if (
    m.v !== HOT_LINEAR_VERSION
    || typeof m.viewer !== 'string' || !m.viewer
    || (m.stage !== 'insufficient-data' && m.stage !== 'prior' && m.stage !== 'personalized')
    || typeof m.updatedAt !== 'number' || !Number.isFinite(m.updatedAt)
    || typeof m.intercept !== 'number' || !Number.isFinite(m.intercept)
    || !finiteArray(m.weights, HOT_LINEAR_FEATURE_COUNT)
    || !finiteArray(m.means, HOT_LINEAR_FEATURE_COUNT)
    || !finiteArray(m.stds, HOT_LINEAR_FEATURE_COUNT)
    || !m.authors || typeof m.authors !== 'object'
    || !m.topics || typeof m.topics !== 'object'
    || !m.keywords || typeof m.keywords !== 'object'
    || !m.coEngagers || typeof m.coEngagers !== 'object'
    || !m.coAuthors || typeof m.coAuthors !== 'object'
    || !m.stats || typeof m.stats !== 'object'
  ) return null;

  const authors: Record<string, AuthorAffinity> = {};
  for (const [pk, entry] of Object.entries(m.authors)) {
    if (Object.keys(authors).length >= MAX_STORED_AUTHORS) break;
    if (!HEX_64_RE.test(pk) || !entry || typeof entry !== 'object') continue;
    const e = entry as Partial<AuthorAffinity>;
    if ([e.s, e.l, e.r, e.w, e.n].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      authors[pk] = { s: e.s!, l: e.l!, r: e.r!, w: e.w!, n: Math.trunc(e.n!) };
    }
  }
  const cleanNumMap = (obj: Record<string, unknown>, max: number, hexOnly = false) => {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (Object.keys(out).length >= max) break;
      if (hexOnly && !HEX_64_RE.test(k)) continue;
      if (!hexOnly && (!k || k.length > 48)) continue;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = v;
    }
    return out;
  };
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const st = m.stats as Partial<HotLinearStats>;
  return {
    v: HOT_LINEAR_VERSION,
    viewer: m.viewer,
    stage: m.stage,
    updatedAt: m.updatedAt,
    intercept: m.intercept,
    weights: [...m.weights],
    means: [...m.means],
    stds: m.stds.map(s => (s > 1e-6 ? s : 1)),
    authors,
    topics: cleanNumMap(m.topics as Record<string, unknown>, MAX_STORED_TOPICS),
    keywords: cleanNumMap(m.keywords as Record<string, unknown>, MAX_STORED_KEYWORDS),
    coEngagers: cleanNumMap(m.coEngagers as Record<string, unknown>, MAX_STORED_CO_ENGAGERS, true),
    coAuthors: cleanNumMap(m.coAuthors as Record<string, unknown>, MAX_STORED_CO_ENGAGER_AUTHORS, true),
    stats: {
      engaged: num(st.engaged), authors: num(st.authors), topics: num(st.topics),
      keywords: num(st.keywords), coEngagers: num(st.coEngagers),
      positives: num(st.positives), negatives: num(st.negatives), trainMs: num(st.trainMs),
    },
  };
}

// --- Lazy-loaded runtime persistence & state coordinator --------------------
// Kept inside this lazy chunk so cold guests without stored activity parse
// zero storage codec or regression code on startup.

export const HOT_LINEAR_STORAGE_KEY = 'nostreddit.hotLinear.v1';
const MAX_VIEWERS = 2;
const PERSIST_DELAY_MS = 2_000;
const RETRAIN_MIN_INTERVAL_MS = 30_000;

const KIND_TO_CODE: Record<PersonalSignalKind, number> = {
  open: 0, like: 1, save: 2, reply: 3, zap: 4,
};
const CODE_TO_KIND: readonly PersonalSignalKind[] = ['open', 'like', 'save', 'reply', 'zap'];
const KIND_PRIORITY: Record<PersonalSignalKind, number> = { open: 1, like: 2, save: 3, reply: 4, zap: 5 };

type StoredTuple = [string, string, number, number, number, string, string];
type StoredViewerBucket = { s: StoredTuple[]; m?: unknown };

export interface HotPersonalSummary {
  stage: HotLinearStage;
  engaged: number;
  authors: number;
  topics: number;
  trainMs: number;
  hasData: boolean;
}

export interface HotLinearRuntime {
  record(viewer: string, post: Post, kind: PersonalSignalKind, dwellMs?: number): boolean;
  sync(input: {
    viewer: string; posts: readonly Post[]; signals: readonly HotSignal[];
    follows: ReadonlySet<string>; force?: boolean; onUpdate: () => void;
  }): void;
  cancel(): void;
  score(viewer: string, posts: readonly Post[], signals: readonly HotSignal[], follows: ReadonlySet<string>): ReadonlyMap<string, number>;
  scoreComments(viewer: string, comments: readonly Post[], likes: Readonly<Record<string, readonly string[]>>, follows: ReadonlySet<string>): ReadonlyMap<string, number>;
  summary(viewer: string): HotPersonalSummary;
  reset(viewer: string): void;
  flush(): void;
}

const EMPTY_SCORES: ReadonlyMap<string, number> = new Map();

function encodeTuple(s: LocalPersonalSignal): StoredTuple {
  return [
    s.targetId, s.author, KIND_TO_CODE[s.kind], Math.floor(s.at),
    s.dwellMs ? Math.round(s.dwellMs / 1_000) : 0,
    (s.topics ?? []).slice(0, 4).join(','),
    (s.keywords ?? []).slice(0, 6).join(','),
  ];
}

function decodeTuple(raw: unknown): LocalPersonalSignal | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const [targetId, author, code, at, dwellSec = 0, topicCsv = '', kwCsv = ''] = raw;
  if (typeof targetId !== 'string' || !HEX_64_RE.test(targetId)) return null;
  if (typeof author !== 'string' || !HEX_64_RE.test(author)) return null;
  const kind = typeof code === 'number' ? CODE_TO_KIND[code] : undefined;
  if (!kind || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const dwellMs = typeof dwellSec === 'number' && dwellSec * 1_000 >= MIN_DWELL_MS
    ? Math.min(MAX_DWELL_MS, Math.round(dwellSec * 1_000))
    : undefined;
  const topics = typeof topicCsv === 'string' && topicCsv ? topicCsv.split(',').filter(Boolean).slice(0, 4) : undefined;
  const keywords = typeof kwCsv === 'string' && kwCsv ? kwCsv.split(',').filter(Boolean).slice(0, 6) : undefined;
  return {
    targetId, author, kind, at: Math.floor(at),
    ...(dwellMs ? { dwellMs } : {}),
    ...(topics ? { topics } : {}),
    ...(keywords ? { keywords } : {}),
  };
}

export function createHotLinearRuntime(): HotLinearRuntime {
  type Bucket = {
    signals: LocalPersonalSignal[];
    model: HotLinearModelState | null;
    lastTrainedAt: number;
    signalsSinceTrain: number;
    lastNetCount: number;
  };
  const buckets = new Map<string, Bucket>();
  let hydrated = false;
  let dirty = false;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let idleHandle: number | undefined;
  let idleFallback: ReturnType<typeof setTimeout> | undefined;
  let lastScore: {
    model: HotLinearModelState;
    posts: readonly Post[];
    signals: readonly HotSignal[];
    follows: ReadonlySet<string>;
    result: ReadonlyMap<string, number>;
  } | undefined;
  let lastCommentScore: {
    model: HotLinearModelState;
    comments: readonly Post[];
    likes: Readonly<Record<string, readonly string[]>>;
    follows: ReadonlySet<string>;
    result: ReadonlyMap<string, number>;
  } | undefined;

  function hydrate() {
    if (hydrated) return;
    hydrated = true;
    try {
      const raw = globalThis.localStorage?.getItem(HOT_LINEAR_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, StoredViewerBucket> | null;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [key, entry] of Object.entries(parsed).slice(-MAX_VIEWERS)) {
        if ((key !== 'guest' && !HEX_64_RE.test(key)) || !entry || typeof entry !== 'object') continue;
        const signals: LocalPersonalSignal[] = [];
        if (Array.isArray(entry.s)) {
          for (const item of entry.s.slice(0, MAX_LOCAL_SIGNALS)) {
            const decoded = decodeTuple(item);
            if (decoded && decoded.author !== key) signals.push(decoded);
          }
        }
        const model = entry.m ? sanitizeStoredHotLinearModel(entry.m) : null;
        buckets.set(key, {
          signals,
          model: model && model.viewer === key ? model : null,
          lastTrainedAt: model ? model.updatedAt * 1_000 : 0,
          signalsSinceTrain: 0,
          lastNetCount: 0,
        });
      }
    } catch { /* Ignore corrupt storage. */ }
  }

  function flush() {
    clearTimeout(persistTimer);
    persistTimer = undefined;
    if (!dirty) return;
    dirty = false;
    try {
      const entries = [...buckets.entries()]
        .filter(([, b]) => b.signals.length > 0 || b.model)
        .slice(-MAX_VIEWERS);
      if (!entries.length) {
        globalThis.localStorage?.removeItem(HOT_LINEAR_STORAGE_KEY);
        return;
      }
      const payload: Record<string, StoredViewerBucket> = {};
      for (const [key, b] of entries) {
        payload[key] = {
          s: b.signals.slice(0, MAX_LOCAL_SIGNALS).map(encodeTuple),
          ...(b.model ? { m: b.model } : {}),
        };
      }
      globalThis.localStorage?.setItem(HOT_LINEAR_STORAGE_KEY, JSON.stringify(payload));
    } catch { /* Storage unavailable; keep in-memory state. */ }
  }

  function schedulePersist() {
    dirty = true;
    if (persistTimer === undefined) persistTimer = setTimeout(flush, PERSIST_DELAY_MS);
  }

  function getBucket(viewer: string): Bucket {
    hydrate();
    let bucket = buckets.get(viewer);
    if (!bucket) {
      if (buckets.size >= MAX_VIEWERS) {
        const oldest = buckets.keys().next().value;
        if (oldest && oldest !== viewer) buckets.delete(oldest);
      }
      bucket = { signals: [], model: null, lastTrainedAt: 0, signalsSinceTrain: 0, lastNetCount: 0 };
      buckets.set(viewer, bucket);
    }
    return bucket;
  }

  function cancel() {
    if (idleHandle !== undefined && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleHandle);
      idleHandle = undefined;
    }
    if (idleFallback !== undefined) {
      clearTimeout(idleFallback);
      idleFallback = undefined;
    }
  }

  if (typeof window !== 'undefined') window.addEventListener('pagehide', flush);

  return {
    record(viewer, post, kind, dwellMs) {
      if (!HEX_64_RE.test(post.id) || !HEX_64_RE.test(post.pubkey) || post.pubkey === viewer) return false;
      const now = Math.floor(Date.now() / 1_000);
      const clampedDwell = kind === 'open' && dwellMs && Number.isFinite(dwellMs) && dwellMs >= MIN_DWELL_MS
        ? Math.min(MAX_DWELL_MS, Math.round(dwellMs)) : undefined;
      const bucket = getBucket(viewer);
      const topics = extractPostTopicsList(post);
      const keywords = extractHotKeywords(post);
      const idx = bucket.signals.findIndex(s => s.targetId === post.id);
      let change: 'added' | 'upgraded' = 'added';
      let prevWeight = 0;

      if (idx >= 0) {
        const prev = bucket.signals[idx];
        prevWeight = signalWeight(prev.kind, prev.dwellMs);
        const nextKind = KIND_PRIORITY[kind] > KIND_PRIORITY[prev.kind] ? kind : prev.kind;
        const nextDwell = clampedDwell && (!prev.dwellMs || clampedDwell > prev.dwellMs + 2_000)
          ? clampedDwell : prev.dwellMs;
        if (signalWeight(nextKind, nextDwell) <= prevWeight + 0.02) return false;
        change = 'upgraded';
        bucket.signals.splice(idx, 1);
        bucket.signals.unshift({
          targetId: post.id, author: post.pubkey, kind: nextKind, at: now,
          ...(nextDwell ? { dwellMs: nextDwell } : {}),
          topics: topics.length ? topics : prev.topics,
          keywords: keywords.length ? keywords : prev.keywords,
        });
      } else {
        bucket.signals.unshift({
          targetId: post.id, author: post.pubkey, kind, at: now,
          ...(clampedDwell ? { dwellMs: clampedDwell } : {}),
          ...(topics.length ? { topics } : {}),
          ...(keywords.length ? { keywords } : {}),
        });
        if (bucket.signals.length > MAX_LOCAL_SIGNALS) bucket.signals.length = MAX_LOCAL_SIGNALS;
      }

      const base = bucket.model ?? createEmptyHotLinearModel(viewer, now);
      bucket.model = applyLiveHotSignal(base, bucket.signals[0], change, prevWeight);
      bucket.signalsSinceTrain++;
      lastScore = undefined;
      lastCommentScore = undefined;
      schedulePersist();
      return true;
    },

    sync({ viewer, posts, signals, follows, force, onUpdate }) {
      hydrate();
      const bucket = buckets.get(viewer);
      let netCount = 0;
      if (viewer !== 'guest') {
        for (let i = 0; i < signals.length; i++) if (signals[i].actor === viewer) netCount++;
      }
      const localCount = bucket?.signals.length ?? 0;
      if (localCount === 0 && netCount === 0 && !bucket?.model) return;
      const nowMs = Date.now();
      const stale = nowMs - (bucket?.lastTrainedAt ?? 0) >= RETRAIN_MIN_INTERVAL_MS;
      const enoughNew = (bucket?.signalsSinceTrain ?? 0) >= 3;
      const newNet = netCount > (bucket?.lastNetCount ?? 0);
      const canUpgrade = bucket?.model?.stage !== 'personalized'
        && posts.length >= 22 && (localCount + netCount >= MIN_TRAIN_POSITIVES);
      if (!force && bucket?.model && !(stale && (enoughNew || newNet || canUpgrade))) return;

      cancel();
      const run = () => {
        idleHandle = undefined;
        idleFallback = undefined;
        if (typeof document !== 'undefined' && document.hidden) return;
        const b = getBucket(viewer);
        let curNet = 0;
        if (viewer !== 'guest') {
          for (let i = 0; i < signals.length; i++) if (signals[i].actor === viewer) curNet++;
        }
        if (!b.signals.length && curNet === 0) return;
        b.model = trainHotLinearModel({ viewer, follows, localSignals: b.signals, posts, signals });
        b.lastTrainedAt = Date.now();
        b.signalsSinceTrain = 0;
        b.lastNetCount = curNet;
        lastScore = undefined;
        lastCommentScore = undefined;
        schedulePersist();
        onUpdate();
      };
      if (typeof requestIdleCallback === 'function') idleHandle = requestIdleCallback(run, { timeout: 600 });
      else idleFallback = setTimeout(run, 120);
    },

    cancel,

    score(viewer, posts, signals, follows) {
      hydrate();
      const model = buckets.get(viewer)?.model;
      if (!model || !isHotLinearActive(model) || !posts.length) return EMPTY_SCORES;
      if (lastScore && lastScore.model === model && lastScore.posts === posts
          && lastScore.signals === signals && lastScore.follows === follows) {
        return lastScore.result;
      }
      const result = scoreHotLinearPosts(model, posts, signals, follows);
      lastScore = { model, posts, signals, follows, result };
      return result;
    },

    scoreComments(viewer, comments, likes, follows) {
      hydrate();
      const model = buckets.get(viewer)?.model;
      if (!model || !isHotLinearActive(model) || !comments.length) return EMPTY_SCORES;
      if (lastCommentScore && lastCommentScore.model === model && lastCommentScore.comments === comments
          && lastCommentScore.likes === likes && lastCommentScore.follows === follows) {
        return lastCommentScore.result;
      }
      const result = scoreHotLinearComments(model, comments, likes, follows);
      lastCommentScore = { model, comments, likes, follows, result };
      return result;
    },

    summary(viewer) {
      hydrate();
      const bucket = buckets.get(viewer);
      if (!bucket) return { stage: 'insufficient-data', engaged: 0, authors: 0, topics: 0, trainMs: 0, hasData: false };
      const m = bucket.model;
      return {
        stage: m?.stage ?? 'insufficient-data',
        engaged: Math.max(m?.stats.engaged ?? 0, bucket.signals.length),
        authors: m?.stats.authors ?? 0,
        topics: m?.stats.topics ?? 0,
        trainMs: m?.stats.trainMs ?? 0,
        hasData: bucket.signals.length > 0 || Boolean(m && m.stats.engaged > 0),
      };
    },

    reset(viewer) {
      hydrate();
      buckets.delete(viewer);
      lastScore = undefined;
      lastCommentScore = undefined;
      dirty = true;
      flush();
    },

    flush,
  };
}
