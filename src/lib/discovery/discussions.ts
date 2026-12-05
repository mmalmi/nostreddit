import type { NostrEvent, NostrFilter } from 'nostr-pubsub';
import { discussionKinds, postTopics, topicSlug, type Post } from '../posts';
import { parseProfileAddress } from '../search';
import { searchPostText } from './ranking';
import { foldSearchText, stemWord, words, type SearchPlan } from './query';

export interface Expansion { terms: string[]; tags: string[] }
export const noExpansion: Expansion = {terms: [], tags: []};

const NOSTR_MENTION_RE = /nostr:(?:npub1|nprofile1)[a-z0-9]{20,}/gi;
const REFERENCES_RE = /(?:nostr:)?(?:npub|nprofile|note|nevent|naddr)1[a-z0-9]+|#\[\d+\]/gi;
const LINKS_RE = /https?:\/\/[^\s)>"']+/gi;
const IMAGE_URL_RE = /https?:\/\/[^\s)>"']+\.(?:jpe?g|png|webp|gif|avif|heic)(?:[?#][^\s)>"']*)?/i;
const VIDEO_URL_RE = /https?:\/\/[^\s)>"']+\.(?:mp4|m4v|mov|webm|m3u8)(?:[?#][^\s)>"']*)?/i;
const INLINE_HASHTAG_RE = /(?:^|\s)#([\p{L}\p{M}\p{N}_-]+)/gu;
const HEX_64_RE = /^[0-9a-f]{64}$/;

function hasMediaDescription(event: Pick<NostrEvent, 'tags'>): boolean {
  return event.tags.slice(0, 64).some(([name, ...values]) =>
    ((name === 'alt' || name === 'title') && Boolean(values[0]?.trim()))
    || (name === 'imeta' && values.some(v => v.startsWith('alt ') && v.slice(4).trim().length > 0)),
  );
}

function assessPostQuality(post: Post, titleWords: readonly string[]) {
  let quality = 1;
  const rawTitle = post.title.trim();
  const titleMentions = rawTitle.match(NOSTR_MENTION_RE);
  if (titleMentions && titleMentions.length >= 2) quality = Math.min(quality, 0.25);
  else if (titleMentions && titleMentions.length === 1 && rawTitle.replace(NOSTR_MENTION_RE, '').trim().length < 6) {
    quality = Math.min(quality, 0.35);
  }
  if (titleWords.length >= 4) {
    const counts = new Map<string, number>();
    let maxRepeat = 0;
    for (const word of titleWords) {
      const next = (counts.get(word) ?? 0) + 1;
      counts.set(word, next);
      if (next > maxRepeat) maxRepeat = next;
    }
    if (counts.size / titleWords.length <= 0.55 || maxRepeat >= 3) {
      quality = Math.min(quality, 0.4);
    }
  }
  const combinedRaw = [post.title, post.body].filter(Boolean).join(' ').slice(0, 4000);
  const stripped = combinedRaw.replace(REFERENCES_RE, ' ').replace(LINKS_RE, ' ');
  const inlineTags = Array.from(stripped.matchAll(INLINE_HASHTAG_RE), m => foldSearchText(m[1]));
  let repeatedHashtagSpam = false;
  if (inlineTags.length >= 3) {
    const counts = new Map<string, number>();
    for (const tag of inlineTags) {
      const next = (counts.get(tag) ?? 0) + 1;
      if (next >= 3) { repeatedHashtagSpam = true; break; }
      counts.set(tag, next);
    }
  }
  if (repeatedHashtagSpam) quality = Math.min(quality, 0.25);
  const proseTokens = words(stripped.replace(INLINE_HASHTAG_RE, ' '));
  const isHashtagOnly = proseTokens.length === 0
    && !hasMediaDescription(post.event)
    && (inlineTags.length > 0 || post.event.tags.some(t => t[0] === 't'));
  if (isHashtagOnly) quality = Math.min(quality, 0.25);

  const nonNumeric = words(stripped).filter(w => !/^\d+$/.test(w));
  if (nonNumeric.length >= 4) {
    const counts = new Map<string, number>();
    let maxCount = 0;
    for (const token of nonNumeric) {
      const next = (counts.get(token) ?? 0) + 1;
      counts.set(token, next);
      if (next > maxCount) maxCount = next;
    }
    if (maxCount >= 3 && maxCount / nonNumeric.length >= 0.45) {
      quality = Math.min(quality, 0.35);
    }
  }
  return { quality, isHashtagOnly, repeatedHashtagSpam };
}

