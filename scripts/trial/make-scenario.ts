// Trial only: builds extra shopper recordings for the "jumping the gun" tests.
// usage: node --env-file=<.env.local> scripts/trial/make-scenario.ts <name>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { GoogleGenAI } from '@google/genai';
import { buildPcmWav } from '../harness/make-media.ts';

type Line = { gap: number; text: string };
const SCENARIOS: Record<string, Line[]> = {
  // Pauses in the middle of sentences, sizes one at a time, then a change of mind.
  hesitant: [
    { gap: 12, text: "Hi Alice, I'm Sam." },
    { gap: 13, text: "I'm shopping for, um," },
    { gap: 1.8, text: 'menswear. It is for a rooftop birthday dinner' },
    { gap: 1.6, text: 'this Saturday in New York.' },
    { gap: 2.5, text: 'Oh, and my budget is three hundred dollars.' },
    { gap: 45, text: 'Hmm, I think,' },
    { gap: 1.7, text: 'the second one.' },
    { gap: 28, text: 'Can you show me' },
    { gap: 1.5, text: 'what it looks like on me?' },
    { gap: 45, text: "Okay. I'm a large in tops." },
    { gap: 6, text: 'Thirty four waist.' },
    { gap: 6, text: 'And size eleven shoes.' },
    { gap: 3, text: 'Go ahead and bag it.' },
    { gap: 22, text: 'Actually, wait,' },
    { gap: 1.5, text: 'make the shoes a ten and a half.' },
    { gap: 25, text: "That's it, thanks Alice." },
  ],
};
// Modelled on Mike's live call of 2026-12-08: name, a long quiet stretch, occasion and budget as
// two separate sentences, then 40 s of silence while "considering" the looks before choosing.
SCENARIOS.consider = [
  { gap: 10, text: 'My name is Sam.' },
  { gap: 34, text: "I'm looking for an occasion. I have a wedding on a beach." },
  { gap: 2.7, text: 'My budget is five hundred dollars.' },
  { gap: 40, text: 'I like the second one.' },
  { gap: 14, text: 'Okay.' },
];
const name = process.argv[2] ?? 'hesitant';
const LINES = SCENARIOS[name]!;
const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_API_KEY, httpOptions: { apiVersion: 'v1beta' } });
const RATE = 24_000;
const segs: Buffer[] = [];
const timeline: { start: number; end: number; text: string }[] = [];
let t = 0;
for (const line of LINES) {
  segs.push(Buffer.alloc(Math.round(line.gap * RATE) * 2));
  t += line.gap;
  let pcm = Buffer.alloc(0);
  for (let attempt = 0; attempt < 4 && pcm.length === 0; attempt++) {
    try {
      const r = await ai.models.generateContent({
        model: 'gemini-3.8-flash-tts',
        contents: [{ role: 'user', parts: [{ text: line.text }] }],
        config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } },
      });
      const parts = r.candidates?.[0]?.content?.parts ?? [];
      pcm = Buffer.concat(parts.filter((p) => p.inlineData?.data).map((p) => Buffer.from(p.inlineData!.data!, 'base64')));
    } catch (e) {
      console.log('retry', String(e).slice(0, 120));
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
  // Trim leading/trailing silence so the gaps in the script are the real gaps.
  {
    const n = pcm.length / 2;
    const loud = (i: number) => Math.abs(pcm.readInt16LE(i * 2)) > 500;
    let a = 0;
    let b = n - 1;
    while (a < n && !loud(a)) a++;
    while (b > a && !loud(b)) b--;
    a = Math.max(0, a - RATE * 0.05);
    b = Math.min(n - 1, b + RATE * 0.08);
    pcm = pcm.subarray(Math.floor(a) * 2, Math.floor(b) * 2);
  }
  if (!pcm.length) throw new Error(`no audio for "${line.text}"`);
  const dur = pcm.length / 2 / RATE;
  timeline.push({ start: +t.toFixed(2), end: +(t + dur).toFixed(2), text: line.text });
  console.log(`${t.toFixed(1)}s–${(t + dur).toFixed(1)}s "${line.text}"`);
  t += dur;
  segs.push(pcm);
}
segs.push(Buffer.alloc(RATE * 2 * 2));
const raw = `data/scen/${name}.raw.wav`;
fs.writeFileSync(raw, buildPcmWav(Buffer.concat(segs), RATE, 1));
const out = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', '-map_metadata', '-1', '-fflags', '+bitexact', `data/scen/${name}.wav`]);
fs.rmSync(raw);
fs.writeFileSync(`data/scen/${name}.json`, JSON.stringify(timeline, null, 1));
console.log('ffmpeg', out.status, String(out.stderr));
