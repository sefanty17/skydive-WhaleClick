import type { StationGesture, ExpressionGesture } from './action-gesture.ts';
import type { ContactFlow } from './body.ts';

type Gesture = StationGesture | ExpressionGesture;
type Contact = { onContact(): Promise<void>; flow: ContactFlow };
type Phase = 'prepare' | 'strike' | 'perform' | 'release';

/** Strike is a pose boundary. Later keystrokes are visual beats only. */
export function runStation(
  gesture: Gesture,
  signal: AbortSignal,
  pose: { paint(phase: Phase, progress: number): void; dispose(): void },
  contact?: Contact,
  clock: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'> = window,
): Promise<void> {
  const keyboard = gesture.kind === 'type' || gesture.kind === 'press' || gesture.kind === 'hotkey';
  const duration = {
    prepare: keyboard ? 440 : 160,
    strike: keyboard ? 86 : 120,
    perform: gesture.kind === 'type' ? 400 : gesture.kind === 'press' ? 180 : gesture.kind === 'hotkey' ? 260 : 460,
    release: keyboard ? 300 : 220,
  };
  const cycles = gesture.kind === 'type' ? Math.min(5, 2 + Math.floor((gesture.length ?? 0) / 8)) : 1;
  return new Promise<void>((resolve, reject) => {
    let phase: Phase = 'prepare';
    let last: number | undefined;
    let progress = 0;
    let performed = 0;
    let frame = 0;
    let received = !contact;
    let ended = false;

    function end(error?: unknown) {
      if (ended) return;
      ended = true;
      signal.removeEventListener('abort', abort);
      clock.cancelAnimationFrame(frame);
      try { pose.dispose(); }
      catch (failure) { reject(failure); return; }
      if (error !== undefined) reject(error);
      else resolve();
    }
    function abort() { end(signal.reason); }

    function tick(now: number) {
      try {
        const fast = contact?.flow.requested && received;
        const delta = Math.max(0, now - (last ?? now));
        last = now;
        progress = Math.min(1, progress + delta * (fast ? 5 : 1) / duration[phase]);
        pose.paint(phase, progress);
        if (ended) return;
        if (progress === 1) {
          progress = 0;
          if (phase === 'prepare') {
            phase = 'strike';
            contact?.flow.phase('touching');
          } else if (phase === 'strike') {
            phase = 'perform';
            contact?.onContact().then(() => { received = true; }, end);
          } else if (phase === 'perform') {
            performed++;
            if (received && (fast || performed >= cycles)) {
              phase = 'release';
              contact?.flow.phase('recovering');
            } else if (gesture.kind !== 'type') {
              // A held key or snap must not visibly repeat while awaiting IPC.
              progress = 1;
            }
          } else {
            end();
            return;
          }
        }
        if (!ended) frame = clock.requestAnimationFrame(tick);
      } catch (error) { end(error); }
    }

    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) return abort();
    try {
      contact?.flow.phase('reaching');
      if (!ended) frame = clock.requestAnimationFrame(tick);
    } catch (error) { end(error); }
  });
}

export async function performStation(
  stage: HTMLElement, gesture: Gesture, signal: AbortSignal, onLayout: () => void, contact?: Contact,
): Promise<void> {
  signal.throwIfAborted();
  if (document.visibilityState !== 'visible') throw new Error('角色窗口不可见。');
  const hidden = new AbortController();
  const check = () => {
    if (document.visibilityState !== 'visible') hidden.abort(new Error('角色窗口不可见。'));
  };
  document.addEventListener('visibilitychange', check);
  try {
    // Reuse the interaction layout, including release of chat input focus.
    // Expressions leave the conversation and its controls visible.
    if (contact) {
      stage.dataset.bodyContact = 'true';
      onLayout();
    }
    const { getCharacter } = await import('./characters/registry.ts');
    const definition = getCharacter(stage.dataset.characterModel);
    if (!definition) throw new Error('当前角色没有可用的表现动作。');
    const pose = definition.station(stage, gesture.kind);
    await runStation(gesture, AbortSignal.any([signal, hidden.signal]), pose, contact);
  } finally {
    document.removeEventListener('visibilitychange', check);
    if (contact) {
      delete stage.dataset.bodyContact;
      onLayout();
    }
  }
}
