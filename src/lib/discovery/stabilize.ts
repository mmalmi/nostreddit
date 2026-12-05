/**
 * Anti-flicker ordering helpers for live-streaming search results.
 * Keep already-shown results pinned in place while additional relays or the
 * local semantic model deliver matches, appending new hits cleanly below.
 */
export function stabilizeSearchOrder<T>(
  ranked: readonly T[],
  pinnedKeys: readonly string[],
  getKey: (item: T) => string,
): T[] {
  if (pinnedKeys.length === 0 || ranked.length <= 1) return [...ranked];
  const byKey = new Map(ranked.map((item) => [getKey(item), item]));
  const placed = new Set<string>();
  const pinned: T[] = [];
  for (const key of pinnedKeys) {
    const item = byKey.get(key);
    if (item && !placed.has(key)) {
      placed.add(key);
      pinned.push(item);
    }
  }
  return [...pinned, ...ranked.filter((item) => !placed.has(getKey(item)))];
}

/** True when the newly ranked top results differ from the currently pinned prefix. */
export function hasBetterTopResults<T>(
  ranked: readonly T[],
  pinned: readonly T[],
  getKey: (item: T) => string,
  topCount = 5,
): boolean {
  const checkCount = Math.min(topCount, Math.max(ranked.length, pinned.length));
  for (let index = 0; index < checkCount; index += 1) {
    if (!ranked[index] || !pinned[index] || getKey(ranked[index]) !== getKey(pinned[index])) {
      return true;
    }
  }
  return false;
}