const documents = new WeakMap<Post, ReturnType<typeof describe>>();
function describe(post: Post) {
  const text = searchPostText(post.event);
  const title = post.title.slice(0, 300);
  const subject = post.event.tags.find(t => t[0] === 'subject')?.[1]?.trim().slice(0, 300);
  const meaning = subject && !text.startsWith(subject) ? subject + '. ' + text : text;
  const tags = [...postTopics(post)].map(tag => foldSearchText(tag));
  const tagSet = new Set(tags);
  const tagWords = tags.flatMap(tag => words(tag));
  const tagStemSet = new Set(tagWords.map(stemWord));
  const titleWords = words(title);
  const titleWordSet = new Set(titleWords);
  const titleStemSet = new Set(titleWords.map(stemWord));
  const proseText = [
    title.replace(INLINE_HASHTAG_RE, ' '),
    post.body.replace(INLINE_HASHTAG_RE, ' '),
    text.replace(INLINE_HASHTAG_RE, ' '),
    post.url,
  ].join(' ');
  const proseWords = words(proseText);
  const proseWordSet = new Set(proseWords);
  const proseStemSet = new Set(proseWords.map(stemWord));
  const allWords = words([title, post.body, text, post.topic, post.url, ...tags].join(' '));
  const allWordSet = new Set(allWords);
  const combinedFold = foldSearchText([title, post.body, text, ...tags].join(' ')).replace(/\s+/g, ' ').trim();
  const hasImage = post.event.kind === 20
    || IMAGE_URL_RE.test(post.event.content)
    || post.event.tags.some(([k, ...rest]) => k === 'imeta' && rest.some(v => v.includes('image/')));
  const hasVideo = post.event.kind === 21 || post.event.kind === 22
    || VIDEO_URL_RE.test(post.event.content)
    || post.event.tags.some(([k, ...rest]) => k === 'imeta' && rest.some(v => v.includes('video/')));
  const hasLink = Boolean(post.url) || LINKS_RE.test(post.event.content);
  LINKS_RE.lastIndex = 0;
  const { quality, isHashtagOnly, repeatedHashtagSpam } = assessPostQuality(post, titleWords);
  return {
    title: titleWords.join(' '),
    titleWordSet,
    titleStemSet,
    tags: tagSet,
    tagStemSet,
    proseWordSet,
    proseStemSet,
    words: allWordSet,
    combinedWords: allWords.join(' '),
    combinedFold,
    text: meaning.slice(0, 1800),
    hasImage,
    hasVideo,
    hasLink,
    quality,
    isHashtagOnly,
    repeatedHashtagSpam,
  };
}
export function discussionDocument(post: Post) {
  let value = documents.get(post);
  if (!value) { value = describe(post); documents.set(post, value); }
  return value;
}

export function postSearchQuality(post: Post): number {
  return discussionDocument(post).quality;
}

