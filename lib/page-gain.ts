interface PageEngine {
  gain: number;
  armed: boolean;
  ctx: AudioContext | null;
  node: GainNode | null;
  nodes: GainNode[];
  hooked: WeakSet<HTMLMediaElement>;
  blocked: WeakSet<HTMLMediaElement>;
  originals: WeakMap<HTMLMediaElement, number>;
  observer: MutationObserver | null;
  watched: WeakSet<Node>;
  patched: boolean;
  bound: boolean;
  gestureBound: boolean;
  primed: boolean;
  signalBound: boolean;
  selfWrites: WeakMap<HTMLMediaElement, number>;
  queue: Promise<unknown>;
  native: NativeConnect | null;
  onMedia: ((event: Event) => void) | null;
}

export const PAGE_GAIN_ATTR = 'data-vg-gain';
export const PAGE_GAIN_EVENT = 'vg-apply';

type HookResult = 'hooked' | 'attenuated' | 'missed' | 'idle' | 'pending';

interface PageHost extends Window {
  __vg?: PageEngine;
  __vgApply?: (gain: number) => Promise<boolean> | boolean;
}

type NativeConnect = (
  this: AudioNode,
  destination: AudioNode | AudioParam,
  output?: number,
  input?: number,
) => AudioNode;

function engine(): PageEngine {
  const host = window as PageHost;
  if (!host.__vg) {
    host.__vg = {
      gain: 1,
      armed: false,
      ctx: null,
      node: null,
      nodes: [],
      hooked: new WeakSet(),
      blocked: new WeakSet(),
      originals: new WeakMap(),
      observer: null,
      watched: new WeakSet(),
      patched: false,
      bound: false,
      gestureBound: false,
      primed: false,
      signalBound: false,
      selfWrites: new WeakMap(),
      queue: Promise.resolve(),
      native: null,
      onMedia: null,
    };
  }
  return host.__vg;
}

function audioCtor(): typeof AudioContext | undefined {
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

function connectNative(state: PageEngine, node: AudioNode, destination: AudioNode): void {
  if (state.native) {
    state.native.call(node, destination);
    return;
  }
  node.connect(destination);
}

function writeGain(node: GainNode, value: number): void {
  const now = node.context.currentTime;
  node.gain.cancelScheduledValues(now);
  if (value === 0) {
    node.gain.setValueAtTime(0, now);
    return;
  }
  node.gain.setTargetAtTime(value, now, 0.015);
}

/** Writes `el.volume` while recording the value, so the volumechange watcher ignores our writes. */
function writeVolume(state: PageEngine, el: HTMLMediaElement, value: number): void {
  state.selfWrites.set(el, value);
  el.volume = value;
}

function mediaSource(el: HTMLMediaElement): string {
  return el.currentSrc || el.src || '';
}

function isPlaying(el: HTMLMediaElement): boolean {
  return !el.paused && !el.ended && el.readyState > 0;
}

function canHook(el: HTMLMediaElement): boolean {
  const withKeys = el as HTMLMediaElement & { mediaKeys?: MediaKeys | null };
  if (withKeys.mediaKeys) return false;
  const src = mediaSource(el);
  if (!src) return false;
  if (src.startsWith('blob:') || src.startsWith('mediasource:')) return true;
  try {
    if (new URL(src, location.href).origin === location.origin) return true;
  } catch {
    return false;
  }
  return el.crossOrigin === 'anonymous' || el.crossOrigin === 'use-credentials';
}

function attenuate(state: PageEngine, el: HTMLMediaElement): boolean {
  if (state.hooked.has(el)) return false;
  if (!state.originals.has(el)) state.originals.set(el, el.volume);
  const base = state.originals.get(el) ?? 1;
  if (state.gain >= 1) {
    writeVolume(state, el, base);
    return false;
  }
  writeVolume(state, el, Math.max(0, Math.min(1, base * state.gain)));
  return true;
}

/** Re-applies attenuation when the page itself overwrites `el.volume` (YouTube does this). */
function onVolumeChange(state: PageEngine, event: Event): void {
  if (state.gain >= 1) return;
  const el = event.target;
  if (!(el instanceof HTMLMediaElement)) return;
  if (state.hooked.has(el)) return;
  const written = state.selfWrites.get(el);
  if (written !== undefined && Math.abs(written - el.volume) < 1e-6) return;
  // The page chose a new base level (for example the player slider); scale that instead
  // of the first volume we happened to see. Our own writes were filtered above, so this
  // cannot loop.
  state.originals.set(el, el.volume);
  attenuate(state, el);
}

/**
 * Creates the page graph when missing. The context may start suspended; callers decide
 * whether they can wait for it to run.
 */
function ensureGraph(state: PageEngine): AudioContext | null {
  const Ctor = audioCtor();
  if (!Ctor) return null;
  if (!state.ctx) {
    const ctx = new Ctor();
    const node = ctx.createGain();
    node.gain.value = state.gain;
    connectNative(state, node, ctx.destination);
    state.ctx = ctx;
    state.node = node;
    state.nodes.push(node);
  } else if (!state.node) {
    const node = state.ctx.createGain();
    node.gain.value = state.gain;
    connectNative(state, node, state.ctx.destination);
    state.node = node;
    state.nodes.push(node);
  }
  return state.ctx;
}

async function mediaGraph(state: PageEngine): Promise<GainNode | null> {
  const ctx = ensureGraph(state);
  if (!ctx || !state.node) return null;
  writeGain(state.node, state.gain);
  if (ctx.state !== 'running') {
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
    } catch {
      return null;
    }
  }
  return ctx.state === 'running' ? state.node : null;
}

