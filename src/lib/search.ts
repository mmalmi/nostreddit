import { isEventId, postIdFromPath, postUrl } from './post-url';
import { profileUrl } from './profile-url';
import { decode } from 'nostr-tools/nip19';
import { topicSlug, topicPath } from './hashtags';
import type { SearchPlan } from './discovery/query';

export function searchTopics(plan: SearchPlan, known: string[]) {
  // Topics need no creation step: offer the literal topic even before seeing a post.
  const exact = [topicSlug(plan.relayQuery), ...plan.hashtags.map(topicSlug)].filter(Boolean);
  const related = known.filter(slug => plan.terms.some(term =>
    slug === term || (term.length >= 3 && slug.startsWith(term))));
  return [...new Set([...exact, ...related])].slice(0, 5);
}

export const containsSearchSecret = (value: string) => /nsec1[0-9a-z]+/i.test(value);
export const secretSearchMessage = 'Use secret keys only in the sign-in dialog.';

export function singleHashtag(input: string): string {
  return input.trimStart().startsWith('#') ? topicSlug(input) : '';
}

export function searchTarget(input: string, {knownProfiles, topic}: {
  knownProfiles?: Readonly<Record<string, unknown>>;
  topic?: string;
} = {}): string {
  const value = input.trim();
  if (value.startsWith('#')) {
    const slug = singleHashtag(value);
    return slug && !topic ? topicPath(slug) : '';
  }
  const shortcut = value.match(/^[tr]\/([^\s#]+)$/i);
  if (shortcut) {
    const slug = topicSlug(shortcut[1]);
    return slug ? topicPath(slug) : '';
  }
  const identifier = value.replace(/^(?:web\+)?nostr:/i, '');
  // Bare hex can also name a profile. Use known metadata without delaying navigation for a relay lookup.
  if (isEventId(identifier)) {
    const hex = identifier.toLowerCase();
    return knownProfiles?.[hex] ? profileUrl(hex) : postUrl(hex);
  }
  if (/^(?:note|nevent)1/i.test(identifier)) {
    const id = postIdFromPath(identifier);
    return id ? postUrl(id) : '';
  }
  if (!/^(?:npub|nprofile)1/i.test(identifier)) return '';
  try {
    const pointer = decode(identifier);
    if (pointer.type === 'npub' && isEventId(pointer.data)) return profileUrl(pointer.data);
    if (pointer.type === 'nprofile') return profileUrl(pointer.data.pubkey);
  } catch { /* Treat an incomplete identifier as a local text search. */ }
  return '';
}
export function checkSearch(input: string) {
  const value = input.trim();
  if (containsSearchSecret(value)) throw new Error(secretSearchMessage);
  if (value.length < 2 || value.length > 128) throw new Error('Search for 2–128 characters.');
  return value;
}

export interface ProfileSearchAddress {
  name: string;
  domain: string;
  label: string;
}

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const ADDRESS_PATTERN = new RegExp(`^([a-z0-9_.-]{1,64})@((?:${DNS_LABEL}\\.)+${DNS_LABEL})$`);
const IRIS_LINK_PATTERN = /^(?:https:\/\/)?iris\.to\/([a-z0-9_.]{1,15})\/?$/;
const ADDRESS_TIMEOUT_MS = 5000;
const ADDRESS_CACHE_TTL_MS = 10 * 60 * 1000;
const ADDRESS_CACHE_MAX = 64;
const addressCache = new Map<string, { pubkey: string | null; at: number }>();

export function parseProfileAddress(input: string): ProfileSearchAddress | null {
  const normalized = input.trim().toLowerCase();
  const irisLink = IRIS_LINK_PATTERN.exec(normalized);
  if (irisLink) {
    return { name: irisLink[1], domain: 'iris.to', label: `${irisLink[1]}@iris.to` };
  }
  const address = ADDRESS_PATTERN.exec(normalized);
  if (!address || address[2].length > 253 || /^\d+(?:\.\d+)+$/.test(address[2])) {
    return null;
  }
  return { name: address[1], domain: address[2], label: `${address[1]}@${address[2]}` };
}

export function clearProfileAddressCache() {
  addressCache.clear();
}

export async function resolveProfileAddress(
  address: ProfileSearchAddress,
  signal?: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<string | null> {
  const key = `${address.name}@${address.domain}`;
  const cached = addressCache.get(key);
  if (cached && Date.now() - cached.at < ADDRESS_CACHE_TTL_MS) {
    return cached.pubkey;
  }
  const url = new URL('/.well-known/nostr.json', `https://${address.domain}`);
  url.searchParams.set('name', address.name);
  const timeoutSignal = AbortSignal.timeout(ADDRESS_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetchFn(url, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: combinedSignal,
  });
  let pubkey: string | null = null;
  if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
    pubkey = null;
  } else if (!response.ok) {
    throw new Error(`NIP-05 lookup failed with ${response.status}`);
  } else {
    const json = await response.json() as { names?: Record<string, unknown> } | null;
    const value = json?.names && Object.hasOwn(json.names, address.name) ? json.names[address.name] : null;
    pubkey = typeof value === 'string' && isEventId(value) ? value.toLowerCase() : null;
  }
  if (addressCache.size >= ADDRESS_CACHE_MAX) {
    addressCache.delete(addressCache.keys().next().value!);
  }
  addressCache.set(key, { pubkey, at: Date.now() });
  return pubkey;
}
