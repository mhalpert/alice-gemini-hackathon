// Which media to fake (no sharp or model imports, so the agent process can use it too).
// See sim.ts for the stand-ins themselves.
//
// ALICE_SIM_MEDIA=all            simulate try-on, scene and video
// ALICE_SIM_MEDIA=video,scene    simulate only those (comma list of tryon | scene | video)
// unset / empty                  real generation (production default)
export type SimMediaKind = 'tryon' | 'scene' | 'video';

const SIM_KINDS: readonly SimMediaKind[] = ['tryon', 'scene', 'video'];

export function simulatedMediaKinds(env: NodeJS.ProcessEnv = process.env): Set<SimMediaKind> {
  const raw = (env.ALICE_SIM_MEDIA ?? '').trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'off' || raw === 'none') return new Set();
  if (raw === 'all' || raw === '1' || raw === 'on') return new Set(SIM_KINDS);
  return new Set(
    raw
      .split(/[\s,]+/)
      .filter((k): k is SimMediaKind => (SIM_KINDS as readonly string[]).includes(k)),
  );
}

/**
 * True when this kind of media should be faked: by the ALICE_SIM_MEDIA env switch, or because
 * the request itself asked for it (`requested`, sent by the agent for an "internal testing" call).
 */
export function isMediaSimulated(
  kind: SimMediaKind,
  env: NodeJS.ProcessEnv = process.env,
  requested?: readonly string[] | null,
): boolean {
  return simulatedMediaKinds(env).has(kind) || (Array.isArray(requested) && requested.includes(kind));
}

// Per-call choice made in the agent process (one call per job process). Can only add
// simulation on top of the env switch, never turn real generation back on.
let callSimKinds: SimMediaKind[] = [];

export function setCallSimMedia(mode: 'all' | 'none'): void {
  callSimKinds = mode === 'all' ? [...SIM_KINDS] : [];
}

/** Kinds to fake for this call; sent along with each media request. */
export function callSimMedia(env: NodeJS.ProcessEnv = process.env): SimMediaKind[] {
  return [...new Set([...callSimKinds, ...simulatedMediaKinds(env)])];
}
