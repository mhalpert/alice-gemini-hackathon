// Refreshes store stock in the outfit library (src/library/sets.json) ahead of time, so live calls
// rarely have to swap sold-out pieces while the shopper waits. Uses the same stock lookup and
// sold-out swap that a call uses. A swap may rename the look to fit the new piece; its quality
// grade (grades.json) moves to the new name. A replacement already used by another look in the same
// set is skipped, so looks stay distinct. Cost: store lookups are free; a swap may make one call to
// the cheap fast model to rewrite the look's name and story.
//
// Usage: node --env-file-if-exists=.env.local src/library/refresh.ts [--dry-run] [--only key1,key2] [--limit N]
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Brief, Item, Outfit, Piece } from '../types.ts';
import type { LibraryFile, LibrarySet, LookupEntry } from './index.ts';

export interface RefreshDeps {
  lookup: (ids: string[]) => Promise<Map<string, LookupEntry>>;
  swap: (outfit: Outfit, slot: string, request: string, brief: Brief) => Promise<{ outfit: Outfit; piece: Piece; note?: string }>;
  log?: (line: string) => void;
}

export interface RefreshReport {
  /** Looks renamed by a swap, by position in the set: `${key}|${gender}` → [{ index, from, to }]. */
  renames: Map<string, Array<{ index: number; from: string; to: string }>>;
  sets: number;
  pieces: number;
  soldOut: number;
  swapped: number;
  notSwapped: number;
  pricesUpdated: number;
  failures: string[];
}

const NOT_SWAPPED_RE = /nothing was swapped|\bkept\b|no .+ in stock/i;
const round2 = (n: number) => Math.round(n * 100) / 100;

function entryFor(stock: Map<string, LookupEntry>, item: Item): LookupEntry | undefined {
  if (item.variant_id) {
    const v = stock.get(item.variant_id);
    if (v) return v;
  }
  return undefined;
}

function livePrice(entry: LookupEntry): number | null {
  const p = entry.price ?? entry.item?.price ?? null;
  return typeof p === 'number' && Number.isFinite(p) && p > 0 ? p : null;
}

/** Re-checks every piece in the given sets, updating prices and swapping sold-out pieces in place. */
export async function refreshSets(sets: LibrarySet[], deps: RefreshDeps): Promise<RefreshReport> {
  const log = deps.log ?? (() => {});
  const report: RefreshReport = { renames: new Map(), sets: 0, pieces: 0, soldOut: 0, swapped: 0, notSwapped: 0, pricesUpdated: 0, failures: [] };

  for (const set of sets) {
    report.sets += 1;
    const ids = new Set<string>();
    for (const o of set.outfits) for (const p of o.pieces) {
      const id = p.item.variant_id || p.item.id;
      if (id) ids.add(id);
    }
    let stock: Map<string, LookupEntry>;
    try {
      stock = await deps.lookup([...ids]);
    } catch (err) {
      report.failures.push(`${set.gender}:${set.key}: stock lookup failed (${(err as Error)?.message ?? err})`);
      continue;
    }
    const brief: Brief = { gender: set.gender, occasion: set.occasion, budget_usd: set.budget_usd };

    for (let i = 0; i < set.outfits.length; i++) {
      let outfit = set.outfits[i];
      const name = outfit.name;
      const usedElsewhere = (variantId: string | undefined) =>
        Boolean(variantId) &&
        set.outfits.some((o, j) => j !== i && o.pieces.some((p) => p.item.variant_id === variantId));
      const soldOut: Piece[] = [];
      for (const piece of outfit.pieces) {
        report.pieces += 1;
        const entry = entryFor(stock, piece.item);
        if (entry?.available) {
          const price = livePrice(entry);
          if (price !== null && price !== piece.item.price) {
            piece.item.price = price;
            report.pricesUpdated += 1;
          }
        } else {
          soldOut.push(piece);
        }
      }
      for (const piece of soldOut) {
        report.soldOut += 1;
        try {
          const res = await deps.swap(outfit, piece.slot, 'similar', brief);
          const same = res.piece?.item?.variant_id === piece.item.variant_id && res.piece?.item?.id === piece.item.id;
          if (same || (res.note && NOT_SWAPPED_RE.test(res.note))) {
            report.notSwapped += 1;
            log(`  ${set.gender}:${set.key} "${name}": no replacement for sold-out ${piece.slot}`);
            continue;
          }
          if (usedElsewhere(res.piece?.item?.variant_id)) {
            report.notSwapped += 1;
            log(`  ${set.gender}:${set.key} "${name}": skipped ${res.piece.item.title} (already in another look)`);
            continue;
          }
          outfit = res.outfit;
          report.swapped += 1;
          log(`  ${set.gender}:${set.key} "${name}": ${piece.slot} → ${res.piece.item.title}${outfit.name !== name ? ` (now "${outfit.name}")` : ''}`);
        } catch (err) {
          report.notSwapped += 1;
          report.failures.push(`${set.gender}:${set.key} "${name}" ${piece.slot}: ${(err as Error)?.message ?? err}`);
        }
      }
      outfit.total = round2(outfit.pieces.reduce((s, p) => s + p.item.price, 0));
      set.outfits[i] = outfit;
      if (outfit.name !== name) {
        const k = `${set.key}|${set.gender}`;
        if (!report.renames.has(k)) report.renames.set(k, []);
        report.renames.get(k)!.push({ index: i, from: name, to: outfit.name });
      }
    }
  }
  return report;
}

