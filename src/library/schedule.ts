// Keeps the outfit library's store stock fresh on the production server: every few days (3 by
// default) at about 4 am New York time, re-check every piece and swap sold-out ones (refresh.ts),
// then reload the library without a restart.
//
// The library ships inside the app image (src/library/sets.json + grades.json). The server copies it
// to a writable folder and reads it from there:
//   ALICE_LIBRARY_DIR   folder for the working copy (default data/library). Mount an EasyPanel
//                       volume here so refreshes survive deploys; without one they last until the
//                       next deploy, when the image copy takes over again.
//   ALICE_LIBRARY_REFRESH_DAYS   days between refreshes (default 3 in production, off elsewhere;
//                                0 turns it off).
// A deploy that ships a newer library than the working copy replaces it.
// ALICE_LIBRARY_FILE, if set, is used as is (no copy, no schedule).
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';

const BUNDLED_DIR = import.meta.dirname;
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const DEFAULT_DIR = path.join(REPO_ROOT, 'data', 'library');
const CHECK_EVERY_MS = 60 * 60 * 1000;
const REFRESH_HOUR_NY = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

type Log = (line: string) => void;

export function libraryRefreshDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ALICE_LIBRARY_REFRESH_DAYS?.trim();
  if (raw) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return env.NODE_ENV === 'production' ? 3 : 0;
}

/** Newest of built_at / stock_refreshed_at in a library file, in ms (0 if unreadable). */
export function libraryFreshness(filePath: string): number {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { built_at?: string; stock_refreshed_at?: string };
    const times = [parsed.built_at, parsed.stock_refreshed_at].map((t) => (t ? Date.parse(t) : 0)).filter(Number.isFinite);
    return Math.max(0, ...times);
  } catch {
    return 0;
  }
}

export function lastStockRefresh(filePath: string): number {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { stock_refreshed_at?: string };
    const t = parsed.stock_refreshed_at ? Date.parse(parsed.stock_refreshed_at) : 0;
    return Number.isFinite(t) ? t : 0;
  } catch {
    return 0;
  }
}

/**
 * Makes sure a writable working copy of the library exists and points ALICE_LIBRARY_FILE at it.
 * Returns its path, or null when ALICE_LIBRARY_FILE was already set by hand.
 */
export function prepareWritableLibrary(
  env: NodeJS.ProcessEnv = process.env,
  log: Log = () => {},
  bundledDir: string = BUNDLED_DIR,
): string | null {
  if (env.ALICE_LIBRARY_FILE?.trim()) return null;
  const dir = env.ALICE_LIBRARY_DIR?.trim() ? path.resolve(env.ALICE_LIBRARY_DIR) : DEFAULT_DIR;
  mkdirSync(dir, { recursive: true });
  const bundledSets = path.join(bundledDir, 'sets.json');
  const workingSets = path.join(dir, 'sets.json');
  const copyIn = (name: string) => {
    const tmp = path.join(dir, `${name}.${process.pid}.tmp`);
    copyFileSync(path.join(bundledDir, name), tmp);
    renameSync(tmp, path.join(dir, name));
  };
  if (!existsSync(workingSets) || libraryFreshness(bundledSets) > libraryFreshness(workingSets)) {
    copyIn('sets.json');
    copyIn('grades.json');
    log(`[library] working copy seeded from the app in ${dir}`);
  } else if (!existsSync(path.join(dir, 'grades.json'))) {
    copyIn('grades.json');
  }
  env.ALICE_LIBRARY_FILE = workingSets;
  return workingSets;
}

function newYorkHour(nowMs: number): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(nowMs));
  return Number(h);
}

/** Due when the last refresh is at least `days` old (minus an hour of slack) and it is ~4 am in New York. */
export function isRefreshDue(lastRefreshMs: number, nowMs: number, days: number): boolean {
  if (days <= 0) return false;
  if (nowMs - lastRefreshMs < days * DAY_MS - CHECK_EVERY_MS) return false;
  return newYorkHour(nowMs) === REFRESH_HOUR_NY;
}

export interface ScheduleOptions {
  env?: NodeJS.ProcessEnv;
  log?: Log;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => { unref?: () => void };
  clearIntervalFn?: (handle: unknown) => void;
  refresh?: (filePath: string, log: Log) => Promise<unknown>;
  reload?: () => Promise<void> | void;
}

export function startLibraryRefreshSchedule(opts: ScheduleOptions = {}): { stop(): void; checkNow(): Promise<boolean> } {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string) => console.log(line));
  const now = opts.now ?? Date.now;
  const days = libraryRefreshDays(env);
  const noop = { stop() {}, async checkNow() { return false; } };
  if (days <= 0) return noop;

  let filePath: string | null;
  try {
    filePath = prepareWritableLibrary(env, log);
  } catch (err) {
    log(`[library] refresh schedule off: could not prepare a working copy (${(err as Error)?.message ?? err})`);
    return noop;
  }
  if (!filePath) {
    log('[library] refresh schedule off: ALICE_LIBRARY_FILE is set by hand');
    return noop;
  }
  const target = filePath;
  let running = false;
  log(`[library] stock refresh every ${days} days at about ${REFRESH_HOUR_NY} am New York time (${target})`);

  const refresh =
    opts.refresh ??
    (async (file: string, l: Log) => {
      const { refreshLibraryFile } = await import('./refresh.ts');
      return refreshLibraryFile(file, { log: l });
    });
  const reload =
    opts.reload ??
    (async () => {
      const mod = await import('./index.ts');
      mod.reloadLibrary?.();
    });

  async function checkNow(): Promise<boolean> {
    if (running) return false;
    if (!isRefreshDue(lastStockRefresh(target), now(), days)) return false;
    running = true;
    try {
      log('[library] stock refresh starting');
      await refresh(target, log);
      await reload();
      log('[library] stock refresh done; library reloaded');
      return true;
    } catch (err) {
      log(`[library] stock refresh failed: ${(err as Error)?.message ?? err}`);
      return false;
    } finally {
      running = false;
    }
  }

  const setIntervalFn = opts.setIntervalFn ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const handle = setIntervalFn(() => {
    void checkNow();
  }, CHECK_EVERY_MS);
  handle.unref?.();
  return {
    stop() {
      (opts.clearIntervalFn ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>)))(handle);
    },
    checkNow,
  };
}