// A hard constraint (tag, exclusion, phrase, author, media, or time bound)
// also applies to model-only results. Whole words and stems keep searches such
// as "art" from matching "party". Title phrases lead the list.
export function keywordScore(
  plan: SearchPlan,
  post: Post,
  author: string,
  authorMeta?: { name?: string; nip05?: string },
) {
  const doc = discussionDocument(post);
  if (!plan.hashtags.every(tag => doc.tags.has(foldSearchText(tag)))) return -1;
  if (plan.since !== undefined && post.created_at < plan.since) return -1;
  if (plan.until !== undefined && post.created_at > plan.until) return -1;

  const authorText = [author, authorMeta?.name, authorMeta?.nip05].filter(Boolean).join(' ');
  const authorFold = foldSearchText(authorText).replace(/\s+/g, ' ').trim();
  const authorWords = words(authorText);
  const authorWordSet = new Set(authorWords);

  if (plan.fromAuthors.length) {
    const matchedAuthor = plan.fromAuthors.some(wanted =>
      wanted === post.pubkey
      || (authorFold && authorFold.includes(wanted))
      || authorWords.some(word => word.startsWith(wanted)),
    );
    if (!matchedAuthor) return -1;
  }

  for (const req of plan.has) {
    if (req === 'image' && !doc.hasImage) return -1;
    if (req === 'video' && !doc.hasVideo) return -1;
    if (req === 'media' && !doc.hasImage && !doc.hasVideo) return -1;
    if (req === 'link' && !doc.hasLink) return -1;
  }

  const paddedWords = ' ' + doc.combinedWords + ' ';
  for (const excludedPhrase of plan.excludedPhrases) {
    const phraseTokens = words(excludedPhrase).join(' ');
    if ((phraseTokens && paddedWords.includes(' ' + phraseTokens + ' ')) || doc.combinedFold.includes(excludedPhrase)) {
      return -1;
    }
  }
  for (const excludedTerm of plan.excludedTerms) {
    if (doc.words.has(excludedTerm) || doc.tags.has(excludedTerm)) return -1;
  }

  let titlePhraseHit = false;
  for (const phrase of plan.phrases) {
    const phraseTokens = words(phrase).join(' ');
    const matched = phraseTokens
      ? paddedWords.includes(' ' + phraseTokens + ' ') || (authorFold && (' ' + authorWords.join(' ') + ' ').includes(' ' + phraseTokens + ' '))
      : doc.combinedFold.includes(phrase);
    if (!matched) return -1;
    if (phraseTokens && (' ' + doc.title + ' ').includes(' ' + phraseTokens + ' ')) titlePhraseHit = true;
  }

  if (!plan.hashtags.length && (doc.isHashtagOnly || doc.repeatedHashtagSpam)) return -1;

  if (!plan.terms.length) {
    if (plan.hashtags.length || plan.phrases.length || plan.fromAuthors.length || plan.has.length
        || plan.since !== undefined || plan.until !== undefined) {
      return titlePhraseHit ? 1.25 : 1;
    }
    return plan.text && doc.text.includes(plan.text) ? 1 : -1;
  }

  const authorStemSet = new Set(authorWords.map(stemWord));
  let weightSum = 0;
  let matched = 0;
  for (const word of plan.terms) {
    if (doc.proseWordSet.has(word) || authorWordSet.has(word)) {
      matched++;
      weightSum += 1;
      continue;
    }
    const stem = stemWord(word);
    if (stem.length >= 3 && (doc.proseStemSet.has(stem) || authorStemSet.has(stem))) {
      matched++;
      weightSum += 0.92;
      continue;
    }
    if (doc.tags.has(word) || (stem.length >= 3 && doc.tagStemSet.has(stem))) {
      matched++;
      weightSum += 0.9;
    }
  }
  if (!matched) return 0;
  const coverage = matched / plan.terms.length;
  if (coverage < 1) {
    const anchored = plan.terms.filter(word => {
      const stem = stemWord(word);
      return doc.tags.has(word) || doc.titleWordSet.has(word) || (stem.length >= 3 && doc.titleStemSet.has(stem));
    }).length;
    return matched >= 2 && coverage >= 0.6 && anchored >= 2 ? 0.75 : coverage * 0.56;
  }
  const phrase = (' ' + doc.title + ' ').includes(' ' + plan.phrase + ' ');
  if (doc.title === plan.phrase) return 1.4;
  if (phrase || titlePhraseHit) return 1.25;
  const avgWeight = weightSum / plan.terms.length;
  if (avgWeight < 1) return avgWeight + (doc.tags.has(plan.phrase) ? 0.05 : 0);
  return 1 + (doc.tags.has(plan.phrase) ? 0.1 : 0);
}

