// Simulated media for "Internal testing" calls: stand-ins for the paid try-on image, scene image
// and video generation, built locally from images we already have. Nothing here calls a Google
// model. Whether a request is simulated is decided per call (simflags.ts).
import fs from 'node:fs';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import type { Outfit } from '../types.ts';
import { buildContactSheet } from './inspect.ts';
import {
  newTryonId,
  publicUrl,
  sceneFileName,
  tryonDir,
  tryonFileName,
  videoFileName,
  type TryOnCheck,
  type TryOnExtraRender,
} from './pure.ts';
import { fetchImageBuffer, writeFileAtomic } from './shots.ts';

export { callSimMedia, isMediaSimulated, setCallSimMedia, type SimMediaKind } from './simflags.ts';

/** Short pause so the page and Alice see the same "rendering → ready" sequence as real calls. */
const SIM_DELAY_MS = 1_500;
// ALICE_SIM_REAL_TIMES=1: simulated media takes as long as the real thing usually does.
const REAL_TIMES = process.env.ALICE_SIM_REAL_TIMES === '1';
const STUDIO_MS = REAL_TIMES ? 18_700 : SIM_DELAY_MS;
const SCENE_MS = REAL_TIMES ? 14_500 : SIM_DELAY_MS;
const VIDEO_MS = REAL_TIMES ? 28_800 : SIM_DELAY_MS * 2;
const SIM_PIECE_FETCH_MS = 3_000;
const W = 768;
const H = 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function banner(text: string, width: number): Buffer {
  const safe = text.replace(/[<>&]/g, '');
  return Buffer.from(
    `<svg width="${width}" height="56" xmlns="http://www.w3.org/2000/svg">` +
      `<rect width="100%" height="100%" fill="#1c1714" fill-opacity="0.82"/>` +
      `<text x="50%" y="36" font-family="Helvetica, Arial, sans-serif" font-size="22" letter-spacing="3" ` +
      `fill="#f6f1ea" text-anchor="middle">${safe}</text></svg>`,
  );
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Stand-in try-on still: the shopper's camera frame with the outfit pieces laid beside it. */
export async function simulateTryOn(
  personJpeg: Uint8Array | Buffer | null,
  outfit: Outfit,
): Promise<{ url: string; path: string; ms: number; id: string; check: TryOnCheck }> {
  const t0 = Date.now();
  const pieces = Array.isArray(outfit?.pieces) ? outfit.pieces : [];
  const pieceBufs = await Promise.all(
    pieces.map((p) =>
      p?.item?.image
        ? withTimeout(fetchImageBuffer(p.item.image, SIM_PIECE_FETCH_MS), SIM_PIECE_FETCH_MS + 500)
        : Promise.resolve(null),
    ),
  );
  const sheet = await buildContactSheet(pieceBufs.filter((b): b is Buffer => Boolean(b)));
  const sheetTile = await sharp(sheet).resize(W, Math.round(H * 0.42), { fit: 'contain', background: '#f3eee7' }).toBuffer();

  const layers: OverlayOptions[] = [];
  if (personJpeg && personJpeg.byteLength > 0) {
    const person = await sharp(Buffer.from(personJpeg))
      .rotate()
      .resize(W, Math.round(H * 0.58), { fit: 'cover', position: 'top' })
      .toBuffer()
      .catch(() => null);
    if (person) layers.push({ input: person, top: 0, left: 0 });
  }
  layers.push({ input: sheetTile, top: Math.round(H * 0.58), left: 0 });
  layers.push({ input: banner('SIMULATED TRY-ON', W), top: 0, left: 0 });

  const jpeg = await sharp({ create: { width: W, height: H, channels: 3, background: '#f3eee7' } })
    .composite(layers)
    .jpeg({ quality: 85 })
    .toBuffer();

  await sleep(STUDIO_MS);
  const id = newTryonId();
  const name = tryonFileName(id);
  const filePath = path.join(tryonDir(), name);
  await writeFileAtomic(filePath, jpeg);
  const ms = Date.now() - t0;
  console.log(`[media] simulated try-on ${id} look ${outfit?.number ?? '?'} in ${ms} ms (no model call)`);
  return {
    url: publicUrl(name),
    path: filePath,
    ms,
    id,
    check: {
      gate: null,
      inspector: null,
      path: 'pass',
      attempts: 1,
      passed: true,
      ms_gate: 0,
      ms_inspector: 0,
      ms_total: ms,
      shopper_photo: personJpeg && personJpeg.byteLength > 0 ? 'camera' : 'none',
    },
  };
}

/** Stand-in on-location shot: the studio still with a banner. */
export async function simulateScene(studio: { path: string }, setting: string): Promise<TryOnExtraRender | null> {
  const t0 = Date.now();
  if (!studio?.path) return null;
  try {
    const raw = await fs.promises.readFile(studio.path);
    const base = await sharp(raw).rotate().resize(W, H, { fit: 'cover', position: 'top' }).toBuffer();
    const label = `SIMULATED SCENE: ${setting}`.slice(0, 48).toUpperCase();
    const jpeg = await sharp(base)
      .composite([{ input: banner(label, W), top: H - 56, left: 0 }])
      .jpeg({ quality: 85 })
      .toBuffer();
    await sleep(SCENE_MS);
    const id = newTryonId();
    const name = sceneFileName(id);
    const filePath = path.join(tryonDir(), name);
    await writeFileAtomic(filePath, jpeg);
    return { url: publicUrl(name), path: filePath, ms: Date.now() - t0, id };
  } catch (err) {
    console.error('[media] simulated scene failed:', (err as Error)?.message ?? err);
    return null;
  }
}

/**
 * Stand-in video: a copy of the most recent real try-on video already on disk. With none on disk
 * there is no video beat (returns null), the same as a real video that failed.
 */
export async function simulateVideo(): Promise<TryOnExtraRender | null> {
  const t0 = Date.now();
  try {
    const dir = tryonDir();
    const candidates = (await fs.promises.readdir(dir)).filter((f) => /^video-.*\.mp4$/.test(f));
    if (candidates.length === 0) return null;
    const withTimes = await Promise.all(
      candidates.map(async (f) => ({ f, t: (await fs.promises.stat(path.join(dir, f))).mtimeMs })),
    );
    withTimes.sort((a, b) => b.t - a.t);
    const data = await fs.promises.readFile(path.join(dir, withTimes[0].f));
    await sleep(VIDEO_MS);
    const id = newTryonId();
    const name = videoFileName(id);
    const filePath = path.join(dir, name);
    await writeFileAtomic(filePath, data);
    return { url: publicUrl(name), path: filePath, ms: Date.now() - t0, id };
  } catch (err) {
    console.error('[media] simulated video failed:', (err as Error)?.message ?? err);
    return null;
  }
}
