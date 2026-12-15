import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReplayDetector, createSpontaneousTurnGuard, isPromptingWireEvent } from '../src/agent/spontaneous.ts';

test('a turn with nothing new from the shopper or the app is blocked', () => {
  const g = createSpontaneousTurnGuard();
  g.onPromptSent(); // greeting instruction
  assert.equal(g.onTurnStart(), 'allow');
  g.onShopperActivity(); // "My name is Mike."
  assert.equal(g.onTurnStart(), 'allow');
  // Alice finishes; a second later Gemini starts again with nothing new: the repeat.
  assert.equal(g.onTurnStart(), 'block');
});

test('a tool result or note sent during her turn lets the next turn through once', () => {
  const g = createSpontaneousTurnGuard();
  g.onShopperActivity();
  assert.equal(g.onTurnStart(), 'allow');
  g.onPromptSent(); // build result arrives while she is talking
  assert.equal(g.onTurnStart(), 'allow');
  assert.equal(g.onTurnStart(), 'block');
});

test('which outbound events ask Gemini for a reply', () => {
  assert.equal(isPromptingWireEvent({ type: 'content', turn_complete: false, turns: [] }), false); // CALL STATE
  assert.equal(isPromptingWireEvent({ type: 'content', turn_complete: true, turns: [] }), true); // instruction
  assert.equal(isPromptingWireEvent({ type: 'tool_response', responses: [{ name: 'show_rack', scheduling: 'SILENT' }] }), false);
  assert.equal(isPromptingWireEvent({ type: 'tool_response', responses: [{ name: 'show_rack', scheduling: 'WHEN_IDLE', empty: true }] }), false); // plugin ack
  assert.equal(isPromptingWireEvent({ type: 'tool_response', responses: [{ name: 'build_outfits', scheduling: 'INTERRUPT' }] }), true);
  assert.equal(isPromptingWireEvent({ type: 'tool_response', responses: [{ name: 'build_outfits', scheduling: 'WHEN_IDLE', will_continue: true }] }), true); // working note
  assert.equal(isPromptingWireEvent({ type: 'realtime_input', text: 'hi' }), true);
});

test('the final transcript of the sentence she is already answering does not let a replay through', () => {
  const g = createSpontaneousTurnGuard();
  g.onPromptSent(); // greeting
  assert.equal(g.onTurnStart(), 'allow');
  g.onShopperActivity('u1'); // partial transcript: "Hey Alice, I'm Mi..."
  assert.equal(g.onTurnStart(), 'allow'); // she starts answering
  g.onShopperActivity('u1'); // the final transcript of the same sentence, a second later
  assert.equal(g.onTurnStart(), 'block', 'the replayed intro is cut');
  g.onShopperActivity('u2'); // a new sentence
  assert.equal(g.onTurnStart(), 'allow');
});

test('replay detector: spots a replayed intro, even split over lines, and lets new lines through', () => {
  let now = 0;
  const d = createReplayDetector(() => now);
  d.onFinishedLine('Nice to meet you, Mike. That plaid shirt is giving');
  d.onFinishedLine(" solid dad on duty\u2014classic pattern, but let's upgrade that vibe.");
  assert.equal(d.isReplay('Nice to meet'), false, 'too short to tell');
  assert.equal(d.isReplay('Nice to meet you, Mike. That plaid shirt is giving solid dad'), true);
  assert.equal(d.isReplay('I pulled a few things off the racks that go with it'), false);
  now = 61_000;
  assert.equal(d.isReplay('Nice to meet you, Mike. That plaid shirt is giving'), false, 'old lines expire');
});
