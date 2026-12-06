import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { MemoryEventStore, NostrRuntime } from 'nostr-pubsub';
import { acceptRelayEvent, acceptRelayEventHeader } from '../src/lib/relayEventGuard';

test('relay event guard drops future-dated and oversized events before JSON.parse, verification, and store admission', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const sk = generateSecretKey();
  const validNote = finalizeEvent({ kind: 1, created_at: nowSec, content: 'normal discussion', tags: [] }, sk);
  const futureNote = finalizeEvent({ kind: 1, created_at: nowSec + 3600, content: 'from the future', tags: [] }, sk);
  const oversizedNote = finalizeEvent({ kind: 1, created_at: nowSec, content: 'x'.repeat(65_000), tags: [] }, sk);

  assert.equal(acceptRelayEventHeader({ id: validNote.id, pubkey: validNote.pubkey, kind: 1, created_at: nowSec }, '{}', nowSec * 1000), true);
  assert.equal(acceptRelayEventHeader({ id: futureNote.id, pubkey: futureNote.pubkey, kind: 1, created_at: nowSec + 3600 }, '{}', nowSec * 1000), false);
  assert.equal(acceptRelayEvent(oversizedNote, nowSec * 1000), false);

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const address = wss.address();
  assert.ok(address && typeof address !== 'string');
  const relayUrl = `ws://127.0.0.1:${address.port}`;
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as unknown[];
      if (msg[0] === 'REQ' && typeof msg[1] === 'string') {
        ws.send(JSON.stringify(['EVENT', msg[1], futureNote]));
        ws.send(JSON.stringify(['EVENT', msg[1], oversizedNote]));
        ws.send(JSON.stringify(['EVENT', msg[1], validNote]));
        ws.send(JSON.stringify(['EOSE', msg[1]]));
      }
    });
  });

  const verifiedIds: string[] = [];
  const parsedEventIds: string[] = [];
  const origParse = JSON.parse;
  const runtime = new NostrRuntime({
    relays: [relayUrl],
    store: new MemoryEventStore(100),
    batchWindowMs: 1,
    websocketImplementation: WebSocket as unknown as typeof globalThis.WebSocket,
    beforeParse: acceptRelayEventHeader,
    beforeVerify: acceptRelayEvent,
    verifyEvent: (event) => {
      verifiedIds.push(event.id);
      return verifyEvent(event);
    },
  });

  JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    const value = origParse(text, reviver) as unknown;
    if (Array.isArray(value) && value[0] === 'EVENT' && value[2] && typeof (value[2] as { id?: unknown }).id === 'string') {
      parsedEventIds.push((value[2] as { id: string }).id);
    }
    return value;
  }) as typeof JSON.parse;

  try {
    const result = await runtime.query([{ kinds: [1], limit: 20 }], {
      cache: 'network-only',
      deadline: Date.now() + 5000,
    });
    assert.deepEqual(result.events.map((e) => e.id), [validNote.id]);
    // Future-dated event skipped JSON.parse entirely; oversized event skipped verifyEvent & store admission.
    assert.ok(!parsedEventIds.includes(futureNote.id));
    assert.deepEqual(verifiedIds, [validNote.id]);
    assert.deepEqual((await runtime.store.query([{ kinds: [1] }])).map((e) => e.id), [validNote.id]);

    // Explicit opt-out (`beforeParse: null, beforeVerify: null`) still receives future-dated own lists.
    const latest = await runtime.query([{ kinds: [1], limit: 20 }], {
      cache: 'network-only',
      deadline: Date.now() + 5000,
      beforeParse: null,
      beforeVerify: null,
    });
    assert.ok(latest.events.some((e) => e.id === futureNote.id));
  } finally {
    JSON.parse = origParse;
    await runtime.close();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
