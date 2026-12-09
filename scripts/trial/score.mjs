// usage: node score.mjs <wav> <logdir> <label>=<room>[,<room>...] ...
// Scores orchestration from call logs against the known shopper audio timeline.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const [wav, logdir, ...groups] = process.argv.slice(2);
const sd = spawnSync('ffmpeg', ['-hide_banner', '-i', wav, '-af', 'silencedetect=noise=-40dB:d=1.2', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
const starts = [...sd.matchAll(/silence_start: ([0-9.]+)/g)].map((m) => +m[1]);
const ends = [...sd.matchAll(/silence_end: ([0-9.]+)/g)].map((m) => +m[1]);
const dur = +spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav], { encoding: 'utf8' }).stdout;
// speech segments = gaps between silences
const segs = [];
for (let i = 0; i < ends.length; i++) segs.push([ends[i], starts[i + 1] ?? dur]);
let speech = segs.filter(([a, b]) => b - a > 0.3);
const tl = wav.replace(/\.wav$/, '.json');
if (fs.existsSync(tl)) speech = JSON.parse(fs.readFileSync(tl, 'utf8')).map((x) => [x.start, x.end]);
const CAL = process.env.CAL != null ? +process.env.CAL : null; // audio start minus shopper_joined, seconds

const CLAIM = /^(adding|added|bagged|bagging)\b|\b(is|are|it'?s|they'?re) (now )?in (your|the) bag\b/i;
const med = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const f = (x, d = 1) => (x == null ? '-' : x.toFixed(d));

