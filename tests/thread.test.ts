import test from 'node:test';
import assert from 'node:assert/strict';
import { type Post } from '../src/lib/posts';
import { commentRows, discussionPosts, visibleCommentRows } from '../src/lib/thread';

function reply(id: string, parent: string, time = 1, root = 'root'): Post {
  return {id, parent, root, created_at:time} as Post;
}

test('siblings sort within each branch, independent of the order in which relays supply replies', () => {
  const posts = [reply('third','first',5), reply('second','root',4), reply('first','root',3), reply('leaf','third',6)];
  const rows = commentRows('root', discussionPosts('root',posts), 'old', {});
  assert.deepEqual(rows.map(r=>[r.post.id,r.depth,r.descendants]), [
    ['first',0,2], ['third',1,1], ['leaf',2,0], ['second',0,0]]);
  assert.deepEqual(visibleCommentRows(rows,new Set(['first'])).map(r=>r.post.id),['first','second']);
  assert.deepEqual(commentRows('root',posts,'top',{second:['a','b']}).map(r=>r.post.id),['second','first','third','leaf']);
  assert.deepEqual(commentRows('root',posts,'new',{}).map(r=>r.post.id),['second','first','third','leaf']);
  assert.deepEqual(discussionPosts('first',posts).map(p=>p.id),['third','leaf']);
});

test('missing parents stay visible and reattach to the correct branch when received', () => {
  const child = reply('child','missing'), grandchild = reply('grandchild','child');
  let rows = commentRows('root',[grandchild,child],'top',{});
  assert.equal(rows[0].missingParent,true);
  assert.equal(rows[1].depth,1);
  rows = commentRows('root',[grandchild,child,reply('missing','root')],'top',{});
  assert.deepEqual(rows.map(r=>[r.post.id,r.depth,r.missingParent]),[['missing',0,false],['child',1,false],['grandchild',2,false]]);
});

test('malformed loops and deep discussions do not recurse or repeat entries', () => {
  const a = reply('a','b'), b = reply('b','a'), c = reply('c','a'), self = reply('self','self');
  const rows = commentRows('root',discussionPosts('root',[a,b,c,self]),'old',{});
  assert.equal(rows.length,4);
  assert.equal(new Set(rows.map(r=>r.post.id)).size,4);
  const deep = Array.from({length:1400},(_,i)=>reply(String(i), i ? String(i-1) : 'root'));
  const chain = commentRows('root',discussionPosts('root',deep),'old',{});
  assert.equal(chain[0].descendants,1399);
  assert.equal(chain.at(-1)?.depth,1399);
  assert.equal(visibleCommentRows(chain,new Set(['0'])).length,1);
});

test('Top comment order incorporates personal linear lift while keeping New and Old strictly chronological', () => {
  const olderNeutral = reply('older-neutral', 'root', 10);
  const laterPreferred = reply('later-preferred', 'root', 20);
  const popularNeutral = reply('popular-neutral', 'root', 30);
  const closeNeutral = reply('close-neutral', 'root', 15);
  const closePreferred = reply('close-preferred', 'root', 25);

  const likes = {
    'popular-neutral': ['u1', 'u2', 'u3', 'u4', 'u5'],
    'close-neutral': ['u1', 'u2'],
    'close-preferred': ['u1'],
  };
  const personal = new Map<string, number>([
    ['later-preferred', 0.6],
    ['close-preferred', 0.8],
    ['older-neutral', Number.NaN],
  ]);

  // Empty personal map keeps exact baseline vote -> oldest order.
  assert.deepEqual(
    commentRows('root', [olderNeutral, laterPreferred], 'top', {}, new Map()).map(r => r.post.id),
    ['older-neutral', 'later-preferred'],
  );

  // Under Top with personal lift:
  // - 5-vote community leader stays #1 (5.4)
  // - 1-vote strongly preferred comment (1.4 * 2.2 = 3.08) edges 2-vote neutral (2.4)
  // - 0-vote preferred comment (0.4 * 1.9 = 0.76) beats 0-vote older neutral (0.4)
  assert.deepEqual(
    commentRows('root', [olderNeutral, laterPreferred, popularNeutral, closeNeutral, closePreferred], 'top', likes, personal)
      .map(r => r.post.id),
    ['popular-neutral', 'close-preferred', 'close-neutral', 'later-preferred', 'older-neutral'],
  );

  // New and Old ignore personal scores completely.
  assert.deepEqual(
    commentRows('root', [olderNeutral, laterPreferred, popularNeutral], 'new', likes, personal).map(r => r.post.id),
    ['popular-neutral', 'later-preferred', 'older-neutral'],
  );
  assert.deepEqual(
    commentRows('root', [olderNeutral, laterPreferred, popularNeutral], 'old', likes, personal).map(r => r.post.id),
    ['older-neutral', 'later-preferred', 'popular-neutral'],
  );
});
