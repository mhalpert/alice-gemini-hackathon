// Compares candidate grader models against the stored grades for a few library sets.
// usage: node --env-file=.env.local --env-file=.env.free scripts/trial/grader-cal.ts model1,model2 key|gender,...
import fs from 'node:fs';
import { critiqueAll } from '../../src/brain/critic.ts';
import type { Gender } from '../../src/types.ts';
const [models, keys] = [process.argv[2].split(','), process.argv[3].split(',')];
const sets = JSON.parse(fs.readFileSync('src/library/sets.json', 'utf8')).sets;
const grades = JSON.parse(fs.readFileSync('src/library/grades.json', 'utf8')).grades;
for (const model of models) {
  process.env.ALICE_MODEL_CRITIC = model;
  const diffs: number[] = [];
  let errors = 0;
  let firstError = '';
  const rows: string[] = [];
  const t0 = Date.now();
  for (const k of keys) {
    const [key, gender] = k.split('|') as [string, Gender];
    const set = sets.find((s: { key: string; gender: string }) => s.key === key && s.gender === gender);
    const ref = grades[k].outfits as Array<{ name: string; score: number }>;
    const crits = await critiqueAll(set.outfits, { gender, occasion: set.occasion, budget_usd: set.budget_usd }, { timeoutMs: 60000, retries: 5 });
    const scores = set.outfits.map((o: { name: string }, i: number) => {
      const c = crits[i] as { score?: number; error?: string } | undefined;
      if (!c || typeof c.score !== 'number' || c.error) { errors++; if (c?.error && !firstError) firstError = c.error.slice(0, 140); return 'err'; }
      const r = ref.find((x) => x.name === o.name);
      if (r) diffs.push(c.score - r.score);
      return c.score;
    });
    rows.push(`${k}: strong ${ref.map((r) => r.score).join(',')} | ${scores.join(',')}`);
  }
  const mean = diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : NaN;
  const far = diffs.filter((d) => Math.abs(d) >= 3).length;
  console.log(`\n== ${model}: ${Math.round((Date.now() - t0) / 1000)}s, failed ${errors} of 15, mean diff ${mean.toFixed(2)}, off by 3+: ${far} of ${diffs.length}${firstError ? `\n   first failure: ${firstError}` : ''}`);
  for (const r of rows) console.log('   ' + r);
}
