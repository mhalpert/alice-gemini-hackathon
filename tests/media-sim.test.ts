import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { callSimMedia, isMediaSimulated, setCallSimMedia, simulateScene } from '../src/media/sim.ts';

test('a media request is simulated only when it asks for that kind', () => {
  assert.equal(isMediaSimulated('tryon', null), false);
  assert.equal(isMediaSimulated('tryon', []), false);
  assert.equal(isMediaSimulated('tryon', ['tryon', 'scene']), true);
  assert.equal(isMediaSimulated('video', ['tryon']), false);
});

test('simulateScene writes a labelled copy of the studio still without any model call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alice-sim-'));
  const prev = process.env.ALICE_TRYON_DIR;
  process.env.ALICE_TRYON_DIR = dir;
  try {
    const studio = path.join(dir, 'studio.jpg');
    await sharp({ create: { width: 300, height: 400, channels: 3, background: '#888' } }).jpeg().toFile(studio);
    const res = await simulateScene({ path: studio }, 'beach wedding');
    assert.ok(res, 'returns a render');
    assert.ok(fs.existsSync(res.path));
    const meta = await sharp(res.path).metadata();
    assert.equal(meta.width, 768);
    assert.equal(meta.height, 1024);
  } finally {
    if (prev === undefined) delete process.env.ALICE_TRYON_DIR;
    else process.env.ALICE_TRYON_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-call simulation: internal testing fakes everything, otherwise nothing', () => {
  setCallSimMedia('all');
  assert.deepEqual(callSimMedia().sort(), ['scene', 'tryon', 'video']);
  setCallSimMedia('none');
  assert.deepEqual(callSimMedia(), []);
});
