import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPollResponseEventDraft,
  parsePollEvent,
  POLL_KIND,
  POLL_RESPONSE_KIND,
  tallyPollResponses,
} from '@iris/nostr-content/polls';
import { asPost, commentDraft, discussionKinds, pollDraft } from '../src/lib/posts';
import { authorPolicy } from '../src/lib/visibility';
import type { NostrEvent } from 'nostr-pubsub';

const VIEWER = '1'.repeat(64);
const FOLLOWED = '2'.repeat(64);
const IN_GRAPH = '3'.repeat(64);
const OVERMUTED = '4'.repeat(64);
const MUTED = '5'.repeat(64);
const OUTSIDER = '6'.repeat(64);
const POLL_ID = 'a'.repeat(64);

function voteEvent(idChar: string, pubkey: string, optionId: string, createdAt = 1_700_000_200): NostrEvent {
  return {
    id: idChar.repeat(64),
    pubkey,
    created_at: createdAt,
    kind: POLL_RESPONSE_KIND,
    content: '',
    tags: [['e', POLL_ID], ['response', optionId]],
    sig: 'f'.repeat(128),
  };
}

test('nostreddit parses NIP-88 polls as posts, creates NIP-22 replies, and rejects malformed polls', () => {
  assert.ok(discussionKinds.includes(POLL_KIND));

  const draft = pollDraft({
    topic: 'nostr',
    question: 'Favorite client?',
    options: ['Iris', 'Nostreddit'],
    pollType: 'singlechoice',
    durationSeconds: 86_400,
    relays: ['wss://relay.damus.io'],
    createdAt: 1_700_000_000,
  });
  assert.equal(draft.kind, POLL_KIND);
  assert.ok(draft.tags.some((t) => t[0] === 't' && t[1] === 'nostr'));
  assert.ok(draft.tags.some((t) => t[0] === 'relay' && t[1] === 'wss://relay.damus.io'));

  const pollEvent: NostrEvent = {
    ...draft,
    id: POLL_ID,
    pubkey: FOLLOWED,
    sig: 'e'.repeat(128),
  };
  const post = asPost(pollEvent);
  assert.ok(post);
  assert.equal(post.topic, 'nostr');
  assert.equal(post.title, 'Favorite client?');

  const reply = commentDraft(post, 'Both!');
  assert.equal(reply.kind, 1111);
  assert.ok(reply.tags.some((t) => t[0] === 'E' && t[1] === POLL_ID));
  assert.ok(reply.tags.some((t) => t[0] === 'K' && t[1] === '1068'));

  // Malformed kind 1068 with fewer than 2 options is ignored
  const badPoll: NostrEvent = {
    id: 'b'.repeat(64),
    pubkey: FOLLOWED,
    created_at: 1_700_000_000,
    kind: POLL_KIND,
    content: 'Not enough options',
    tags: [['option', 'only1', 'Only one']],
    sig: 'e'.repeat(128),
  };
  assert.equal(asPost(badPoll), undefined);
});

test('nostreddit poll tally enforces social-graph and non-overmuted authorPolicy', () => {
  const draft = pollDraft({
    question: 'Dark or light theme?',
    options: ['Dark', 'Light'],
    createdAt: 1_700_000_000,
  });
  const poll = parsePollEvent({ ...draft, id: POLL_ID, pubkey: FOLLOWED });
  assert.ok(poll);
  const darkId = poll.options[0].id;
  const lightId = poll.options[1].id;

  const allowed = authorPolicy(
    { viewer: VIEWER, follows: new Set([FOLLOWED]), mutes: new Set([MUTED]) },
    { maxDistance: 5, hideOvermuted: true },
    {
      [IN_GRAPH]: { distance: 2, muted: false, overmuted: false },
      [OVERMUTED]: { distance: 2, muted: false, overmuted: true },
      [MUTED]: { distance: 1, muted: true, overmuted: false },
      [OUTSIDER]: { distance: null, muted: false, overmuted: false },
    },
    true,
  );

  const voteDraft = buildPollResponseEventDraft(poll, [darkId], { createdAt: 1_700_000_100 });
  const viewerVote: NostrEvent = { ...voteDraft, id: '1'.repeat(64), pubkey: VIEWER, sig: 'f'.repeat(128) };

  const tally = tallyPollResponses(
    poll,
    [
      viewerVote,
      voteEvent('2', FOLLOWED, darkId),
      voteEvent('3', IN_GRAPH, lightId),
      voteEvent('4', OVERMUTED, lightId),
      voteEvent('5', MUTED, lightId),
      voteEvent('6', OUTSIDER, lightId),
    ],
    {
      nowSec: 1_700_000_500,
      viewerPubkey: VIEWER,
      allowViewerVote: true,
      isAllowedVoter: allowed,
    },
  );

  assert.equal(tally.totalVoters, 3);
  assert.equal(tally.filteredOutCount, 3);
  assert.equal(tally.options[0].count, 2);
  assert.equal(tally.options[1].count, 1);
  assert.deepEqual(tally.viewerOptionIds, [darkId]);
});
