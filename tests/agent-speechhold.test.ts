import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRealtimeSessionPatches, getSpeechControl, STAGE_DIRECTION_RE, SPEECH_HOLD_MAX_MS, type SpeechVerdict } from '../src/agent/patches.ts';
import { createReplayDetector, judgeForReplay } from '../src/agent/spontaneous.ts';
import { createPreTalk } from '../src/agent/pretalk.ts';
import { isShopperClosing } from '../src/agent/silence.ts';
import { buildNudgeInstruction, createToolResultNudger } from '../src/agent/nudge.ts';

type Msg = Record<string, unknown>;
function setup(judgeSpeech: (text: string, info: { complete: boolean; waitedMs: number }) => SpeechVerdict) {
  const seen: Msg[] = [];
  let shopperTalked = 0;
  const spoken: string[] = [];
  const sent: Msg[] = [];
  let now = 0;
  const session = {
    handleInputSpeechStarted() {
      shopperTalked += 1;
    },
    startNewGeneration() {},
    getToolResultsForRealtime: (frs: unknown) => ({ functionResponses: frs as never }),
    sendClientEvent(ev: Msg) {
      sent.push(ev);
    },
    handleToolCall() {
      seen.push({ tool: true });
    },
    handleServerContent(sc: Msg) {
      seen.push(sc);
    },
  };
  applyRealtimeSessionPatches(session, {
    room: 'r-hold', log: () => {}, errorLog: () => {}, judgeSpeech, now: () => now, onSpeechText: (t) => spoken.push(t),
  });
  const say = (text: string, extra: Msg = {}) => session.handleServerContent({ modelTurn: { text }, outputTranscription: { text }, ...extra });
  const heard = () => seen.filter((m) => m.outputTranscription).map((m) => (m.outputTranscription as { text: string }).text).join('');
  return { session, say, heard, seen, spoken, sent, talked: () => shopperTalked, control: getSpeechControl(session)!, setNow: (ms: number) => (now = ms) };
}

test('speech is held until judged, then played in order with nothing lost', () => {
  const t = setup((text) => (text.length > 10 ? 'play' : 'wait'));
  t.session.startNewGeneration();
  t.say('Looks ');
  assert.equal(t.heard(), '');
  t.say('are up!');
  t.say(' Which one?', { turnComplete: true });
  assert.equal(t.heard(), 'Looks are up! Which one?');
  assert.deepEqual(t.spoken, ['Looks ', 'are up!', ' Which one?']);
});

test('a dropped turn is never heard, keeps its end marker, and does not affect the next turn', () => {
  const t = setup((text) => (text.startsWith('Sam') ? (text.length > 10 ? 'drop' : 'wait') : 'play'));
  t.session.startNewGeneration();
  t.say('Sam, ');
  t.say('your look is');
  t.say(' a solid six', { turnComplete: true });
  assert.equal(t.heard(), '');
  assert.deepEqual(t.spoken, []);
  assert.equal(t.seen.at(-1)!.turnComplete, true);
  t.session.startNewGeneration();
  t.say('New line.');
  assert.equal(t.heard(), 'New line.');
});

test('held speech is let through at the end of the turn, carried over a tool call, and after the time cap', () => {
  const end = setup(() => 'wait');
  end.session.startNewGeneration();
  end.say('Okay.', { turnComplete: true });
  assert.equal(end.heard(), 'Okay.');

  const tool = setup((text) => (text.length > 10 ? 'play' : 'wait'));
  tool.session.startNewGeneration();
  tool.say('Adding ');
  tool.session.handleToolCall();
  assert.equal(tool.heard(), '', 'still held');
  tool.session.startNewGeneration();
  tool.say('large and 36.');
  assert.equal(tool.heard(), 'Adding large and 36.', 'nothing lost when the turn continues after the call');

  const cap = setup(() => 'wait');
  cap.session.startNewGeneration();
  cap.say('Still ');
  cap.setNow(SPEECH_HOLD_MAX_MS);
  cap.say('here');
  assert.equal(cap.heard(), 'Still here');
});

test('the shopper talking over held words drops them, and their own transcript still gets through', () => {
  const t = setup(() => 'wait');
  t.session.startNewGeneration();
  t.say('I found');
  t.session.handleServerContent({ inputTranscription: { text: 'wait' } });
  t.session.handleServerContent({ interrupted: true });
  assert.equal(t.heard(), '');
  assert.ok(t.seen.some((m) => (m.inputTranscription as { text?: string } | undefined)?.text === 'wait'));
});

