/**
 * Ultra-thin lazy coordinator for the local Bayesian Ridge Hot model.
 * Keeps cold-startup JS overhead minimal by loading `./hot-linear` only when
 * stored activity exists or the reader engages with a discussion.
 */
import { writable } from 'svelte/store';
import type { Post } from './posts';
import type { HotSignal } from './hot';
import type { HotLinearRuntime, HotPersonalSummary, PersonalSignalKind } from './hot-linear';

const STORAGE_KEY = 'nostreddit.hotLinear.v1';
const HEX_64_RE = /^[0-9a-f]{64}$/;
const MIN_DWELL_MS = 4_000;
const MAX_DWELL_MS = 45_000;
const EMPTY_SCORES: ReadonlyMap<string, number> = new Map();
const emptySummary: HotPersonalSummary = {
  stage: 'insufficient-data', engaged: 0, authors: 0, topics: 0, trainMs: 0, hasData: false,
};

export const hotLinearVersion = writable(0);
export const hotLinearReset = writable(0);
export const hotLinearSummary = writable<HotPersonalSummary>(emptySummary);

let runtime: HotLinearRuntime | undefined;
let loading: Promise<HotLinearRuntime> | undefined;
let activeViewer = 'guest';

function viewerKey(pubkey: string | null | undefined): string {
  return pubkey && HEX_64_RE.test(pubkey) ? pubkey : 'guest';
}

function hasStoredData(): boolean {
  try { return Boolean(globalThis.localStorage?.getItem(STORAGE_KEY)); }
  catch { return false; }
}

function publish(viewer: string) {
  if (viewer === activeViewer) hotLinearSummary.set(runtime ? runtime.summary(viewer) : emptySummary);
}

function bump(viewer: string) {
  publish(viewer);
  hotLinearVersion.update(v => v + 1);
}

function ensureRuntime(): Promise<HotLinearRuntime> {
  if (runtime) return Promise.resolve(runtime);
  loading ??= import('./hot-linear').then(m => {
    runtime = m.createHotLinearRuntime();
    bump(activeViewer);
    return runtime;
  });
  return loading;
}

/** Record an explicit or implicit engagement for the active viewer (strictly local). */
export function recordHotEngagement(
  viewerPubkey: string | null | undefined,
  post: Post,
  kind: PersonalSignalKind,
  dwellMs?: number,
) {
  const viewer = viewerKey(viewerPubkey);
  if (!post || post.pubkey === viewer) return;
  const apply = (rt: HotLinearRuntime) => {
    if (rt.record(viewer, post, kind, dwellMs)) bump(viewer);
  };
  if (runtime) apply(runtime);
  else void ensureRuntime().then(apply).catch(() => {});
}

/**
 * Track active thread reading duration with zero timers and zero observers.
 * Pauses while hidden or blurred, and upgrades dwell duration on leave if >= 4s.
 */
export function startThreadRead(viewerPubkey: string | null | undefined, post: Post): () => void {
  const viewer = viewerKey(viewerPubkey);
  if (!post || post.pubkey === viewer) return () => {};
  recordHotEngagement(viewerPubkey, post, 'open');

  let activeMs = 0;
  let resumedAt = typeof document !== 'undefined' && !document.hidden && document.hasFocus?.() !== false
    ? performance.now() : 0;
  let stopped = false;

  const pause = () => {
    if (resumedAt > 0) {
      activeMs = Math.min(MAX_DWELL_MS, activeMs + Math.max(0, performance.now() - resumedAt));
      resumedAt = 0;
    }
  };
  const resume = () => {
    if (!stopped && resumedAt === 0 && !document.hidden) resumedAt = performance.now();
  };
  const onVisibility = () => { if (document.hidden) pause(); else resume(); };

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', pause);
    window.addEventListener('focus', resume);
    window.addEventListener('pagehide', pause);
  }

  return () => {
    if (stopped) return;
    stopped = true;
    pause();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', pause);
    }
    if (activeMs >= MIN_DWELL_MS) recordHotEngagement(viewerPubkey, post, 'open', activeMs);
  };
}

