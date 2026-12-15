import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as google from '@livekit/agents-plugin-google';
import {
  DEFAULT_REPEAT_WINDOW_MS,
  INTERRUPT_TOOL_NAMES,
  REQUIRED_PATCH_METHODS,
  SILENT_TOOL_NAMES,
  applyRealtimeSessionPatches,
  createRepeatDetector,
  sendInterimToolNote,
  type PatchableRealtimeSession,
} from '../src/agent/patches.ts';

const { FunctionResponseScheduling } = google.realtime;

test('patch (a) suppresses handleInputSpeechStarted during startNewGeneration and restores it even on throw', () => {
  let speechStartedCalls = 0;
  let shouldThrow = false;

  const fakeSession: PatchableRealtimeSession = {
    handleInputSpeechStarted() {
      speechStartedCalls++;
    },
    startNewGeneration() {
      this.handleInputSpeechStarted?.();
      if (shouldThrow) {
        throw new Error('boom');
      }
      return 'gen-ok';
    },
    getToolResultsForRealtime() {
      return undefined;
    },
  };

  const result = applyRealtimeSessionPatches(fakeSession, {
    room: 'patch-room',
    log: () => {},
    errorLog: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);

  // Outside startNewGeneration: handleInputSpeechStarted works normally.
  fakeSession.handleInputSpeechStarted!();
  assert.equal(speechStartedCalls, 1);

  // Inside startNewGeneration: handleInputSpeechStarted is suppressed.
  const ret = fakeSession.startNewGeneration!();
  assert.equal(ret, 'gen-ok');
  assert.equal(speechStartedCalls, 1);

  // After startNewGeneration returns: restored.
  fakeSession.handleInputSpeechStarted!();
  assert.equal(speechStartedCalls, 2);

  // Even if startNewGeneration throws, handleInputSpeechStarted is restored via finally.
  shouldThrow = true;
  assert.throws(() => fakeSession.startNewGeneration!(), /boom/);
  fakeSession.handleInputSpeechStarted!();
  assert.equal(speechStartedCalls, 3);
});

test('patch (b) schedules set_department/remember SILENT, priority tools INTERRUPT, and others WHEN_IDLE', () => {
  const fakeSession: PatchableRealtimeSession = {
    handleInputSpeechStarted() {},
    startNewGeneration() {},
    getToolResultsForRealtime(_ctx: unknown, _vertexai: boolean) {
      return {
        functionResponses: [
          { id: '1', name: 'build_outfits', response: { output: 'done' }, willContinue: false, scheduling: FunctionResponseScheduling.WHEN_IDLE },
          { id: '2', name: 'build_outfits', response: { output: 'working' }, willContinue: true, scheduling: FunctionResponseScheduling.WHEN_IDLE },
          { id: '3', name: 'add_to_bag', response: { output: 'added' }, scheduling: FunctionResponseScheduling.WHEN_IDLE },
          { id: '4', name: 'show_on_me', response: { output: 'ready' }, willContinue: false },
          { id: '5', name: 'swap_piece', response: { output: 'swapped' }, willContinue: false },
          { id: '6', name: 'pick_outfit', response: { output: 'picked' } },
          { id: '7', name: 'show_product', response: { output: 'shown' } },
          { id: '8', name: 'remember', response: { output: 'noted' }, scheduling: FunctionResponseScheduling.WHEN_IDLE },
          { id: '9', name: 'set_department', response: { output: 'Department set to men.' } },
          { id: '10', name: 'hide_product', response: { output: 'closed' }, scheduling: FunctionResponseScheduling.SILENT },
          { id: '11', name: 'show_all_looks', response: { output: 'all' } },
        ],
      };
    },
  };

  applyRealtimeSessionPatches(fakeSession, { room: 'patch-room', log: () => {}, errorLog: () => {} });

  const out = fakeSession.getToolResultsForRealtime!({}, false);
  const byId = new Map(out!.functionResponses!.map((fr) => [fr.id, fr]));

  // build_outfits waits for her to finish: interrupting cut her off after one word.
  assert.equal(INTERRUPT_TOOL_NAMES.has('build_outfits'), false);
  assert.equal(byId.get('1')!.scheduling, FunctionResponseScheduling.WHEN_IDLE);

  // All 5 priority tools (final results) become INTERRUPT.
  for (const id of ['3', '4', '5', '6', '7']) {
    const fr = byId.get(id)!;
    assert.ok(INTERRUPT_TOOL_NAMES.has(fr.name!));
    assert.equal(fr.scheduling, FunctionResponseScheduling.INTERRUPT, `expected INTERRUPT for ${fr.name}`);
  }

  // Interim willContinue: true stays WHEN_IDLE.
  assert.equal(byId.get('2')!.scheduling, FunctionResponseScheduling.WHEN_IDLE);

  // set_department and remember become SILENT so their results do not trigger a repeated model turn.
  for (const id of ['8', '9']) {
    const fr = byId.get(id)!;
    assert.ok(SILENT_TOOL_NAMES.has(fr.name!));
    assert.equal(fr.scheduling, FunctionResponseScheduling.SILENT, `expected SILENT for ${fr.name}`);
  }

  // Already-SILENT stays SILENT, other non-priority tools become WHEN_IDLE.
  assert.equal(byId.get('10')!.scheduling, FunctionResponseScheduling.SILENT);
  assert.equal(byId.get('11')!.scheduling, FunctionResponseScheduling.WHEN_IDLE);

  // On Vertex AI (vertexai=true), scheduling is left untouched.
  const vertexOut = fakeSession.getToolResultsForRealtime!({}, true);
  assert.equal(vertexOut!.functionResponses![0]!.scheduling, FunctionResponseScheduling.WHEN_IDLE);
});

test('patch (b) schedules duplicate or already-spoken show_rack results SILENT to prevent a delayed repeat', () => {
  let rackSpoken = false;
  const fakeSession: PatchableRealtimeSession = {
    handleInputSpeechStarted() {},
    startNewGeneration() {},
    getToolResultsForRealtime() {
      return {
        functionResponses: [
          {
            id: 'r1',
            name: 'show_rack',
            response: { output: 'Rack is on screen: 10 items in relaxed streetwear.' },
            scheduling: FunctionResponseScheduling.WHEN_IDLE,
          },
          {
            id: 'r2',
            name: 'show_rack',
            response: { output: 'Rack already shown.' },
            scheduling: FunctionResponseScheduling.WHEN_IDLE,
          },
        ],
      };
    },
  };

  applyRealtimeSessionPatches(fakeSession, {
    room: 'rack-patch-room',
    log: () => {},
    errorLog: () => {},
    shouldSilenceToolResult: (fr) => fr.name === 'show_rack' && rackSpoken,
  });

  // Before rack line is spoken: first show_rack is WHEN_IDLE, duplicate "Rack already shown." is SILENT.
  const out1 = fakeSession.getToolResultsForRealtime!({}, false)!;
  assert.equal(out1.functionResponses![0]!.scheduling, FunctionResponseScheduling.WHEN_IDLE);
  assert.equal(out1.functionResponses![1]!.scheduling, FunctionResponseScheduling.SILENT);

  // Once rack line / question was already spoken: show_rack result is delivered SILENT so no repeat fires.
  rackSpoken = true;
  const out2 = fakeSession.getToolResultsForRealtime!({}, false)!;
  assert.equal(out2.functionResponses![0]!.scheduling, FunctionResponseScheduling.SILENT);
});

test('createRepeatDetector logs repeat_detected on normalised exact or 60-char prefix match within 20s only', () => {
  let now = 10_000;
  const logs: Array<{ room: string; ev: string; data?: Record<string, unknown> }> = [];
  const detector = createRepeatDetector({
    room: 'rep-room',
    now: () => now,
    log: (room, ev, data) => logs.push({ room, ev, data }),
  });

  // First line: no repeat.
  assert.equal(
    detector.onAssistantMessage("I'm setting your department to men, so tell me, what's the occasion?"),
    false,
  );
  assert.equal(logs.length, 0);

  // Identical normalised line 5s later -> repeat_detected!
  now += 5_000;
  assert.equal(
    detector.onAssistantMessage("I'm setting your department to men so tell me what's the occasion!"),
    true,
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.ev, 'repeat_detected');
  assert.equal(logs[0]!.data?.delta_ms, 5_000);

  // Different line -> no repeat.
  now += 3_000;
  assert.equal(
    detector.onAssistantMessage(
      'Okay wait, this espresso merino knit polo with the charcoal pleated wool trousers is giving serious downtown energy for tonight.',
    ),
    false,
  );
  assert.equal(logs.length, 1);

  // Shares first 60 normalised characters within 20s -> repeat_detected!
  now += 8_000;
  assert.equal(
    detector.onAssistantMessage(
      'Okay wait, this espresso merino knit polo with the charcoal pleated wool trousers is an absolute serve, want to see it on you?',
    ),
    true,
  );
  assert.equal(logs.length, 2);
  assert.equal(logs[1]!.ev, 'repeat_detected');
  assert.equal(logs[1]!.data?.delta_ms, 8_000);

  // Same line AFTER >20s window -> no repeat_detected.
  now += DEFAULT_REPEAT_WINDOW_MS + 1;
  assert.equal(
    detector.onAssistantMessage(
      'Okay wait, this espresso merino knit polo with the charcoal pleated wool trousers is an absolute serve, want to see it on you?',
    ),
    false,
  );
  assert.equal(logs.length, 2);
});

test('missing-method startup check logs loud error and session_error with source patch_check without crashing', () => {
  const loggedEvents: Array<{ room: string; ev: string; data?: Record<string, unknown> }> = [];
  const consoleErrors: unknown[][] = [];

  const incompleteSession: PatchableRealtimeSession = {
    startNewGeneration() {},
    // missing handleInputSpeechStarted and getToolResultsForRealtime
  };

  const res = applyRealtimeSessionPatches(incompleteSession, {
    room: 'broken-room',
    log: (room, ev, data) => loggedEvents.push({ room, ev, data }),
    errorLog: (...args) => consoleErrors.push(args),
  });

  assert.equal(res.ok, false);
  assert.deepEqual(res.missing, ['handleInputSpeechStarted', 'getToolResultsForRealtime']);
  assert.equal(consoleErrors.length, 1);
  assert.match(String(consoleErrors[0]![0]), /CRITICAL PATCH CHECK FAILED/);
  assert.equal(loggedEvents.length, 1);
  assert.equal(loggedEvents[0]!.room, 'broken-room');
  assert.equal(loggedEvents[0]!.ev, 'session_error');
  assert.equal(loggedEvents[0]!.data?.source, 'patch_check');
  assert.deepEqual(loggedEvents[0]!.data?.missing, [
    'handleInputSpeechStarted',
    'getToolResultsForRealtime',
  ]);
});

test('sendInterimToolNote dispatches willContinue: true function response via sendClientEvent or activeSession', () => {
  const events: unknown[] = [];
  const ok1 = sendInterimToolNote(
    {
      sendClientEvent(ev: unknown) {
        events.push(ev);
      },
    },
    { callId: 'c1', name: 'build_outfits', note: 'Working on looks.' },
  );
  assert.equal(ok1, true);
  assert.deepEqual(events, [
    {
      type: 'tool_response',
      value: {
        functionResponses: [
          {
            id: 'c1',
            name: 'build_outfits',
            response: { output: 'Working on looks.' },
            willContinue: true,
            scheduling: FunctionResponseScheduling.WHEN_IDLE,
          },
        ],
      },
    },
  ]);

  const directCalls: unknown[] = [];
  const ok2 = sendInterimToolNote(
    {
      activeSession: {
        sendToolResponse(params: unknown) {
          directCalls.push(params);
        },
      },
    },
    { callId: 'c2', name: 'show_on_me', note: 'Rendering try-on.' },
  );
  assert.equal(ok2, true);
  assert.equal(directCalls.length, 1);
});

test('installed @livekit/agents-plugin-google RealtimeSession exposes all patched target methods', async () => {
  const mod = await import(
    '../node_modules/@livekit/agents-plugin-google/dist/realtime/realtime_api.js'
  );
  const proto = mod.RealtimeSession.prototype as Record<string, unknown>;
  for (const method of REQUIRED_PATCH_METHODS) {
    assert.equal(typeof proto[method], 'function', `expected RealtimeSession.prototype.${method} to be a function`);
  }
  assert.equal(typeof proto.sendClientEvent, 'function');
});

test('summarizeWireEvent: describes text, content and tool responses, skips audio', async () => {
  const { summarizeWireEvent } = await import('../src/agent/patches.ts');
  assert.equal(summarizeWireEvent({ type: 'realtime_input', value: { audio: { data: 'x' } } }), null);
  assert.deepEqual(
    summarizeWireEvent({ type: 'content', value: { turnComplete: false, turns: [{ role: 'user', parts: [{ text: 'CALL STATE: a' }] }] } }),
    { type: 'content', turn_complete: false, turns: [{ role: 'user', text: 'CALL STATE: a' }] },
  );
  assert.deepEqual(
    summarizeWireEvent({ type: 'tool_response', value: { functionResponses: [{ name: 'pick_outfit', scheduling: 'SILENT' }] } }),
    { type: 'tool_response', responses: [{ name: 'pick_outfit', scheduling: 'SILENT', will_continue: false }] },
  );
});

test('speech leak pattern: catches tool, schema and instruction talk, not normal styling talk', async () => {
  const { SPEECH_LEAK_RE } = await import('../src/agent/patches.ts');
  for (const leak of [
    'or maybe I should just pass the sizes directly if the schema allows',
    'Wait, the error message `Argument sizes.bottom` not found',
    'Calling add_to_bag now with large',
    'I will maintain my New York persona and deliver this prompt',
    '{"output": "Look generation in progress"}',
  ]) {
    assert.ok(SPEECH_LEAK_RE.test(leak), leak);
  }
  for (const ok of [
    'Adding large, 36, and 12 to the bag.',
    'That navy blazer is giving main character energy, I am obsessed.',
    'Want to see it on you?',
    'The tote has a heavyweight cotton weave, perfect for the beach.',
  ]) {
    assert.ok(!SPEECH_LEAK_RE.test(ok), ok);
  }
});

test('an unprompted turn is dropped before playback; its end markers still go through', async () => {
  const { applyRealtimeSessionPatches } = await import('../src/agent/patches.ts');
  const seen: Array<Record<string, unknown>> = [];
  const session = {
    startNewGeneration() {},
    handleInputSpeechStarted() {},
    getToolResultsForRealtime() { return undefined; },
    handleToolCall() {},
    handleServerContent(sc: Record<string, unknown>) { seen.push(sc); },
  };
  const asked: string[] = [];
  applyRealtimeSessionPatches(session, {
    room: 'r-drop', log: () => {}, errorLog: () => {},
    shouldDropTurn: (previous) => { asked.push(previous); return previous.trim().endsWith('?'); },
  });
  const say = (text: string, extra = {}) => session.handleServerContent({ modelTurn: { parts: [1] }, outputTranscription: { text }, ...extra });

  session.startNewGeneration();
  say('Dressing for an occasion, ');
  say('or one specific item?', { turnComplete: true });
  session.startNewGeneration(); // Gemini starts again on its own
  say('Got it, we are');
  say(' dressing for', { turnComplete: true });
  assert.deepEqual(asked, ['', 'Dressing for an occasion, or one specific item?'], 'asked once per generation');
  assert.equal(seen[2]!.modelTurn, undefined);
  assert.equal(seen[2]!.outputTranscription, undefined);
  assert.equal(seen[3]!.turnComplete, true);

  // A generation that follows a tool call belongs to the same reply: never dropped.
  (session.handleToolCall as (t?: unknown) => void)({});
  session.startNewGeneration();
  say('Looks are up!');
  assert.deepEqual(seen[4]!.outputTranscription, { text: 'Looks are up!' });
});
