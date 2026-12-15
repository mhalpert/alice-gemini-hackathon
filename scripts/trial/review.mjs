// Reviews call logs for what makes Alice sound wrong: repeats, cut-off words, leaks, long silences,
// and gate / guard events. usage: node scripts/trial/review.mjs [-v] <room|file> ...
import fs from 'node:fs';
const args = process.argv.slice(2);
const verbose = args[0] === '-v' && args.shift();
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const LEAK = /`|\bschema\b|\bargument\b|\berror message\b|\btool (?:call|result|output)\b|\bpersona\b|_[a-z]+\b|\boutput:|[Ѐ-ӿ]/i;
const GUARDS = ['spontaneous_turn_dropped', 'spontaneous_turn_blocked', 'spontaneous_turn_allowed', 'spontaneous_turn_allowed_late', 'replay_cut', 'speech_leak_cut', 'budget_gate', 'swap_gate', 'pick_gate', 'answer_gate', 'bag_claim_guard', 'walkthrough_question_retry', 'dead_air_nudge', 'result_nudge', 'session_error', 'tool_error', 'budget_ask', 'budget_gate_muted', 'replay_dropped', 'stale_work_dropped', 'result_delivered_early', 'silence_checkin', 'silence_checkin_waiting', 'stall_recovery', 'rebag_followup', 'held_followup', 'rack_followup'];
/** Share of the shorter line's words that the other line has too. */
const overlap = (a, b) => { const [x, y] = [new Set(a.split(' ')), new Set(b.split(' '))].sort((p, q) => p.size - q.size); return [...x].filter((w) => y.has(w)).length / x.size; };
const SILENCE_MS = 8000; // waiting on Alice
const QUIET_MS = 17000; // she made a statement and nobody spoke
for (const a of args) {
  const file = a.endsWith('.jsonl') ? a : `data/logs/${a}.jsonl`;
  const L = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const end = L.find((e) => e.ev === 'participant_left')?.ms ?? L.at(-1).ms;
  const flags = []; const counts = {}; const said = [];
  const waits = L.filter((e) => e.ev === 'reply_latency' && e.ms <= end).map((e) => Number(e.wait_ms)).sort((a, b) => a - b);
  let stoppedAt = null; let lastAlice = null; let lastActor = null;
  for (const e of L) {
    if (e.ms > end) break;
    if (GUARDS.includes(e.ev)) counts[e.ev] = (counts[e.ev] ?? 0) + 1;
    if (e.ev === 'agent_state' && e.state === 'listening') stoppedAt = e.ms;
    if (e.ev === 'user_said') { lastActor = 'user'; if (stoppedAt !== null) stoppedAt = e.ms; }
    if (e.ev === 'agent_state' && e.state === 'speaking') {
      // Silence only counts as Alice's when it was her move: the shopper spoke last, or she ended without a question.
      if (stoppedAt !== null && e.ms - stoppedAt > (lastActor === 'user' ? SILENCE_MS : QUIET_MS) && (lastActor === 'user' || !/\?\s*$/.test(lastAlice ?? '')))
        flags.push(`${(stoppedAt / 1000).toFixed(0)}s SILENCE ${((e.ms - stoppedAt) / 1000).toFixed(0)}s after "${(lastAlice ?? '').slice(-60)}"`);
      stoppedAt = null;
    }
    if (e.ev === 'alice_said') {
      const n = norm(e.text);
      if (e.interrupted) flags.push(`${(e.ms / 1000).toFixed(0)}s CUT "${e.text.trim().slice(0, 60)}"`);
      const prior = said.filter((p) => e.ms - p.ms < 60000).map((p) => p.n).join(' ');
      if (n.length >= 30 && (prior.includes(n) || said.some((p) => e.ms - p.ms < 60000 && p.n.length >= 30 && n.includes(p.n)))) flags.push(`${(e.ms / 1000).toFixed(0)}s REPEAT "${e.text.trim().slice(0, 80)}"`);
      const prev = said.at(-1);
      if (prev && lastActor === 'alice' && e.ms - prev.ms < 20000 && n.length >= 30 && prev.n.length >= 30 && overlap(n, prev.n) >= 0.6) flags.push(`${(e.ms / 1000).toFixed(0)}s SAID TWICE "${e.text.trim().slice(0, 80)}"`);
      if (LEAK.test(e.text)) flags.push(`${(e.ms / 1000).toFixed(0)}s LEAK? "${e.text.trim().slice(0, 140)}"`);
      said.push({ ms: e.ms, n }); lastAlice = e.text; lastActor = 'alice';
    }
    if (verbose && ['user_said', 'alice_said', 'tool_call', 'build_done', ...GUARDS].includes(e.ev))
      console.log((e.ms / 1000).toFixed(1).padStart(6), e.ev.padEnd(26), (e.ev === 'tool_call' ? `${e.name} ${JSON.stringify(e.args).slice(0, 90)}` : e.ev === 'build_done' ? `${e.source ?? ''} ${JSON.stringify(e.timing)}` : e.text ?? e.line ?? JSON.stringify(e.error ?? '').slice(0, 120)).slice(0, 230) + (e.interrupted ? ' [CUT]' : ''));
  }
  if (stoppedAt !== null && end - stoppedAt > QUIET_MS + 8000 && (lastActor === 'user' || !/\?\s*$/.test(lastAlice ?? ''))) flags.push(`${(stoppedAt / 1000).toFixed(0)}s SILENCE to the end (${((end - stoppedAt) / 1000).toFixed(0)}s)`);
  console.log(`== ${a} ${(end / 1000).toFixed(0)}s ${JSON.stringify(counts)}`);
  if (waits.length) console.log(`   answers after ${(waits[Math.floor(waits.length / 2)] / 1000).toFixed(1)}s (typical), ${(waits.at(-1) / 1000).toFixed(1)}s (slowest), ${waits.length} answers`);
  for (const f of flags) console.log('   ' + f);
  if (!flags.length) console.log('   clean');
}
