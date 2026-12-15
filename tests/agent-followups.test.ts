import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUDGET_ASK_RETRY_MS,
  HELD_FOLLOWUP_MS,
  RACK_FOLLOWUP_MS,
  REBAG_FOLLOWUP_MS,
  STALL_MS,
  createBudgetAsk,
  createHeldFollowUp,
  createRackFollowUp,
  createRebagFollowUp,
  createStallRecovery,
} from '../src/agent/followups.ts';

function clock() {
  let now = 0;
  let id = 0;
  const jobs = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeoutFn: (fn: () => void, ms: number) => { jobs.set(++id, { at: now + ms, fn }); return id; },
    clearTimeoutFn: (t: unknown) => { jobs.delete(t as number); },
    advance(ms: number) {
      now += ms;
      for (const [k, j] of [...jobs]) if (j.at <= now) { jobs.delete(k); j.fn(); }
    },
  };
}

test('held build: asked for once the shopper has answered and Alice is quiet, unless she made the call', () => {
  const c = clock();
  const replies: string[] = [];
  const make = () => createHeldFollowUp({ room: 'r', log: () => {}, generateReply: (o) => replies.push(o.instructions), ...c });
  const f = make();
  f.onHeld('build_outfits');
  c.advance(10_000);
  assert.equal(replies.length, 0, 'nothing until the shopper answers');
  f.onAgentSpeaking(true);
  f.onShopperTurn("Let's call it $500.");
  c.advance(5_000);
  assert.equal(replies.length, 0, 'never over her own line');
  f.onAgentSpeaking(false);
  c.advance(HELD_FOLLOWUP_MS);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, /build_outfits has NOT run.*Let's call it \$500/);
  c.advance(60_000);
  assert.equal(replies.length, 1, 'once');

  const g = make();
  g.onHeld('build_outfits');
  g.onShopperTurn('$500');
  g.onToolStart('set_department');
  g.onToolStart('build_outfits');
  c.advance(10_000);
  assert.equal(replies.length, 1, 'she made the call herself');
});

test('rack line: asked for only when her outfit read ended without it', () => {
  const c = clock();
  const replies: string[] = [];
  const make = () => createRackFollowUp({ room: 'r', log: () => {}, isRackLine: (t) => /off the racks/.test(t), generateReply: (o) => replies.push(o.instructions), ...c });
  const said = make();
  said.onRackStart();
  said.onAgentSpeaking(true);
  said.onSpeechText('Solid six. I pulled a few things off the racks. Occasion or one item?');
  said.onRackReady();
  said.onAgentSpeaking(false);
  c.advance(5_000);
  assert.equal(replies.length, 0);

  const missing = make();
  missing.onRackStart();
  missing.onAgentSpeaking(true);
  missing.onSpeechText('Solid six out of ten.');
  missing.onAgentSpeaking(false);
  missing.onRackReady();
  c.advance(RACK_FOLLOWUP_MS);
  assert.equal(replies.length, 1);

  const continues = make(); // she goes on by herself before the app asks
  continues.onRackStart();
  continues.onSpeechText('Solid six out of ten.');
  continues.onRackReady();
  c.advance(RACK_FOLLOWUP_MS - 100);
  continues.onAgentSpeaking(true);
  continues.onSpeechText(' I pulled a few things off the racks.');
  continues.onAgentSpeaking(false);
  c.advance(5_000);
  assert.equal(replies.length, 1);
});

