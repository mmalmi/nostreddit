import type { NostrEvent, RuntimeEventHeader } from 'nostr-pubsub';

export const MAX_EVENT_CONTENT_LENGTH = 64_000;
export const MAX_LIST_EVENT_TAGS = 20_000;
export const MAX_EVENT_TAGS = 5_000;
export const MAX_FUTURE_DRIFT_SECONDS = 600;
// Conservative pre-JSON.parse raw frame caps so multi-megabyte spam bombs skip JSON.parse
// while legitimate large follow/mute lists (up to 20k tags) still parse for exact bounds checks.
export const MAX_LIST_FRAME_CHARS = 4_000_000;
export const MAX_EVENT_FRAME_CHARS = 1_000_000;

export function isListEventKind(kind: number): boolean {
  return kind === 3 || kind === 10_000;
}

/** Pre-JSON.parse relay frame guard: rejects future-dated and multi-MB spam frames before parsing. */
export function acceptRelayEventHeader(
  header: RuntimeEventHeader,
  rawJson?: string,
  nowMs = Date.now(),
): boolean {
  if (!Number.isSafeInteger(header.created_at) || header.created_at < 0 || header.created_at > nowMs / 1000 + MAX_FUTURE_DRIFT_SECONDS) {
    return false;
  }
  if (rawJson !== undefined) {
    const maxChars = isListEventKind(header.kind) ? MAX_LIST_FRAME_CHARS : MAX_EVENT_FRAME_CHARS;
    if (rawJson.length > maxChars) return false;
  }
  return true;
}

/** Pre-verification event guard: rejects oversized content/tags and invalid timestamps before crypto & store admission. */
export function acceptRelayEvent(event: NostrEvent, nowMs = Date.now()): boolean {
  const maxTags = isListEventKind(event.kind) ? MAX_LIST_EVENT_TAGS : MAX_EVENT_TAGS;
  return (
    event.content.length <= MAX_EVENT_CONTENT_LENGTH &&
    event.tags.length <= maxTags &&
    Number.isSafeInteger(event.created_at) &&
    event.created_at >= 0 &&
    event.created_at <= nowMs / 1000 + MAX_FUTURE_DRIFT_SECONDS
  );
}