/** Sync active viewer and defer model fitting to idle time; zero work on cold guests. */
export function syncHotLinear(input: {
  viewerPubkey: string | null | undefined;
  enabled: boolean;
  visible: boolean;
  posts: readonly Post[];
  signals: readonly HotSignal[];
  follows: ReadonlySet<string>;
  force?: boolean;
}) {
  const viewer = viewerKey(input.viewerPubkey);
  if (viewer !== activeViewer) {
    activeViewer = viewer;
    publish(viewer);
  }
  if (!input.enabled || !input.visible) {
    runtime?.cancel();
    return;
  }
  if (!runtime) {
    const hasNet = viewer !== 'guest' && input.signals.some(s => s.actor === viewer);
    if (!hasStoredData() && !hasNet) return;
    void ensureRuntime().then(rt => {
      if (typeof document !== 'undefined' && document.hidden) return;
      rt.sync({
        viewer, posts: input.posts, signals: input.signals, follows: input.follows,
        force: input.force, onUpdate: () => bump(viewer),
      });
    }).catch(() => {});
    return;
  }
  runtime.sync({
    viewer, posts: input.posts, signals: input.signals, follows: input.follows,
    force: input.force, onUpdate: () => bump(viewer),
  });
}

/** Synchronous, memoized personal lift map for `rankHot` (zero work when inactive). */
export function getHotPersonalScores(
  viewerPubkey: string | null | undefined,
  enabled: boolean,
  posts: readonly Post[],
  signals: readonly HotSignal[],
  follows: ReadonlySet<string>,
  _version: number,
): ReadonlyMap<string, number> {
  if (!enabled || !runtime || !posts.length) return EMPTY_SCORES;
  return runtime.score(viewerKey(viewerPubkey), posts, signals, follows);
}

/** Lazily warm the linear runtime on thread views only when stored local activity already exists. */
export function warmHotLinearIfStored(
  viewerPubkey: string | null | undefined,
  enabled: boolean,
) {
  const viewer = viewerKey(viewerPubkey);
  if (viewer !== activeViewer) {
    activeViewer = viewer;
    publish(viewer);
  }
  if (!enabled || runtime || !hasStoredData()) return;
  void ensureRuntime().catch(() => {});
}

/** Synchronous, memoized personal lift map for Top comment ordering (zero work when inactive). */
export function getCommentPersonalScores(
  viewerPubkey: string | null | undefined,
  enabled: boolean,
  comments: readonly Post[],
  likes: Readonly<Record<string, readonly string[]>>,
  follows: ReadonlySet<string>,
  _version: number,
): ReadonlyMap<string, number> {
  if (!enabled || !runtime || !comments.length) return EMPTY_SCORES;
  return runtime.scoreComments(viewerKey(viewerPubkey), comments, likes, follows);
}

/** Clear all learned personalization data for the given viewer. */
export function resetHotLinear(viewerPubkey: string | null | undefined) {
  const viewer = viewerKey(viewerPubkey);
  if (runtime) {
    runtime.reset(viewer);
  } else {
    try { globalThis.localStorage?.removeItem(STORAGE_KEY); } catch { /* ignore */ }
  }
  hotLinearReset.update(v => v + 1);
  bump(viewer);
}

/** Refresh summary for Settings without loading the chunk if no activity is stored. */
export function refreshHotLinearSummary(viewerPubkey: string | null | undefined) {
  const viewer = viewerKey(viewerPubkey);
  activeViewer = viewer;
  if (runtime) {
    hotLinearSummary.set(runtime.summary(viewer));
  } else if (hasStoredData()) {
    void ensureRuntime().catch(() => {});
  } else {
    hotLinearSummary.set(emptySummary);
  }
}
