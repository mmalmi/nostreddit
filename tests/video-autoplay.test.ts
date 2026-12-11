import assert from 'node:assert/strict';
import test from 'node:test';
import { get } from 'svelte/store';
import {
  acquireVideoOverlayPause,
  autoplayVideos,
  isIntersectionEntryVisible,
  setAutoplayVideos,
  videoAutoplay,
  videoOverlayOpen,
  type IntersectionLikeEntry,
} from '../src/lib/videoAutoplay';

type MockObserverInstance = {
  callback: IntersectionObserverCallback;
  targets: Set<Element>;
  disconnected: boolean;
};

function withMockDom(fn: (env: {
  observers: MockObserverInstance[];
  emit: (target: Element, init: { isIntersecting: boolean; intersectionRatio: number }) => void;
  setVisibility: (state: DocumentVisibilityState) => void;
}) => void | Promise<void>) {
  const observers: MockObserverInstance[] = [];
  let visibilityState: DocumentVisibilityState = 'visible';
  const listeners = new Set<EventListener>();

  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = '0px';
    readonly thresholds: readonly number[];
    private readonly record: MockObserverInstance;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      const raw = options?.threshold ?? 0;
      this.thresholds = Array.isArray(raw) ? raw : [raw];
      this.record = { callback, targets: new Set(), disconnected: false };
      observers.push(this.record);
    }
    observe(target: Element) { this.record.targets.add(target); }
    unobserve(target: Element) { this.record.targets.delete(target); }
    disconnect() { this.record.targets.clear(); this.record.disconnected = true; }
    takeRecords() { return []; }
  }

  const origIO = globalThis.IntersectionObserver;
  const origDoc = globalThis.document;
  globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get visibilityState() { return visibilityState; },
      addEventListener(type: string, cb: EventListener) { if (type === 'visibilitychange') listeners.add(cb); },
      removeEventListener(type: string, cb: EventListener) { if (type === 'visibilitychange') listeners.delete(cb); },
    },
  });

  const emit = (target: Element, { isIntersecting, intersectionRatio }: { isIntersecting: boolean; intersectionRatio: number }) => {
    const entry = {
      target,
      isIntersecting,
      intersectionRatio,
      boundingClientRect: { height: 240, width: 426 } as DOMRectReadOnly,
      intersectionRect: { height: Math.round(240 * intersectionRatio), width: 426 } as DOMRectReadOnly,
      rootBounds: { height: 800, width: 1280 } as DOMRectReadOnly,
      time: 0,
    } as IntersectionObserverEntry;
    for (const obs of observers) {
      if (obs.targets.has(target)) obs.callback([entry], {} as IntersectionObserver);
    }
  };
  const setVisibility = (next: DocumentVisibilityState) => {
    visibilityState = next;
    for (const cb of listeners) cb({ type: 'visibilitychange' } as Event);
  };

  return Promise.resolve(fn({ observers, emit, setVisibility })).finally(() => {
    globalThis.IntersectionObserver = origIO;
    Object.defineProperty(globalThis, 'document', { configurable: true, value: origDoc });
  });
}

function fakeVideo(playImpl?: () => Promise<void>) {
  const stats = { plays: 0, pauses: 0 };
  const el = {
    preload: 'none',
    muted: false,
    paused: true,
    play() {
      stats.plays++;
      el.paused = false;
      return playImpl ? playImpl() : Promise.resolve();
    },
    pause() {
      stats.pauses++;
      el.paused = true;
    },
  };
  return { el: el as unknown as HTMLVideoElement, stats };
}

test('starts muted at >=50% viewport visibility, pauses on scroll-out, route deactivation, and tab hide', async () => {
  await withMockDom(({ observers, emit, setVisibility }) => {
    const { el, stats } = fakeVideo();
    const action = videoAutoplay(el, { enabled: true, active: true, muted: true });

    assert.equal(el.preload, 'none');
    assert.equal(stats.plays, 0);

    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 0.3 });
    assert.equal(stats.plays, 0);
    assert.equal(el.preload, 'none');

    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 0.7 });
    assert.equal(stats.plays, 1);
    assert.equal(el.muted, true);
    assert.equal(el.preload, 'metadata');

    // Equivalent update must not re-mute or restart a user-paused video
    el.muted = false;
    el.pause();
    action.update({ enabled: true, active: true, muted: true });
    assert.equal(stats.plays, 1);
    assert.equal(el.muted, false);

    // Leaving viewport pauses and drops preload to none
    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 0.2 });
    assert.equal(el.preload, 'none');
    assert.equal(stats.pauses, 2);

    // Re-entering starts again
    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 0.8 });
    assert.equal(stats.plays, 2);

    // Inactive route pauses; reactivating resumes
    action.update({ enabled: true, active: false, muted: true });
    assert.equal(stats.pauses, 3);
    action.update({ enabled: true, active: true, muted: true });
    assert.equal(stats.plays, 3);

    // Hidden tab pauses; returning resumes
    setVisibility('hidden');
    assert.equal(stats.pauses, 4);
    setVisibility('visible');
    assert.equal(stats.plays, 4);

    action.destroy();
    assert.equal(stats.pauses, 5);
    assert.equal(observers[0]?.disconnected, true);
  });
});

test('keeps video idle when autoplay is disabled while still pausing manually started video when off-screen', async () => {
  await withMockDom(({ emit }) => {
    const { el, stats } = fakeVideo();
    const action = videoAutoplay(el, { enabled: false, active: true, muted: true });

    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 1 });
    assert.equal(stats.plays, 0);
    assert.equal(el.preload, 'none');
    assert.equal(el.muted, false);

    // Simulate manual playback, then scrolling completely off-screen
    emit(el as unknown as Element, { isIntersecting: false, intersectionRatio: 0 });
    assert.equal(stats.pauses, 1);

    action.destroy();
  });
});

test('cancels pending play() resolution if video left viewport before resolving', async () => {
  await withMockDom(async ({ emit }) => {
    let finishPlay!: () => void;
    const { el, stats } = fakeVideo(() => new Promise<void>(resolve => { finishPlay = resolve; }));
    const action = videoAutoplay(el, { enabled: true, active: true, muted: true });

    emit(el as unknown as Element, { isIntersecting: true, intersectionRatio: 1 });
    assert.equal(stats.plays, 1);

    emit(el as unknown as Element, { isIntersecting: false, intersectionRatio: 0 });
    assert.equal(stats.pauses, 1);

    finishPlay();
    await Promise.resolve();
    assert.equal(stats.pauses, 2);

    action.destroy();
  });
});

test('handles tall videos, overlay pause counting, and autoplay preference store', () => {
  const tallEntry: IntersectionLikeEntry = {
    isIntersecting: true,
    intersectionRatio: 0.4,
    boundingClientRect: { height: 1000, width: 320 } as DOMRectReadOnly,
    intersectionRect: { height: 350, width: 320 } as DOMRectReadOnly,
    rootBounds: { height: 500, width: 390 } as DOMRectReadOnly,
  };
  assert.equal(isIntersectionEntryVisible(tallEntry, 0.5), true);

  assert.equal(get(videoOverlayOpen), false);
  const r1 = acquireVideoOverlayPause();
  const r2 = acquireVideoOverlayPause();
  assert.equal(get(videoOverlayOpen), true);
  r1();
  assert.equal(get(videoOverlayOpen), true);
  r2();
  assert.equal(get(videoOverlayOpen), false);

  assert.equal(get(autoplayVideos), true);
  setAutoplayVideos(false);
  assert.equal(get(autoplayVideos), false);
  setAutoplayVideos(true);
  assert.equal(get(autoplayVideos), true);
});
