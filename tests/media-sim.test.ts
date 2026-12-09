import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { callSimMedia, isMediaSimulated, setCallSimMedia, simulatedMediaKinds, simulateScene } from '../src/media/sim.ts';

test('ALICE_SIM_MEDIA parsing: off by default, "all", and comma lists', () => {
  assert.equal(simulatedMediaKinds({}).size, 0);
  assert.equal(simulatedMediaKinds({ ALICE_SIM_MEDIA: 'off' }).size, 0);
  assert.deepEqual([...simulatedMediaKinds({ ALICE_SIM_MEDIA: 'all' })].sort(), ['scene', 'tryon', 'video']);
  assert.deepEqual([...simulatedMediaKinds({ ALICE_SIM_MEDIA: 'video, scene, bogus' })].sort(), ['scene', 'video']);
  assert.equal(isMediaSimulated('tryon', { ALICE_SIM_MEDIA: 'video' }), false);
  assert.equal(isMediaSimulated('video', { ALICE_SIM_MEDIA: 'video' }), true);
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

test('per-call simulation: internal testing fakes everything, and a request can ask for it', () => {
  setCallSimMedia('all');
  assert.deepEqual(callSimMedia({}).sort(), ['scene', 'tryon', 'video']);
  setCallSimMedia('none');
  assert.deepEqual(callSimMedia({}), []);
  assert.deepEqual(callSimMedia({ ALICE_SIM_MEDIA: 'video' }), ['video']);
  assert.equal(isMediaSimulated('tryon', {}, ['tryon', 'scene']), true);
  assert.equal(isMediaSimulated('video', {}, ['tryon']), false);
  assert.equal(isMediaSimulated('video', {}, null), false);
});
