import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBagClaimGuard } from '../src/agent/bagguard.ts';

function setup() {
  const replies: string[] = [];
  const logs: string[] = [];
  let clock = 0;
  let pending: { fn: () => void; at: number } | null = null;
  const guard = createBagClaimGuard({
    room: 'r',
    generateReply: (o) => replies.push(o.instructions),
    getKnownSizes: () => 'top:large',
    log: ((_room: string, ev: string) => logs.push(ev)) as never,
    now: () => clock,
    setTimeoutFn: (fn, ms) => (pending = { fn, at: clock + ms }),
    clearTimeoutFn: () => (pending = null),
  });
  const advance = (ms: number) => {
    clock += ms;
    if (pending && pending.at <= clock) {
      const p = pending;
      pending = null;
      p.fn();
    }
  };
  return { guard, replies, logs, advance };
}

test('steps in when Alice says she is adding and no add_to_bag call follows', () => {
  const { guard, replies, logs, advance } = setup();
  guard.onAssistantMessage('Adding large and size eleven.');
  advance(1500);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, /add_to_bag/);
  assert.match(replies[0]!, /top:large/);
  assert.deepEqual(logs, ['bag_claim_guard']);
});

test('stays quiet when the add_to_bag call arrives', () => {
  const { guard, replies, advance } = setup();
  guard.onAssistantMessage('Adding large and size eleven.');
  advance(400);
  guard.onToolStart('add_to_bag');
  advance(5000);
  assert.equal(replies.length, 0);
});

test('stays quiet when the call came just before the line', () => {
  const { guard, replies, advance } = setup();
  advance(60_000);
  guard.onToolStart('add_to_bag');
  advance(800);
  guard.onAssistantMessage('Adding large and size eleven.');
  advance(5000);
  assert.equal(replies.length, 0);
});

test('ignores ordinary lines and real bag confirmations', () => {
  const { guard, replies, advance } = setup();
  guard.onAssistantMessage('Want to see it on you?');
  guard.onAssistantMessage('Everything is in your bag, total is $120.');
  advance(5000);
  assert.equal(replies.length, 0);
});

test('backs off when the shopper starts talking', () => {
  const { guard, replies, advance } = setup();
  guard.onAssistantMessage('Adding large and size eleven.');
  advance(500);
  guard.onUserStateChanged('speaking');
  advance(5000);
  assert.equal(replies.length, 0);
});

test('steps in at most three times per call', () => {
  const { guard, replies, advance } = setup();
  for (let i = 0; i < 5; i++) {
    guard.onAssistantMessage('Adding large and size eleven.');
    advance(1500);
  }
  assert.equal(replies.length, 3);
});

test('ignores "putting the boots on you" style lines', () => {
  const { guard, replies, advance } = setup();
  guard.onAssistantMessage("I'm putting the new boots on you, which takes about twenty seconds.");
  advance(5000);
  assert.equal(replies.length, 0);
});

test('isBagPromise: future promises count, requests for sizes, offers and confirmations do not', async () => {
  const { isBagPromise } = await import('../src/agent/bagguard.ts');
  for (const yes of [
    "I'll get those pieces bagged up for you right now.",
    'Adding large, 36, and 12.',
    "I'll bag it for you.",
    'Let me toss that in your bag.',
  ]) assert.equal(isBagPromise(yes), true, yes);
  for (const no of [
    'To bag it up, I just need your top, bottom, and shoe sizes.',
    "Want me to throw this look in the bag?",
    "You've got the polo, shorts, and sunglasses in your bag for $236.94.",
    'Drop your top, bottom, and shoe sizes so I can bag this look.',
    "I'm obsessed with that leather bag.",
    "I'm putting the new boots on you.",
  ]) assert.equal(isBagPromise(no), false, no);
});
