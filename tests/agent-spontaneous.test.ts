import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSpontaneousTurnGuard, isPromptingWireEvent } from '../src/agent/spontaneous.ts';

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