export function relevance(lexical: number, semantic: number | undefined, minimum = 0.62) {
  if (lexical < 0) return 0;
  if (lexical >= 0.88) return lexical + 0.12 * (semantic ?? 0);
  if (semantic === undefined) return 0;
  // Two distinct title/tag hits can establish a topic even in a long technical post.
  if (lexical === 0.75) return 0.5 + 0.35 * semantic;
  if (semantic < (lexical ? Math.max(0.46, minimum) : minimum)) return 0;
  return 0.91 * semantic + 0.09 * lexical;
}

export interface SearchRankOptions {
  now?: number;
  follows?: ReadonlySet<string>;
  distance?: (pubkey: string) => number | null | undefined;
  knownBy?: (pubkey: string) => number;
}

/**
 * Author trust signal in 0..1 for search ranking.
 * Direct follows lead; hop-2 smoothly scales by how many direct follows vouch
 * for the author so widely followed hop-2 voices beat single-follow noise.
 */
export function searchAuthorTrust(pubkey: string, options: SearchRankOptions = {}): number {
  const steps = options.distance?.(pubkey);
  const known = Math.max(0, options.knownBy?.(pubkey) ?? 0);
  if (options.follows?.has(pubkey) || steps === 1) {
    return 0.85 + 0.15 * Math.min(1, Math.log2(1 + known) / 5);
  }
  if (steps === 2) {
    return 0.30 + 0.45 * Math.min(1, Math.log2(1 + known) / 5);
  }
  if (steps === 3) return 0.15;
  return 0;
}

/**
 * Rank matching search results by relevance, anti-spam substance quality,
 * Web-of-Trust author proximity, gentle recency, and author diversity so one
 * prolific author cannot crowd out the top of the list.
 */
export function rankSearchResults(
  posts: readonly Post[],
  scores: ReadonlyMap<string, number>,
  options: SearchRankOptions = {},
): Post[] {
  if (posts.length <= 1) return [...posts];
  const now = options.now ?? Date.now() / 1000;
  const trustCache = new Map<string, number>();
  const trustOf = (pubkey: string) => {
    let value = trustCache.get(pubkey);
    if (value === undefined) {
      value = searchAuthorTrust(pubkey, options);
      trustCache.set(pubkey, value);
    }
    return value;
  };
  const rows = posts.map(post => {
    const base = scores.get(post.id) ?? 0;
    const quality = postSearchQuality(post);
    const trust = trustOf(post.pubkey);
    const ageDays = Math.max(0, (now - post.created_at) / 86400);
    const freshness = 1 + 0.08 / (1 + ageDays / 30);
    return { post, score: base * quality * (1 + 0.35 * trust) * freshness };
  }).sort((a, b) => b.score - a.score || b.post.created_at - a.post.created_at || a.post.id.localeCompare(b.post.id));

  // Spread repeat posts from the same author down the top frontier while
  // keeping single-author lists in their exact score/recency order.
  const limit = Math.min(120, rows.length);
  const used = new Uint8Array(rows.length);
  const authors = new Map<string, number>();
  const output: Post[] = [];
  while (output.length < limit) {
    let best = -1, bestScore = -Infinity;
    for (let i = 0; i < rows.length; i++) {
      if (used[i]) continue;
      const row = rows[i];
      const value = row.score * Math.pow(0.75, Math.min(4, authors.get(row.post.pubkey) || 0));
      if (value > bestScore) { bestScore = value; best = i; }
    }
    used[best] = 1;
    const { post } = rows[best];
    output.push(post);
    authors.set(post.pubkey, (authors.get(post.pubkey) || 0) + 1);
  }
  for (let i = 0; i < rows.length; i++) if (!used[i]) output.push(rows[i].post);
  return output;
}

export function semanticFloor(plan: SearchPlan | undefined, scores: ReadonlyMap<string, number>) {
  if (!plan || plan.terms.length < 2) return 0.62;
  // A clear best paraphrase can stand on weaker evidence. For a crowded
  // neighborhood, keep a higher bar so the result list stays on topic.
  const best = Math.max(0, ...scores.values());
  return Math.max(0.34, Math.min(0.70, best - 0.12));
}

