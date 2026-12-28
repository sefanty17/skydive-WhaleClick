import { invoke, isTauri } from "@tauri-apps/api/core";

export interface AwarenessView {
  available: boolean;
  paused: boolean;
  ready: boolean;
  changed: boolean;
  textReady: boolean;
  reason?: string;
}

export interface AwarenessScene {
  epoch: number;
  session: number;
  revision: number;
}

export interface AwarenessController {
  readonly view: AwarenessView;
  start(): void;
  toggle(): void;
  dispose(): void;
  scene(): AwarenessScene | undefined;
  subscribe(listener: (view: AwarenessView) => void): () => void;
}

interface SightPoll {
  epoch: number;
  revision: number;
  ready: boolean;
  changed: boolean;
  width: number;
  height: number;
  reason?: string | null;
}

interface WatchPoll {
  revision: number;
  text: string;
  selected: boolean;
}

interface AwarenessOptions {
  onLayout(): void;
  available?: boolean;
  call?<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  schedule?(callback: () => void, delay: number): () => void;
}

function schedule(callback: () => void, delay: number): () => void {
  const timer = setTimeout(callback, delay);
  return () => clearTimeout(timer);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function createAwareness(options: AwarenessOptions): AwarenessController {
  const call = options.call ?? invoke;
  const later = options.schedule ?? schedule;
  const available = options.available ?? isTauri();
  let view: AwarenessView = { available, paused: false, ready: false, changed: false, textReady: false };
  const listeners = new Set<(view: AwarenessView) => void>();
  let started = false;
  let disposed = false;
  let generation = 0;
  let epoch = 0;
  let session = 0;
  let revision = 0;
  let sightTimer: (() => void) | undefined;
  let watchTimer: (() => void) | undefined;
  let sightInFlight = false;
  let watchInFlight = false;
  let sightStopping = 0;
  let watchStopping = 0;

  function running(expected = generation): boolean {
    return available && started && !disposed && !view.paused && generation === expected;
  }

  function publish(update: Partial<AwarenessView>): void {
    const next = { ...view, ...update };
    if (next.reason === undefined) delete next.reason;
    if (view.available === next.available && view.paused === next.paused && view.ready === next.ready
      && view.changed === next.changed && view.textReady === next.textReady && view.reason === next.reason) return;
    view = next;
    for (const listener of listeners) listener(view);
    options.onLayout();
  }

  function queueSight(delay: number): void {
    if (!running() || sightInFlight || sightStopping || sightTimer) return;
    const expected = generation;
    sightTimer = later(() => {
      if (!running(expected)) return;
      sightTimer = undefined;
      void pollSight(expected);
    }, delay);
  }

  async function pollSight(expected: number): Promise<void> {
    if (!running(expected) || sightInFlight || sightStopping) return;
    sightInFlight = true;
    try {
      const result = await call<SightPoll>("sight_poll");
      if (!running(expected)) return;
      const ready = result.ready === true && positiveInteger(result.epoch);
      epoch = ready ? result.epoch : 0;
      const reason = !ready && typeof result.reason === "string" ? result.reason : undefined;
      publish({ ready, changed: ready && result.changed === true, reason });
    } catch {
      if (running(expected)) {
        epoch = 0;
        publish({ ready: false, changed: false, reason: undefined });
      }
    } finally {
      sightInFlight = false;
      queueSight(generation === expected ? 500 : 0);
    }
  }

  function queueWatch(delay: number): void {
    if (!running() || watchInFlight || watchStopping || watchTimer) return;
    const expected = generation;
    watchTimer = later(() => {
      if (!running(expected)) return;
      watchTimer = undefined;
      void pollWatch(expected);
    }, delay);
  }

  async function stopWatch(oldSession: number): Promise<void> {
    if (!oldSession) return;
    watchStopping += 1;
    try { await call("watch_stop", { session: oldSession }); }
    catch { /* A failed stop cannot restore local observation permission. */ }
    finally {
      watchStopping -= 1;
      queueWatch(800);
    }
  }

  async function pollWatch(expected: number): Promise<void> {
    if (!running(expected) || watchInFlight || watchStopping) return;
    watchInFlight = true;
    try {
      if (!session) {
        const bound = await call<number>("watch_start");
        if (!positiveInteger(bound)) throw new Error("watch unavailable");
        if (!running(expected)) {
          await stopWatch(bound);
          return;
        }
        session = bound;
      }

      const result = await call<WatchPoll>("watch_poll", { session });
      if (!running(expected)) return;
      if (!positiveInteger(result.revision)) throw new Error("watch revision unavailable");
      revision = result.revision;
      // The text is a local poll result. No content is retained in the controller or published.
      const textReady = Boolean(result.text?.trim());
      publish({ textReady });
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      // A contact may briefly occupy the observation worker. The bound window is still valid.
      if (running(expected) && message !== "正在读取当前窗口，请稍后再试") {
        const oldSession = session;
        session = 0;
        revision = 0;
        publish({ textReady: false });
        await stopWatch(oldSession);
      }
    } finally {
      watchInFlight = false;
      queueWatch(generation === expected ? 800 : 0);
    }
  }

  async function stopSight(): Promise<void> {
    sightStopping += 1;
    try { await call("sight_stop"); }
    catch { /* Local scene permission has already been revoked. */ }
    finally {
      sightStopping -= 1;
      queueSight(0);
    }
  }

  function stopObservation(paused: boolean): void {
    generation += 1;
    sightTimer?.();
    watchTimer?.();
    sightTimer = undefined;
    watchTimer = undefined;
    const oldSession = session;
    session = 0;
    revision = 0;
    epoch = 0;
    publish({ paused, ready: false, changed: false, textReady: false, reason: undefined });
    void stopSight();
    void stopWatch(oldSession);
  }

  return {
    get view() { return view; },
    start() {
      if (started || disposed || !available) return;
      started = true;
      queueSight(0);
      queueWatch(0);
    },
    toggle() {
      if (!started || disposed || !available) return;
      if (view.paused) {
        generation += 1;
        publish({ paused: false });
        queueSight(0);
        queueWatch(0);
      } else {
        stopObservation(true);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (started && available && !view.paused) stopObservation(true);
      listeners.clear();
    },
    scene() {
      if (!running()) return undefined;
      return { epoch, session, revision };
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      listener(view);
      return () => listeners.delete(listener);
    },
  };
}