test('replay judging: new words play at once, repeats are dropped, a product name may be said again', () => {
  const detector = createReplayDetector(() => 1_000);
  detector.onFinishedLine("Sam, your look is a solid six. Dressing for an occasion?");
  detector.onFinishedLine('The Yussuf Brown Leather slides from Steve Madden are 99.95, want to swap them in?');
  detector.onFinishedLine('Want to see it on you?');
  const judge = (text: string, prompted: boolean, complete = false, waitedMs = 100) =>
    judgeForReplay(text, { complete, waitedMs }, { prompted, detector });

  assert.equal(judge('I pulled', false), 'play');
  assert.equal(judge('Sam,', false), 'wait');
  assert.equal(judge('Sam, your look is a solid', false), 'drop');
  assert.equal(judge('The Yussuf Brown Leather slides', true), 'wait');
  assert.equal(judge('The Yussuf Brown Leather slides are on you now', true), 'play');
  assert.equal(judge('The Yussuf Brown Leather slides from Steve Madden are', true), 'drop');
  assert.equal(judge('Want to see it on you?', true, true), 'play');
  assert.equal(judge('Want to see it on you?', false, true), 'drop');
  assert.equal(judge('', false), 'wait');
  assert.equal(judge('', false, false, 700), 'play');
});

test('no result reminder for a held call, nor after she has read out the bag', () => {
  assert.equal(buildNudgeInstruction('build_outfits', '"Held: build_outfits was not run'), null);
  assert.equal(buildNudgeInstruction('swap_piece', 'Not run yet: swap_piece'), null);

  const nudger = createToolResultNudger({
    room: 'r', generateReply: () => {}, log: () => {}, setTimeoutFn: () => 1 as never, clearTimeoutFn: () => {},
  });
  nudger.onAgentStateChanged('thinking');
  nudger.onSpeechCreated!();
  nudger.onToolResult({ name: 'add_to_bag', callId: 'c', text: 'Added 4 pieces, total $236.94' });
  nudger.onAgentStateChanged('speaking');
  nudger.onAssistantMessage('Adding your size Large.');
  assert.equal(nudger.hasPending, true);
  nudger.onAssistantMessage("You've got the polo and shades locked in for $236.94.");
  assert.equal(nudger.hasPending, false);

  nudger.onAgentStateChanged('thinking');
  nudger.onToolResult({ name: 'add_to_bag', callId: 'd', text: 'NOT DONE: Still need sizes for: top.' });
  nudger.onAssistantMessage('To bag it up, I just need your top size.');
  assert.equal(nudger.hasPending, false, 'she asked for the sizes');
});

test('a fast result goes to Gemini at once, the guess from before it is never heard, the answer is', () => {
  let t = setup(() => 'wait');
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.session.handleToolCall();
  t.session.startNewGeneration();
  t.say('I found sandals for $80.');
  assert.equal(t.control.isSilentSinceToolCall(), true);
  t.control.deliverResult({ callId: 'c1', name: 'search_products', output: 'Shown 8 results: "Luxor" $89.99' });
  const [result, ask] = t.sent.slice(-2);
  assert.equal((result!.value as { functionResponses: Msg[] }).functionResponses[0]!.scheduling, 'SILENT');
  assert.match(JSON.stringify(ask), /search_products result just arrived.*start a new sentence.*"turnComplete":true/);
  t.say(' Want to swap?');
  t.session.handleServerContent({ interrupted: true });
  assert.equal(t.heard(), '');
  t.setNow(10_300);
  t.say('The Luxor is $89.99.', { turnComplete: true });
  assert.equal(t.heard(), 'The Luxor is $89.99.', 'heard even when it comes fast');

  // The framework's own copy is left out, and the twin of a call made twice needs no second answer.
  const results = t.session.getToolResultsForRealtime([
    { id: 'c1', name: 'search_products', response: { output: 'x' } },
    { id: 'c2', name: 'search_products', response: { output: JSON.stringify('Shown 8 results: "Luxor" $89.99') } },
  ] as never) as { functionResponses: Msg[] };
  assert.deepEqual(results.functionResponses.map((r) => [r.id, r.scheduling]), [['c2', 'SILENT']]);

  // Words that were already on their way when the result went out are muted too.
  t = setup(() => 'play');
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.session.handleToolCall();
  t.control.deliverResult({ callId: 'c3', name: 'search_products', output: 'r' });
  t.setNow(10_080);
  t.say('I found sandals for $80.');
  t.session.handleServerContent({ interrupted: true });
  t.setNow(10_700);
  t.say('The Luxor is $89.99.');
  assert.equal(t.heard(), 'The Luxor is $89.99.');

  // Gemini does not always mark the end of the stopped line: the pause before the answer is enough.
  t = setup(() => 'play');
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.say("Let's find you ");
  t.setNow(10_400);
  t.session.handleToolCall();
  t.setNow(10_500);
  t.control.deliverResult({ callId: 'c4', name: 'search_products', output: 'r' });
  t.say('some slides');
  t.setNow(11_200);
  t.say('How about the Reese?');
  assert.equal(t.heard(), "Let's find you How about the Reese?");
});