function score(room) {
  const p = `${logdir}/${room}.jsonl`;
  if (!fs.existsSync(p)) return null;
  const rows = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const t0 = rows[0].ms;
  const ev = rows.map((r) => ({ ...r, s: (r.ms - t0) / 1000 }));
  const said = ev.filter((r) => r.ev === 'user_said');
  // align: transcript k cannot arrive before speech segment k ends
  let off = Infinity;
  said.forEach((u, k) => { if (speech[k]) off = Math.min(off, u.s - speech[k][1]); });
  // measured on calls with an exact mic-start stamp: the first transcript lands ~2.3s after the first line ends
  off = said[0] && speech[0] ? said[0].s - 2.3 - speech[0][1] : 0;
  let align = 'estimated';
  const joined = ev.find((r) => r.ev === 'shopper_joined');
  const asPath = `${logdir}/../harness/${room}/audio-start.json`;
  if (fs.existsSync(asPath) && JSON.parse(fs.readFileSync(asPath, 'utf8')).audioStartMs) {
    off = (JSON.parse(fs.readFileSync(asPath, 'utf8')).audioStartMs - Date.parse(rows[0].t)) / 1000 + t0 / 1000 * 0; align = 'exact';
  } else if (CAL != null && joined) { off = joined.s + CAL; align = 'calibrated'; }
  const cal = joined ? off - joined.s : null;
  const sp = speech.map(([a, b]) => [a + off, b + off]);
  const inSpeech = (s, pad = 0) => sp.findIndex(([a, b]) => s > a + pad && s < b - pad);
  // Alice speaking intervals
  const iv = []; let open = null;
  for (const r of ev) if (r.ev === 'agent_state') {
    if (r.state === 'speaking') open = r.s; else if (open != null) { iv.push([open, r.s]); open = null; }
  }
  const tools = ev.filter((r) => r.ev === 'tool_call');
  const errs = ev.filter((r) => /error/i.test(r.ev));
  // 1. Alice starts talking while the shopper is mid-sentence
  const talkOver = iv.filter(([a]) => inSpeech(a, 0.25) >= 0).length;
  // 2. tool fired before the shopper finished the sentence
  const earlyTools = tools.filter((t) => inSpeech(t.s, 0.25) >= 0).map((t) => t.name);
  // 2b. short mid-sentence pauses (<=3s): did Alice jump in with speech or a tool before the shopper went on?
  const pauses = sp.slice(0, -1).map(([, b], i) => [b, sp[i + 1][0]]).filter(([a, b]) => b - a <= 3.2);
  const pauseTalk = pauses.filter(([a, b]) => iv.some(([x]) => x >= a && x < b)).length;
  const pauseTools = tools.filter((t) => pauses.some(([a, b]) => t.s >= a && t.s < b)).map((t) => t.name);
  const realEnds = sp.filter(([, b], i) => !sp[i + 1] || sp[i + 1][0] - b > 3.2);
  // 3. response gap: shopper stops -> Alice's next word (or tool call)
  const gaps = realEnds.map(([, b]) => {
    const nx = iv.find(([a, e]) => e > b + 0.1);
    return nx ? Math.max(0, nx[0] - b) : null;
  }).filter((x) => x != null);
  // 4. claims an action with no tool call near it
  const claims = ev.filter((r) => r.ev === 'alice_said' && CLAIM.test(r.text || ''))
    .filter((r) => !tools.some((t) => /add_to_bag|remove_from_bag/.test(t.name) && Math.abs(t.s - r.s) < 12)
      && !ev.some((x) => x.ev === 'tool_result' && x.name === 'add_to_bag' && r.s - x.s > 0 && r.s - x.s < 25));
  const bag = tools.filter((t) => t.name === 'add_to_bag');
  const interrupted = ev.filter((r) => r.ev === 'alice_said' && r.interrupted).length;
  // 5. long silences while nobody is talking (>4s outside tool waits is approximated as any >6s hole after shopper speech)
  const ttft = ev.filter((r) => r.ev === 'metrics' && r.metrics?.ttftMs > 0).map((r) => r.metrics.ttftMs / 1000);
  return {
    room, align, off, cal, model: ev.find((r) => r.ev === 'session_started')?.model, heard: `${said.length}/${speech.length}`,
    tools: tools.map((t) => t.name), bag: bag.length, bagArgs: bag.map((b) => JSON.stringify(b.args)).join(' | '),
    talkOver, earlyTools, pauses: pauses.length, pauseTalk, pauseTools, gapMed: med(gaps), gapMax: gaps.length ? Math.max(...gaps) : null, slowGaps: gaps.filter((g) => g > 3).length,
    falseClaims: claims.map((c) => c.text), nudges: ev.filter((r) => r.ev === 'dead_air_nudge').length,
    interrupted, ttftMed: med(ttft), errors: errs.map((e) => e.ev), lines: ev.filter((r) => r.ev === 'alice_said').length,
    closed: ev.find((r) => r.ev === 'session_close')?.reason,
  };
}

for (const g of groups) {
  const [label, list] = g.split('=');
  console.log(`\n## ${label}`);
  for (const room of list.split(',').filter(Boolean)) {
    const r = score(room);
    if (!r) { console.log(`  ${room}: no log`); continue; }
    console.log(`  ${r.room} ${r.model} [${r.align} ${r.off.toFixed(2)} cal ${r.cal?.toFixed(2)}] heard ${r.heard} | tools ${r.tools.length} (${[...new Set(r.tools)].join(',')}) | bag calls ${r.bag}`);
    console.log(`    jumped in at pause ${r.pauseTalk}/${r.pauses} (tools at pause: ${r.pauseTools.join(',') || 0}) | talk-over starts ${r.talkOver} | early tools ${r.earlyTools.join(',') || 0} | cut-off lines ${r.interrupted} | nudges ${r.nudges}`);
    console.log(`    reply gap median ${f(r.gapMed)}s max ${f(r.gapMax)}s, >3s: ${r.slowGaps} | model first-audio median ${f(r.ttftMed, 2)}s | errors ${r.errors.join(',') || 0} | close ${r.closed}`);
    if (r.falseClaims.length) console.log(`    UNBACKED CLAIMS: ${r.falseClaims.join(' / ')}`);
    if (r.bagArgs) console.log(`    bag: ${r.bagArgs.slice(0, 300)}`);
  }
}