test('budget gate: only her budget question is heard, and the app asks for it, twice at most', () => {
  const c = clock();
  const replies: string[] = [];
  const b = createBudgetAsk({ room: 'r', log: () => {}, generateReply: (o) => replies.push(o.instructions), ...c });
  const early = { complete: false, waitedMs: 200 };
  const done = { complete: true, waitedMs: 900 };
  assert.equal(b.judge("I'm searching the racks", early), null, 'no say while the gate is open');

  b.onGate('checking');
  assert.equal(b.judge("I'm searching the racks", early), 'wait');
  b.onGate('ok');
  assert.equal(b.judge("I'm searching the racks", early), null, 'budget found: the line plays');

  b.onGate('checking');
  b.onGate('missing');
  c.advance(50);
  assert.equal(replies.length, 1);
  assert.equal(b.judge("I'm searching racks for pieces within budget.", done), 'drop');
  assert.equal(b.judge("Love it. What's your budget", early), 'wait');
  assert.equal(b.judge("Love it. What's your budget?", early), 'play');
  assert.equal(b.judge('Anything else', early), null, 'asked: the gate is done');
  c.advance(60_000);
  assert.equal(replies.length, 1);

  b.onGate('missing');
  for (let i = 0; i < 5; i++) c.advance(BUDGET_ASK_RETRY_MS);
  assert.equal(replies.length, 3, 'two tries, then it gives up');
  assert.equal(b.judge('Anything else', early), null);

  b.onGate('missing');
  b.onShopperTurn();
  c.advance(60_000);
  assert.equal(replies.length, 3, 'the shopper spoke first');
});

test('a swap after bagging is bagged again if she does not do it herself', () => {
  const c = clock();
  const replies: string[] = [];
  const make = () => createRebagFollowUp({ room: 'r', log: () => {}, generateReply: (o) => replies.push(o.instructions), ...c });
  const f = make();
  f.onToolResult('swap_piece', '"NOT IN THE BAG YET: the new shoes is only on screen.');
  f.onAgentSpeaking(true);
  c.advance(20_000);
  assert.equal(replies.length, 0);
  f.onAgentSpeaking(false);
  c.advance(REBAG_FOLLOWUP_MS);
  assert.match(replies[0]!, /add_to_bag/);

  const g = make();
  g.onToolResult('swap_piece', 'NOT IN THE BAG YET: the new shoes');
  g.onToolStart('add_to_bag');
  const both = make(); // swap and bag called together: the bag already has the new piece
  both.onToolStart('swap_piece');
  both.onToolStart('add_to_bag');
  both.onToolResult('swap_piece', 'NOT IN THE BAG YET: the new shoes');
  const h = make();
  h.onToolResult('swap_piece', 'Updated Look 2 on screen'); // nothing was bagged
  c.advance(20_000);
  assert.equal(replies.length, 1);
});

test('stall: the shopper gets an answer when Gemini goes silent, never while they talk or a tool runs', () => {
  const c = clock();
  const replies: string[] = [];
  let talking = false;
  let busy = false;
  const s = createStallRecovery({
    room: 'r', log: () => {}, generateReply: (o) => replies.push(o.instructions),
    isShopperTalking: () => talking, isBusy: () => busy, ...c,
  });
  s.onShopperText('Can you add');
  c.advance(3_000);
  s.onShopperText('Can you add that to my bag too?');
  c.advance(STALL_MS - 1);
  assert.equal(replies.length, 0);
  talking = true;
  c.advance(1);
  talking = false;
  busy = true;
  c.advance(STALL_MS);
  assert.equal(replies.length, 0);
  busy = false;
  c.advance(STALL_MS);
  assert.equal(replies.length, 1);
  assert.match(replies[0]!, /Can you add that to my bag too\?/);

  s.onShopperText('And the shoes?');
  s.onAgentSpeaking(true);
  s.onAgentSpeaking(false);
  s.onShopperText('Thanks');
  s.onResponse();
  c.advance(60_000);
  assert.equal(replies.length, 1);
});

test('a follow-up waits while her next words are still being held back', () => {
  const c = clock();
  const replies: string[] = [];
  let holding = true;
  const f = createRackFollowUp({ room: 'r', log: () => {}, isRackLine: () => false, isBusy: () => holding, generateReply: (o) => replies.push(o.instructions), ...c });
  f.onRackStart();
  f.onRackReady();
  c.advance(RACK_FOLLOWUP_MS);
  assert.equal(replies.length, 0);
  holding = false;
  c.advance(RACK_FOLLOWUP_MS);
  assert.equal(replies.length, 1);
});