function parseArgs(argv: string[]): { dryRun: boolean; only: Set<string> | null; limit: number | null } {
  const dryRun = argv.includes('--dry-run');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 && argv[onlyIdx + 1] ? new Set(argv[onlyIdx + 1].split(',').map((s) => s.trim())) : null;
  const limIdx = argv.indexOf('--limit');
  const limit = limIdx >= 0 && argv[limIdx + 1] ? Math.max(1, Number(argv[limIdx + 1]) || 1) : null;
  return { dryRun, only, limit };
}

export interface RefreshFileOptions {
  dryRun?: boolean;
  only?: Set<string> | null;
  limit?: number | null;
  log?: (line: string) => void;
}

/**
 * Refreshes the library file at `filePath` (and its grades.json alongside) in place: the same work
 * as the command line, for the server's own schedule (see schedule.ts).
 */
export async function refreshLibraryFile(filePath: string, opts: RefreshFileOptions = {}): Promise<RefreshReport> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const file = JSON.parse(readFileSync(filePath, 'utf8')) as LibraryFile & { stock_refreshed_at?: string };
  let targets = file.sets.filter((s) => !opts.only || opts.only.has(s.key) || opts.only.has(s.key.replace(/@.*/, '')));
  if (opts.limit) targets = targets.slice(0, opts.limit);

  const { lookup } = await import('../store/index.ts');
  const { swapLive } = await import('../brain/swap.ts');
  const t0 = Date.now();
  log(`[refresh] ${targets.length} of ${file.sets.length} sets${opts.dryRun ? ' (dry run: file not written)' : ''}`);
  const report = await refreshSets(targets, {
    lookup,
    swap: (outfit, slot, request, brief) => swapLive(outfit, slot, request, brief),
    log,
  });
  log(
    `[refresh] ${report.pieces} pieces checked, ${report.soldOut} sold out, ${report.swapped} swapped, ` +
      `${report.notSwapped} not swapped, ${report.pricesUpdated} prices updated, ${Math.round((Date.now() - t0) / 1000)}s`,
  );
  for (const f of report.failures.slice(0, 20)) log(`[refresh] failure: ${f}`);
  if (opts.dryRun) return report;

  file.stock_refreshed_at = new Date().toISOString();
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file)}\n`, 'utf8');
  renameSync(tmp, filePath);
  log(`[refresh] wrote ${filePath}`);

  // Move quality grades to renamed looks so they keep being served.
  const gradesPath = path.join(path.dirname(filePath), 'grades.json');
  try {
    const grades = JSON.parse(readFileSync(gradesPath, 'utf8')) as { grades?: Record<string, { outfits: Array<{ name: string }> }> };
    const table = grades.grades ?? (grades as unknown as Record<string, { outfits: Array<{ name: string }> }>);
    let moved = 0;
    for (const [k, list] of report.renames) {
      const entry = table[k];
      if (!entry) continue;
      for (const { index, from, to } of list) {
        // Grades are stored in the set's look order; fall back to the first unrenamed match by name.
        const og =
          entry.outfits[index]?.name === from
            ? entry.outfits[index]
            : entry.outfits.find((o, j) => o.name === from && !list.some((r) => r.index === j && r.to === o.name));
        if (og) {
          og.name = to;
          moved += 1;
        }
      }
    }
    const gtmp = `${gradesPath}.${process.pid}.tmp`;
    writeFileSync(gtmp, `${JSON.stringify(grades, null, 2)}\n`, 'utf8');
    renameSync(gtmp, gradesPath);
    log(`[refresh] moved ${moved} grades to renamed looks in ${gradesPath}`);
  } catch (err) {
    log(`[refresh] grades not updated: ${(err as Error)?.message ?? err}`);
  }
  return report;
}

async function main(): Promise<void> {
  const { dryRun, only, limit } = parseArgs(process.argv.slice(2));
  const filePath = process.env.ALICE_LIBRARY_FILE?.trim()
    ? path.resolve(process.env.ALICE_LIBRARY_FILE)
    : path.resolve(import.meta.dirname, 'sets.json');
  await refreshLibraryFile(filePath, { dryRun, only, limit });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error('[refresh] failed:', err);
    process.exit(1);
  });
}