function watchGesture(state: PageEngine): void {
  if (state.gestureBound) return;
  state.gestureBound = true;
  const onGesture = (): void => {
    if (state.ctx && state.ctx.state !== 'running') {
      void state.ctx.resume().catch(() => undefined);
    }
    void applyPageGain(state.gain).then(() => {
      if (state.gain === 1 || state.ctx?.state === 'running') {
        document.removeEventListener('pointerdown', onGesture, true);
        document.removeEventListener('keydown', onGesture, true);
        document.removeEventListener('click', onGesture, true);
        state.gestureBound = false;
      }
    });
  };
  document.addEventListener('pointerdown', onGesture, true);
  document.addEventListener('keydown', onGesture, true);
  document.addEventListener('click', onGesture, true);
}

async function hook(state: PageEngine, el: HTMLMediaElement): Promise<HookResult> {
  if (state.hooked.has(el)) return 'hooked';
  if (state.gain === 1) {
    if (state.originals.has(el)) {
      writeVolume(state, el, state.originals.get(el) ?? el.volume);
      state.originals.delete(el);
    }
    return 'idle';
  }
  const active = isPlaying(el) || Boolean(mediaSource(el));
  if (!active) return 'idle';
  if (state.blocked.has(el) || !canHook(el)) {
    if (attenuate(state, el)) return 'attenuated';
    return isPlaying(el) ? 'missed' : 'idle';
  }
  const node = await mediaGraph(state);
  if (!node || !state.ctx) {
    watchGesture(state);
    if (attenuate(state, el)) return 'attenuated';
    return isPlaying(el) ? 'pending' : 'idle';
  }
  try {
    const source = state.ctx.createMediaElementSource(el);
    source.connect(node);
    state.hooked.add(el);
    if (state.originals.has(el)) writeVolume(state, el, state.originals.get(el) ?? el.volume);
    return 'hooked';
  } catch {
    state.blocked.add(el);
    if (attenuate(state, el)) return 'attenuated';
    return isPlaying(el) ? 'missed' : 'idle';
  }
}

function attachMediaListeners(state: PageEngine, target: EventTarget): void {
  if (!state.onMedia) {
    state.onMedia = (event: Event): void => {
      if (event.target instanceof HTMLMediaElement) void hook(state, event.target);
    };
  }
  target.addEventListener('play', state.onMedia, true);
  target.addEventListener('playing', state.onMedia, true);
  target.addEventListener('loadedmetadata', state.onMedia, true);
}

function watch(state: PageEngine, root: Node): void {
  if (!state.observer || state.watched.has(root)) return;
  try {
    state.observer.observe(root, { childList: true, subtree: true });
    state.watched.add(root);
    if (root instanceof ShadowRoot) attachMediaListeners(state, root);
  } catch {
    return;
  }
}

function scan(state: PageEngine, root: ParentNode, pending: Promise<HookResult>[]): void {
  root.querySelectorAll('audio, video').forEach((node) => {
    pending.push(hook(state, node as HTMLMediaElement));
  });
  root.querySelectorAll('*').forEach((node) => {
    const shadow = (node as Element).shadowRoot;
    if (!shadow) return;
    watch(state, shadow);
    scan(state, shadow, pending);
  });
}

function bind(state: PageEngine): void {
  if (state.bound) return;
  state.bound = true;
  state.observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLMediaElement) void hook(state, node);
        else if (node instanceof HTMLElement) scan(state, node, []);
      }
    }
  });
  attachMediaListeners(state, document);
  document.addEventListener('volumechange', (event) => onVolumeChange(state, event), true);
  // At document_start `documentElement` can still be missing; observing `document` with
  // subtree covers the element as soon as the parser creates it.
  watch(state, document.documentElement ?? document);
}

