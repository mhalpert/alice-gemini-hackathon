// Which media to fake for the current call (no sharp or model imports, so the agent process can
// use it too). The call page's "Internal testing" switch is the only control: when ticked, the
// agent fakes try-on images, scenes and video for that call (see sim.ts for the stand-ins).
export type SimMediaKind = 'tryon' | 'scene' | 'video';

const SIM_KINDS: readonly SimMediaKind[] = ['tryon', 'scene', 'video'];

/** True when this media request asked for a stand-in instead of real generation. */
export function isMediaSimulated(kind: SimMediaKind, requested?: readonly string[] | null): boolean {
  return Array.isArray(requested) && requested.includes(kind);
}

// Per-call choice made in the agent process (one call per job process).
let callSimKinds: SimMediaKind[] = [];

export function setCallSimMedia(mode: 'all' | 'none'): void {
  callSimKinds = mode === 'all' ? [...SIM_KINDS] : [];
}

/** Kinds to fake for this call; sent along with each media request. */
export function callSimMedia(): SimMediaKind[] {
  return [...callSimKinds];
}
