import { decodeNip19Public } from '@iris/nostr-content/bech32';
import { stripNostrReferencePrefix } from '@iris/nostr-content/references';
import { hashtagParts, type TagPart } from './hashtags';
import { displayName, safeURL } from './ui';
import { trimNoteUrl } from './media';
import { hasTreeCapability, parseTreeAttachment } from './tree-embeds';
import type { Profile } from './network';

export type NotePart = TagPart & {url?:string; person?:string; event?:string};
const keyPattern = /^[0-9a-f]{64}$/i;
// Consume the whole identifier before decoding so a valid prefix of a corrupt
// reference never becomes a link. Web URLs take precedence over their contents.
const tokens = /(https?:\/\/[^\s<>]+|(?<![\p{L}\p{N}_/:])nostr:@?(?:npub|nprofile|note|nevent)1[a-z0-9]+(?![\p{L}\p{N}_/])|(?<![\p{L}\p{N}._+\-/:])@(?:npub|nprofile|note|nevent)1[a-z0-9]+(?![\p{L}\p{N}_/])|(?<![\p{L}\p{N}_/:@])(?:npub|nprofile|note|nevent)1[a-z0-9]+(?![\p{L}\p{N}_/])|\b[0-9a-f]{64}\b)/giu;

export function noteParts(text: string, tags: readonly string[][]): NotePart[] {
  if (!text) return [];
  const named = /[0-9a-f]{64}/i.test(text)
    ? new Set(tags.filter(tag => tag[0] === 'p' && keyPattern.test(tag[1])).map(tag => tag[1]))
    : undefined;
  return text.split(tokens).filter(Boolean).flatMap<NotePart>(value => {
    if (/^https?:\/\//i.test(value)) {
      const token = trimNoteUrl(value);
      if (!token) return {text:value};
      const capability = hasTreeCapability(token);
      const tree = capability && parseTreeAttachment(token);
      const link = tree ? {text:tree.name, url:tree.viewerUrl} : {text:token, url:capability ? undefined : safeURL(token)};
      return token.length === value.length ? link : [link, {text:value.slice(token.length)}];
    }
    if (named?.has(value)) return {text:value,person:value};
    if (/^(?:nostr:@?|@)?(?:npub|nprofile|note|nevent)1[a-z0-9]+$/i.test(value)) {
      const pointer = decodeNip19Public(stripNostrReferencePrefix(value));
      if (pointer?.type === 'npub' || pointer?.type === 'nprofile') {
        return {text:value, person:pointer.pubkey};
      }
      if (pointer?.type === 'note' || pointer?.type === 'nevent') {
        return {text:value, event:pointer.id};
      }
    }
    return hashtagParts(value);
  });
}
export function partText(part: NotePart, profiles: Record<string,Profile>, notes?:ReadonlyMap<string,{pubkey:string}>): string {
  if (part.person) return '@'+displayName(part.person,profiles[part.person]);
  if (part.event) {
    const post = notes?.get(part.event);
    return post ? '[note by '+displayName(post.pubkey,profiles[post.pubkey])+']' : '[note]';
  }
  return part.text;
}