test('askNow stops a muted line and lets the reply through', () => {
  const t = setup((text) => (text.startsWith('Old') ? 'drop' : 'play'));
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.say('Old line');
  assert.equal(t.control.isMuted(), true);
  t.control.askNow('Say the new thing.');
  assert.match(JSON.stringify(t.sent.at(-1)), /Say the new thing.*"turnComplete":true/);
  t.say(' goes on');
  t.session.handleServerContent({ turnComplete: true });
  assert.equal(t.control.isMuted(), false);
  t.session.startNewGeneration();
  t.say('New thing.');
  assert.equal(t.heard(), 'New thing.');
});

test('pre-talk: waits briefly for fast tools, lets slow ones have an "on it" line, flags stale work talk', () => {
  let now = 0;
  const p = createPreTalk(() => now);
  const after = { complete: false, afterTool: true };
  const fresh = { complete: false, afterTool: false };
  p.onToolStart('build_outfits', 'a');
  assert.equal(p.judge("I'm pulling looks", after), 'wait');
  now = 2_500;
  assert.equal(p.judge("I'm pulling looks", after), null, 'slow build: she may say it');
  assert.equal(p.onToolResult('build_outfits', 'a', 'Built 3 looks and they are now on screen.'), true);
  assert.equal(p.judge("I'm pulling", fresh), 'wait');
  assert.equal(p.judge("I'm pulling together some sharp options", fresh), 'stale');
  assert.equal(p.judge('Look one is a sleek black moment', fresh), null);
  p.onAliceLine('Look one is sleek. Which one catches your eye?');
  assert.equal(p.judge("I'm pulling together some sharp options", fresh), null, 'presented already');

  p.onToolStart('show_rack', 'b');
  assert.equal(p.judge('Nice to meet you', after), null, 'other tools are never waited for');
  assert.equal(p.onToolResult('build_outfits', 'c', 'Held: build_outfits was not run'), false);
});

test('a wrap-up from the shopper is a goodbye, a new request is not', () => {
  for (const t of ['Love it. That is all. Thanks, Alice.', "That's it. Thanks, Alice.", "I'm good, thank you", 'Okay bye!']) assert.equal(isShopperClosing(t), true, t);
  for (const t of ["That's it? Show me more", "That's all I need, can you add it?", 'I like the second one.']) assert.equal(isShopperClosing(t), false, t);
});

test('stage directions are recognised from their first words, normal lines are not', () => {
  for (const t of ['(Quietly waiting for the short video beat to finish before asking for sizes.)', '*smiles* Okay', 'Waiting for the video to finish.'])
    assert.match(t, STAGE_DIRECTION_RE, t);
  for (const t of ["And here's a video of you.", 'Wait, look at this!', 'What are your sizes?', 'Holding up nicely, right?'])
    assert.doesNotMatch(t, STAGE_DIRECTION_RE, t);
});

test('our own stop is not taken for the shopper talking, a real one right after still is', () => {
  const t = setup(() => 'drop');
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.say('Old line');
  t.control.askNow('New line.');
  t.setNow(10_100);
  t.session.handleInputSpeechStarted();
  assert.equal(t.talked(), 0);
  t.session.handleInputSpeechStarted();
  assert.equal(t.talked(), 1);
  t.control.askNow('Another.');
  t.setNow(20_000);
  t.session.handleInputSpeechStarted();
  assert.equal(t.talked(), 2, 'too late to be ours');
});

test('words already playing when the tool call comes are left to finish', () => {
  const t = setup(() => 'play');
  t.setNow(10_000);
  t.session.startNewGeneration();
  t.say("Let's");
  t.session.handleToolCall();
  assert.equal(t.control.isSilentSinceToolCall(), false);
});

test('a result that lands mid-sentence is handed over by the app alone, with or without asking for a line', () => {
  const t = setup(() => 'play');
  t.setNow(10_000);
  t.control.reserveResult('r1');
  const copy = t.session.getToolResultsForRealtime([{ id: 'r1', name: 'build_outfits', response: { output: 'x' } }] as never);
  assert.equal(copy, undefined, "the framework's copy is left out");
  t.control.deliverResult({ callId: 'r1', name: 'build_outfits', output: 'Built 3 looks', heard: true });
  assert.match(JSON.stringify(t.sent.at(-1)), /do not say again what you just said/);
  const before = t.sent.length;
  t.control.deliverResult({ callId: 'r2', name: 'add_to_bag', output: 'Added 4 pieces', heard: true, ask: false });
  assert.equal(t.sent.length, before + 1, 'only the result itself');
});
