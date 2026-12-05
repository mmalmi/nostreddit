import { decode } from 'nostr-tools/nip19';

export const stopWords = new Set(
  "a about an and are as at be by can could describing did discussions do does find for from had has have how i in into is it looking me my of on or post posts search show someone that the their there this to was what where which who with would".split(
    " "
  )
)

// Fold Latin combining diacritics (Zoë <-> Zoe, café <-> cafe) without
// altering non-Latin scripts such as Japanese dakuten.
export function foldSearchText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]+/gu, "")
    .normalize("NFKC")
    .toLowerCase()
}

export const words = (s: string): string[] =>
  foldSearchText(s).match(/[\p{L}\p{M}\p{N}_]+/gu) || []

// Light, deterministic English inflection stemmer for higher keyword recall.
export function stemWord(word: string): string {
  const w = foldSearchText(word)
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return w
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`
  if (w.endsWith("ing") && w.length > 5) {
    const base = w.slice(0, -3)
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1)
    }
    return base
  }
  if (w.endsWith("ed") && w.length > 4) {
    const base = w.slice(0, -2)
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      return base.slice(0, -1)
    }
    return base
  }
  if (w.endsWith("es") && w.length > 4 && /(?:sh|ch|x|z|s|o)es$/.test(w)) {
    return w.slice(0, -2)
  }
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is") && w.length > 3) {
    return w.slice(0, -1)
  }
  return w
}

export type SearchHasFilter = "media" | "image" | "video" | "link"
export type SearchSortOrder = "Best match" | "New" | "Top" | "Hot"

const RELATIVE_TIME_RE = /^(\d+)([hdwmy])$/i
const ISO_DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/
const HEX_64_RE = /^[0-9a-f]{64}$/i
const TOKEN_RE = /(-?"[^"]*"|\S+)/g

export function parseTimeBound(value: string, nowSec: number, endOfRange = false): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d{9,11}$/.test(trimmed)) {
    const num = Number(trimmed)
    return Number.isFinite(num) && num > 0 ? num : undefined
  }
  const rel = RELATIVE_TIME_RE.exec(trimmed)
  if (rel) {
    const count = Number(rel[1])
    const unit = rel[2].toLowerCase()
    const mult = unit === "h" ? 3600
      : unit === "d" ? 86400
      : unit === "w" ? 7 * 86400
      : unit === "m" ? 30 * 86400
      : 365 * 86400
    return Math.max(0, Math.floor(nowSec - count * mult))
  }
  const iso = ISO_DATE_RE.exec(trimmed)
  if (iso) {
    const year = Number(iso[1])
    const month = iso[2] ? Number(iso[2]) - 1 : endOfRange ? 11 : 0
    if (month < 0 || month > 11) return undefined
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    const day = iso[3] ? Number(iso[3]) : endOfRange ? maxDay : 1
    if (day < 1 || day > maxDay) return undefined
    const ms = endOfRange
      ? Date.UTC(year, month, day, 23, 59, 59)
      : Date.UTC(year, month, day, 0, 0, 0)
    return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : undefined
  }
  return undefined
}

function normalizeAuthorOperator(raw: string): string {
  const stripped = raw.trim().replace(/^@/, "").replace(/^(?:web\+)?nostr:/i, "")
  if (!stripped) return ""
  if (HEX_64_RE.test(stripped)) return stripped.toLowerCase()
  if (/^(?:npub|nprofile)1/i.test(stripped)) {
    try {
      const pointer = decode(stripped)
      if (pointer.type === "npub" && HEX_64_RE.test(pointer.data)) return pointer.data.toLowerCase()
      if (pointer.type === "nprofile" && HEX_64_RE.test(pointer.data.pubkey)) return pointer.data.pubkey.toLowerCase()
    } catch { /* Treat an incomplete identifier as an author name filter. */ }
  }
  return foldSearchText(stripped)
}

const unique = <T>(values: T[]) => [...new Set(values)]

export function planPostSearch(query: string, nowSec = Math.floor(Date.now() / 1000)) {
  const text = query.trim().slice(0, 500)
  const hashtags: string[] = []
  const phrases: string[] = []
  const excludedTerms: string[] = []
  const excludedPhrases: string[] = []
  const fromAuthors: string[] = []
  const hasFilters: SearchHasFilter[] = []
  const plainParts: string[] = []
  let since: number | undefined
  let until: number | undefined
  let sort: SearchSortOrder | undefined

  for (const match of text.matchAll(TOKEN_RE)) {
    const token = match[1]
    if (!token) continue

    // Excluded quoted phrase: -"exact phrase"
    if (token.startsWith('-"') && token.endsWith('"') && token.length > 3) {
      const inner = foldSearchText(token.slice(2, -1)).replace(/\s+/g, " ").trim()
      if (inner) excludedPhrases.push(inner)
      continue
    }

    // Exact quoted phrase: "exact phrase"
    if (token.startsWith('"') && token.endsWith('"') && token.length > 2) {
      const inner = token.slice(1, -1).trim()
      const folded = foldSearchText(inner).replace(/\s+/g, " ").trim()
      if (folded) {
        phrases.push(folded)
        plainParts.push(inner)
      }
      continue
    }

    // Explicit hashtag: #film-lab
    const tagMatch = /^#([\p{L}\p{M}\p{N}_-]+)[.,!?;:]*$/u.exec(token)
    if (tagMatch) {
      hashtags.push(tagMatch[1])
      continue
    }

    // Excluded single term: -spam (only standalone leading dash, preserving hyphenated words)
    if (token.startsWith("-") && token.length >= 2 && !token.includes(":")) {
      const excluded = words(token.slice(1))
      if (excluded.length) {
        excludedTerms.push(...excluded)
        continue
      }
    }

    // Structured operator: key:value
    const colon = token.indexOf(":")
    if (colon > 0 && colon < token.length - 1 && !token.startsWith("-")) {
      const key = token.slice(0, colon).toLowerCase()
      const value = token.slice(colon + 1).trim()
      const lowerVal = value.toLowerCase()
      if (key === "from" || key === "author" || key === "by") {
        const cleaned = normalizeAuthorOperator(value)
        if (cleaned) {
          fromAuthors.push(cleaned)
          continue
        }
      } else if (key === "since" || key === "after") {
        const ts = parseTimeBound(value, nowSec, false)
        if (ts !== undefined) {
          since = since === undefined ? ts : Math.max(since, ts)
          continue
        }
      } else if (key === "until" || key === "before") {
        const ts = parseTimeBound(value, nowSec, true)
        if (ts !== undefined) {
          until = until === undefined ? ts : Math.min(until, ts)
          continue
        }
      } else if (key === "has") {
        if (lowerVal === "media" || lowerVal === "image" || lowerVal === "video" || lowerVal === "link") {
          hasFilters.push(lowerVal)
          continue
        }
        if (lowerVal === "photo" || lowerVal === "photos" || lowerVal === "picture" || lowerVal === "pic") {
          hasFilters.push("image")
          continue
        }
        if (lowerVal === "url" || lowerVal === "links") {
          hasFilters.push("link")
          continue
        }
      } else if (key === "sort" || key === "order") {
        if (lowerVal === "new" || lowerVal === "latest" || lowerVal === "newest" || lowerVal === "recent") {
          sort = "New"
          continue
        }
        if (lowerVal === "top") {
          sort = "Top"
          continue
        }
        if (lowerVal === "hot" || lowerVal === "trending") {
          sort = "Hot"
          continue
        }
        if (lowerVal === "best" || lowerVal === "relevance") {
          sort = "Best match"
          continue
        }
      }
    }

    plainParts.push(token)
  }

  const uniqueHashtags = unique(hashtags)
  const uniquePhrases = unique(phrases)
  const uniqueExcludedTerms = unique(excludedTerms)
  const uniqueExcludedPhrases = unique(excludedPhrases)
  const uniqueFromAuthors = unique(fromAuthors)
  const uniqueHas = unique(hasFilters)
  const plain = plainParts.join(" ").trim()
  const request = plain.replace(
    /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:(?:show|find|give|recommend)\s+(?:me|us)|i(?:'m| am) looking for|what are people saying about)\s+(?:some\s+)?/i,
    ""
  )
  const about = request.replace(
    /^(?:(?:please\s+)?(?:find|show|recommend)\s+)?(?:(?:a|an|some|any|best|top|cool|great|good|interesting)\s+)*(?:posts?|notes?|threads?|discussions?)\s+(?:about|on|related to)\s+/i,
    ""
  )
  let subject = about.replace(/[-\s]+related\s+(?:posts?|notes?|threads?|discussions?)[.!?]*$/i, "")
  if (request !== plain)
    subject = subject.replace(/\s+(?:posts|notes|threads|discussions)[.!?]*$/i, "")
  const browse = !!subject && (subject !== plain || request !== plain)
  subject = subject || plain
  // Keep ambiguous modifiers in the phrase ("cool jazz"), but don't spend a
  // relay subscription on a request for "cool" when there is a specific subject.
  const focus =
    browse && about === request
      ? subject.replace(/^(?:(?:best|top|cool|interesting|great|good|awesome)\s+)+/i, "")
      : subject
  const tokens = unique(words(focus))
  const important = tokens.filter((t) => !stopWords.has(t))
  const terms = important.length ? important : tokens
  const anchors = [...terms].sort((a, b) => b.length - a.length).slice(0, 4)
  const hasOperators = uniquePhrases.length > 0
    || uniqueExcludedTerms.length > 0
    || uniqueExcludedPhrases.length > 0
    || uniqueFromAuthors.length > 0
    || uniqueHas.length > 0
    || since !== undefined
    || until !== undefined
    || sort !== undefined
  return {
    text,
    terms,
    anchors,
    hashtags: uniqueHashtags,
    phrases: uniquePhrases,
    excludedTerms: uniqueExcludedTerms,
    excludedPhrases: uniqueExcludedPhrases,
    fromAuthors: uniqueFromAuthors,
    has: uniqueHas,
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(sort !== undefined ? { sort } : {}),
    hasOperators,
    browse,
    phrase: words(focus).join(" "),
    relayQuery: browse ? focus : subject,
    modelQuery: focus,
  }
}

export type SearchPlan = ReturnType<typeof planPostSearch>

export type FilterHints = {tags: string[]; observed: string[][]}

export function collectFilterHints(
  events: {content: string; tags: string[][]}[],
  known: string[]
): FilterHints {
  const tags = new Set<string>()
  const observed: string[][] = []
  for (const event of events.slice(0, 48)) {
    for (const [name, value] of event.tags.slice(0, 32))
      if (name === "t" && value) tags.add(value)
    const tokens = unique(
      words(event.content.slice(0, 480).replace(/https?:\/\/[^\s)]+/gi, " "))
    ).filter((t) => t.length >= 3 && t.length <= 40 && !stopWords.has(t))
    observed.push(tokens.slice(0, 32))
  }
  return {
    tags: [...new Set([...tags, ...known])]
      .filter((t) => /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_ -]{1,38}$/u.test(t))
      .slice(0, 128),
    observed,
  }
}
