import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconnectGuard } from '../src/agent/reconnect.ts';

function setup() {
  let jobs: Array<{ at: number; fn: () => void }> = [];
  let now = 0;
  const live: { freshSessionNeeded?: boolean; activeSession?: unknown } = { activeSession: {} };
  const replies: string[] = [];
  const events: string[] = [];
  let states = 0;
  const guard = createReconnectGuard({
    room: 'r',
    getSession: () => live,
    resendState: () => { states += 1; },
    generateReply: (o) => replies.push(o.instructions),
    log: (_room, ev) => { events.push(ev); },
    setTimeoutFn: (fn, ms) => { const j = { at: now + ms, fn }; jobs.push(j); return j; },
    clearTimeoutFn: (t) => { jobs = jobs.filter((j) => j !== t); },
  });
  const advance = (ms: number) => {
    for (const end = now + ms; now < end; ) {
      now += 50;
      for (const j of jobs.filter((x) => x.at <= now)) { jobs = jobs.filter((x) => x !== j); j.fn(); }
    }
  };
  return { guard, live, replies, events, advance, states: () => states };
}

test('a dropped Gemini session restarts fresh, gets the call state again, and Alice picks up the thread once', () => {
  const t = setup();
  t.live.activeSession = undefined;
  t.guard.onError(true);
  assert.equal(t.live.freshSessionNeeded, true, 'never reuse the dead handle');
  t.advance(2_000);
  t.guard.onError(true); // a retry failed too
  t.advance(3_000);
  assert.deepEqual(t.events, ['live_dropped']);
  t.live.activeSession = {};
  t.advance(1_000);
  assert.deepEqual(t.events, ['live_dropped', 'live_reconnected']);
  assert.equal(t.states(), 1);
  t.advance(10_000);
  assert.equal(t.replies.length, 1);
  assert.match(t.replies[0]!, /Do not introduce yourself again/);
});

test('after a reconnect nothing is added when she carries on by herself, and a fatal error is left alone', () => {
  const t = setup();
  t.guard.onError(true);
  t.advance(1_000);
  t.guard.onAgentSpeaking(true);
  t.advance(10_000);
  assert.equal(t.replies.length, 0);

  const fatal = setup();
  fatal.guard.onError(false);
  fatal.advance(10_000);
  assert.equal(fatal.live.freshSessionNeeded, undefined);
  assert.deepEqual(fatal.events, []);
});