function patchDestination(state: PageEngine): void {
  if (state.patched || typeof AudioNode === 'undefined') return;
  state.patched = true;
  const native = AudioNode.prototype.connect as NativeConnect;
  state.native = native;
  const gains = new WeakMap<BaseAudioContext, GainNode>();

  const gainFor = (ctx: BaseAudioContext): GainNode => {
    const existing = gains.get(ctx);
    if (existing) {
      writeGain(existing, state.gain);
      return existing;
    }
    const created = ctx.createGain();
    created.gain.value = state.gain;
    native.call(created, ctx.destination);
    gains.set(ctx, created);
    state.nodes.push(created);
    return created;
  };

  AudioNode.prototype.connect = function (
    this: AudioNode,
    destination: AudioNode | AudioParam,
    output?: number,
    input?: number,
  ): AudioNode {
    const rerouting = state.armed || import.meta.env.FIREFOX;
    if (rerouting && destination instanceof AudioNode && destination === this.context.destination) {
      const gain = gainFor(this.context);
      if (this !== gain) return native.call(this, gain, output, input);
    }
    return native.call(this, destination, output, input);
  };
}

/**
 * Chrome and Firefox both start an AudioContext suspended. Prime one on the first
 * pointer/key event so the already-created graph starts running, then re-apply the gain.
 */
function installPrimer(state: PageEngine): void {
  if (state.primed) return;
  state.primed = true;

  const onGesture = (): void => {
    if (state.gain === 1) return;
    const ctx = ensureGraph(state);
    if (!ctx) return;
    const resumed = ctx.state === 'running' ? Promise.resolve() : ctx.resume().catch(() => undefined);
    void resumed.then(() => {
      if (state.gain !== 1) void applyPageGain(state.gain);
    });
  };

  document.addEventListener('pointerdown', onGesture, true);
  document.addEventListener('keydown', onGesture, true);
}

/**
 * Creates/resumes the page graph as soon as a non-unity gain is applied. The navigation
 * user-activation window is short, so the context must be primed before media exists.
 */
async function primePageGain(state: PageEngine): Promise<void> {
  const ctx = ensureGraph(state);
  if (!ctx || !state.node) return;
  writeGain(state.node, state.gain);
  if (ctx.state === 'running') return;
  installPrimer(state);
  try {
    await Promise.race([
      ctx.resume(),
      new Promise<void>((resolve) => setTimeout(resolve, 150)),
    ]);
  } catch {
    // A suspended context is fine: the gesture primer retries, and attenuation still works.
  }
}

/**
 * Isolated world: shares the DOM only and never touches page audio itself. The MAIN-world
 * engine listens for the signal and applies the gain.
 */
export function publishPageGain(gain: number): void {
  if (!Number.isFinite(gain)) return;
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute(PAGE_GAIN_ATTR, String(gain));
  document.dispatchEvent(new Event(PAGE_GAIN_EVENT, { bubbles: true }));
}

/** One listener per engine: picks up gains published by the isolated content script. */
function bindSignal(state: PageEngine): void {
  if (state.signalBound) return;
  state.signalBound = true;

  const applyFromSignal = (): void => {
    const root = document.documentElement;
    if (!root) return;
    const raw = root.getAttribute(PAGE_GAIN_ATTR);
    if (raw == null || raw === '') return;
    const gain = Number(raw);
    if (!Number.isFinite(gain)) return;
    void applyPageGain(gain);
  };

  document.addEventListener(PAGE_GAIN_EVENT, applyFromSignal, true);
  // The isolated script may have published before this MAIN-world script ran.
  applyFromSignal();
}

/**
 * Installs the page-side engine. Safe to call more than once: the singleton state and all
 * bindings are guarded, so repeat calls only re-assert the exported apply hook.
 */
export function installPageEngine(): void {
  const state = engine();
  patchDestination(state);
  bind(state);
  bindSignal(state);
  (window as PageHost).__vgApply = applyPageGain;
  installPrimer(state);
}

/**
 * Applies gain in the page that runs this function. Safe to call again: later calls only
 * update the stored gain and attach elements that were not hooked yet. Calls are serialized
 * so overlapping background/signal applies cannot hook the same element twice.
 * Returns false only when audio is already playing and this call could not change it.
 */
export function applyPageGain(gain: number): Promise<boolean> {
  const next = Number.isFinite(gain) ? gain : 1;
  const host = window as PageHost;
  if (!host.__vg && next === 1) return Promise.resolve(true);

  const state = engine();
  const run = state.queue.then(() => applyGainNow(state, next));
  state.queue = run.catch(() => undefined);
  return run;
}

async function applyGainNow(state: PageEngine, next: number): Promise<boolean> {
  state.gain = next;
  if (state.gain !== 1) state.armed = true;
  for (const node of state.nodes) writeGain(node, state.gain);
  patchDestination(state);
  bind(state);

  if (state.gain !== 1) {
    await primePageGain(state);
  }

  const pending: Promise<HookResult>[] = [];
  scan(state, document.documentElement ?? document, pending);
  const results = await Promise.all(pending);

  if (
    state.gain === 1 ||
    results.some((result) => result === 'hooked' || result === 'attenuated' || result === 'pending')
  ) {
    return true;
  }
  const playingMissed = results.some((result) => result === 'missed');
  return !playingMissed;
}