export function allowModel(plan: SearchPlan) {
  return plan.terms.some(term => term.length >= 2 && /\p{L}/u.test(term)) &&
    !parseProfileAddress(plan.text) &&
    !/^(?:(?:nostr:)?(?:npub|nprofile|nevent|note|naddr)1|(?:[a-f\d]{32,})$|https?:\/\/)/i.test(plan.text);
}

export function relayFilters(plan: SearchPlan, expansion: Expansion, scope?: string, extraSince?: number): NostrFilter[] {
  const since = plan.since !== undefined && extraSince !== undefined
    ? Math.max(plan.since, extraSince) : plan.since ?? extraSince;
  const hexAuthors = plan.fromAuthors.filter(value => HEX_64_RE.test(value)).slice(0, 16);
  const base: NostrFilter = {
    kinds: discussionKinds,
    limit: 40,
    ...(since !== undefined ? { since } : {}),
    ...(plan.until !== undefined ? { until: plan.until } : {}),
    ...(hexAuthors.length ? { authors: hexAuthors } : {}),
  };
  const safe = (value: string) => value.length >= 2 && value.length <= 128 && !/nsec1/i.test(value);
  const queries = [...new Set([plan.relayQuery, ...plan.anchors.slice(0, 2), ...expansion.terms.slice(0, 2)])]
    .filter(safe);
  if (scope) {
    const slug = topicSlug(scope);
    if (!slug || /nsec1/i.test(slug)) return [];
    const tagged = {...base, '#t': [slug]};
    // Tag-only history serves relays without full-text search. Written hashtags
    // need their own search because those notes may omit the indexed tag.
    return [...queries.map(search => ({...tagged, search})), tagged, {...base, search:'#'+slug}];
  }
  const filters: NostrFilter[] = queries.map(search => ({...base, search}));
  const explicitTags = plan.hashtags.slice(0, 4);
  // A discussion can contain every hashtag in its text without any indexed t tags.
  // One text lookup is enough. keywordScore checks all the requested tags locally.
  if (!plan.terms.length && explicitTags.length && safe('#' + explicitTags[0])) {
    filters.push({...base, search:'#' + explicitTags[0]});
  }
  const topic = /^[\p{L}\p{M}\p{N}_-]+$/u.test(plan.relayQuery) ? [plan.relayQuery.toLowerCase()] : [];
  const tags = [...new Set([...explicitTags, ...explicitTags.map(topicSlug), ...topic, ...expansion.tags.slice(0, 3)])]
    .filter(tag => tag && safe('#' + tag));
  if (tags.length) filters.push({...base, '#t': tags});
  if (!filters.length && hexAuthors.length) {
    filters.push(base);
  }
  if (!filters.length && plan.has.some(req => req === 'image' || req === 'video' || req === 'media')) {
    const kinds = plan.has.includes('image') && !plan.has.includes('video') ? [20]
      : plan.has.includes('video') && !plan.has.includes('image') ? [21, 22] : [20, 21, 22];
    filters.push({...base, kinds});
  }
  return filters;
}

// NIP-50 is optional. Relays that ignore search can return a whole timeline.
export function matchesRetrieval(event: NostrEvent, filters: NostrFilter[]) {
  const tags = event.tags.filter(t => t[0] === 't').map(t => t[1]);
  const text = foldSearchText([event.content, searchPostText(event), ...event.tags.filter(t => ['t','subject','title'].includes(t[0])).map(t => t[1])].join(' '));
  return filters.some(filter => {
    const scoped = Boolean(filter.search || filter['#t'] || filter.authors?.length
      || (filter.kinds?.length && filter.kinds.every(k => [20, 21, 22].includes(k))));
    if (!scoped) return false;
    if (filter.since !== undefined && event.created_at < filter.since) return false;
    if (filter.until !== undefined && event.created_at > filter.until) return false;
    if (filter.authors?.length && !filter.authors.includes(event.pubkey)) return false;
    if (filter.kinds?.length && !filter.kinds.includes(event.kind)) return false;
    if (filter.search && !text.includes(foldSearchText(filter.search))) return false;
    if (filter['#t'] && !filter['#t'].some(tag => tags.includes(tag))) return false;
    return true;
  });
}
