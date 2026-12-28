import type { ContactFlow } from './body.ts';
import type { MouseGesture } from './mouse-gesture.ts';
import type { PenGesture } from './pen-gesture.ts';
import type { StationGesture } from './action-gesture.ts';

export type BodyPhase = 'moving' | 'reaching' | 'touching' | 'dragging' | 'holding' | 'recovering' | 'returning' | 'handoff';
export type MotionPhase = BodyPhase | 'contact' | 'idle' | 'cancelled';

export interface MotionEvent {
  readonly id: number;
  readonly token: number;
  readonly phase: MotionPhase;
  readonly gesture?: MouseGesture | PenGesture | StationGesture;
}

export interface MotionTransition {
  readonly from: MotionPhase | null;
  readonly to: MotionEvent;
  readonly previous?: { readonly id: number; readonly token: number; readonly carry?: ContactFlow['carry'] };
}

/** Opt-in adapters; absent adapters leave the original rendering untouched. */
export interface MotionExtensions {
  blend?(transition: MotionTransition): void;
  layers?(event: MotionEvent, layers: {
    readonly movement: 'travel' | 'settle' | 'still';
    readonly interaction: 'reach' | 'contact' | 'release' | 'none';
    readonly expression: 'original';
    readonly effects: 'original';
  }): void;
}

/** Body events describe frames. Only contact() may publish measured contact. */
export function createMotionState(
  identity: { id: number; token: number; gesture?: MotionEvent['gesture']; previous?: MotionTransition['previous'] },
  notify: (event: MotionEvent) => void,
  extensions: MotionExtensions = {},
  onError: (error: unknown) => void = () => {},
) {
  let phase: MotionPhase | null = null;
  let contacted = false;
  let terminal = false;
  const visited = new Set<MotionPhase>();
  const order: Record<MotionPhase, number> = {
    moving: 0, reaching: 1, touching: 2, contact: 3,
    dragging: 4, holding: 5, recovering: 6, returning: 7, handoff: 8, idle: 9, cancelled: 9,
  };

  function emit(next: MotionPhase): void {
    if ((terminal && !((phase === 'handoff' || phase === 'holding') && next === 'cancelled')) || visited.has(next)
      || (phase !== null && order[next] < order[phase])) return;
    const event: MotionEvent = { id: identity.id, token: identity.token, phase: next,
      ...(identity.gesture ? { gesture: identity.gesture } : {}) };
    const from = phase;
    phase = next;
    visited.add(next);
    terminal = next === 'idle' || next === 'cancelled' || next === 'handoff' || next === 'holding';
    function observe(run: () => void): void {
      try { run(); } catch (error) { onError(error); }
    }
    observe(() => notify(event));
    observe(() => extensions.blend?.({ from, to: event, previous: identity.previous }));
    observe(() => extensions.layers?.(event, {
      movement: next === 'moving' || next === 'reaching' || next === 'dragging' ? 'travel'
        : next === 'recovering' || next === 'returning' || next === 'handoff' ? 'settle' : 'still',
      interaction: next === 'reaching' || next === 'touching' ? 'reach'
        : next === 'contact' || next === 'dragging' || next === 'holding' ? 'contact' : next === 'recovering' ? 'release' : 'none',
      expression: 'original',
      effects: 'original',
    }));
  }

  return {
    phase(next: BodyPhase) {
      if (order[next] > order.contact && !contacted) return;
      emit(next);
    },
    contact() {
      if (terminal || contacted) return;
      contacted = true;
      emit('contact');
    },
    complete() { emit('idle'); },
    cancel() { emit('cancelled'); },
    get current() { return phase; },
    get canHandoff() { return contacted && !terminal; },
  };
}
