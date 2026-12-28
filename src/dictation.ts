export type DictationState = "idle" | "starting" | "listening" | "stopping";

interface VoiceOptions {
  available: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  onState(state: DictationState): void;
  onError(message: string): void;
}

export const DICTATION_UNAVAILABLE = "当前无法使用连续语音，请检查麦克风权限和语音连接。";

/** UI lifetime only. The native live session owns capture, VAD and recognition. */
export function createVoiceInput(options: VoiceOptions) {
  let state: DictationState = "idle";
  let generation = 0;
  let disposed = false;
  let stopping: Promise<void> | undefined;
  const change = (next: DictationState) => {
    state = next;
    if (!disposed) options.onState(next);
  };
  const message = (error: unknown) => error instanceof Error ? error.message : typeof error === "string" ? error : DICTATION_UNAVAILABLE;

  async function start(): Promise<void> {
    if (disposed || state !== "idle") return;
    if (!options.available) { options.onError(DICTATION_UNAVAILABLE); return; }
    const request = ++generation;
    change("starting");
    try { await options.start(); }
    catch (error) {
      if (!disposed && request === generation) {
        change("idle");
        options.onError(message(error));
      }
    }
  }

  function stop(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (stopping) return stopping;
    if (state === "idle") return Promise.resolve();
    const request = ++generation;
    change("stopping");
    // Call immediately: closing the composer must invalidate its channel now.
    let result: Promise<void>;
    try { result = options.stop(); }
    catch (error) { result = Promise.reject(error); }
    const task = Promise.resolve(result).then(() => {
      if (request === generation) change("idle");
    }).catch(error => {
      if (!disposed && request === generation) options.onError(`停止麦克风失败，请再点一次重试：${message(error)}`);
    }).finally(() => { if (stopping === task) stopping = undefined; });
    stopping = task;
    return task;
  }

  return {
    available: options.available,
    get state() { return state; },
    toggle() { if (disposed) return; if (state === "idle") void start(); else void stop(); },
    start, stop,
    ready() { if (state === "starting" && !disposed) change("listening"); },
    finish() { ++generation; change("idle"); },
    dispose() { if (disposed) return; void stop(); disposed = true; ++generation; },
  };
}
