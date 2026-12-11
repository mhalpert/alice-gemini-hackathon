import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRefreshDue, libraryRefreshDays, prepareWritableLibrary, startLibraryRefreshSchedule } from '../src/library/schedule.ts';

const DAY = 24 * 60 * 60 * 1000;
// 2026-12-12 09:00 UTC = 04:00 in New York (EST).
const FOUR_AM_NY = Date.parse('2026-12-12T09:00:00Z');

function tmpLibrary(builtAt: string, refreshedAt?: string) {
  const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-lib-src-'));
  fs.writeFileSync(path.join(bundled, 'sets.json'), JSON.stringify({ version: 1, built_at: builtAt, ...(refreshedAt ? { stock_refreshed_at: refreshedAt } : {}), sets: [] }));
  fs.writeFileSync(path.join(bundled, 'grades.json'), JSON.stringify({ version: 1, grades: {} }));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-lib-work-'));
  return { bundled, work };
}

test('refresh days: 3 in production by default, off locally, overridable', () => {
  assert.equal(libraryRefreshDays({ NODE_ENV: 'production' }), 3);
  assert.equal(libraryRefreshDays({}), 0);
  assert.equal(libraryRefreshDays({ NODE_ENV: 'production', ALICE_LIBRARY_REFRESH_DAYS: '0' }), 0);
  assert.equal(libraryRefreshDays({ ALICE_LIBRARY_REFRESH_DAYS: '5' }), 5);
});

test('due only after the interval and at about 4 am New York time', () => {
  assert.equal(isRefreshDue(FOUR_AM_NY - 3 * DAY, FOUR_AM_NY, 3), true);
  assert.equal(isRefreshDue(FOUR_AM_NY - 1 * DAY, FOUR_AM_NY, 3), false, 'too soon');
  assert.equal(isRefreshDue(0, FOUR_AM_NY + 3 * 60 * 60 * 1000, 3), false, '7 am is not the slot');
  assert.equal(isRefreshDue(0, FOUR_AM_NY, 3), true, 'never refreshed: next 4 am');
});

test('working copy: seeded from the app, kept when fresher, replaced by a newer deploy', () => {
  const { bundled, work } = tmpLibrary('2026-11-21T00:00:00Z');
  const env: NodeJS.ProcessEnv = { ALICE_LIBRARY_DIR: work };
  const file = prepareWritableLibrary(env, () => {}, bundled);
  assert.equal(file, path.join(work, 'sets.json'));
  assert.equal(env.ALICE_LIBRARY_FILE, file);
  assert.ok(fs.existsSync(path.join(work, 'grades.json')));

  // A refresh made the working copy newer: a restart keeps it.
  fs.writeFileSync(file!, JSON.stringify({ version: 1, built_at: '2026-11-21T00:00:00Z', stock_refreshed_at: '2026-12-10T00:00:00Z', sets: [] }));
  prepareWritableLibrary({ ALICE_LIBRARY_DIR: work }, () => {}, bundled);
  assert.match(fs.readFileSync(file!, 'utf8'), /2026-12-10/);

  // A deploy ships a library built later than that refresh: it wins.
  fs.writeFileSync(path.join(bundled, 'sets.json'), JSON.stringify({ version: 1, built_at: '2026-12-20T00:00:00Z', sets: [] }));
  prepareWritableLibrary({ ALICE_LIBRARY_DIR: work }, () => {}, bundled);
  assert.match(fs.readFileSync(file!, 'utf8'), /2026-12-20/);

  // Set by hand: left alone.
  assert.equal(prepareWritableLibrary({ ALICE_LIBRARY_FILE: '/x/sets.json' }, () => {}, bundled), null);
});

test('schedule runs the refresh when due, reloads, and never overlaps', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-lib-sched-'));
  const env: NodeJS.ProcessEnv = { ALICE_LIBRARY_REFRESH_DAYS: '3', ALICE_LIBRARY_DIR: work };
  let refreshes = 0;
  let reloads = 0;
  const sched = startLibraryRefreshSchedule({
    env,
    log: () => {},
    now: () => FOUR_AM_NY + 10 * DAY, // well past the 3-day interval since the bundled copy was refreshed
    setIntervalFn: () => ({}),
    clearIntervalFn: () => {},
    refresh: async () => {
      refreshes += 1;
      await new Promise((r) => setTimeout(r, 20));
    },
    reload: () => {
      reloads += 1;
    },
  });
  const [a, b] = await Promise.all([sched.checkNow(), sched.checkNow()]);
  assert.deepEqual([a, b].sort(), [false, true]);
  assert.equal(refreshes, 1);
  assert.equal(reloads, 1);
  sched.stop();
});
