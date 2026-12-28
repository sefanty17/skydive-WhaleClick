import type { ContactFlow } from './body.ts';
import type { MouseGesture } from './mouse-gesture.ts';
import type { PenGesture } from './pen-gesture.ts';
import type { ExpressionGesture, StationGesture } from './action-gesture.ts';
import { createMotionState, type MotionEvent, type MotionExtensions } from './animation-state.ts';

export interface PointerRequest {
  id: number;
  token: number;
  x: number;
  y: number;
  drag?: { x: number; y: number };
  gesture?: MouseGesture | PenGesture;
}

export type AnimationRequest = PointerRequest | { id: number; token: number; gesture: StationGesture };

interface Playback {
  controller: AbortController;
  reached: boolean;
  retainsHold: boolean;
  finished: Promise<void>;
  flow: ContactFlow;
  state: ReturnType<typeof createMotionState>;
  request: AnimationRequest;
  settled: boolean;
}

interface PlayerEffects {
  express?(gesture: ExpressionGesture, signal: AbortSignal): Promise<void>;
  perform(request: AnimationRequest, signal: AbortSignal, onContact: () => Promise<void>, flow: ContactFlow): Promise<void>;
  report(request: AnimationRequest, reached: boolean): Promise<void | { x: number; y: number } | null>;
  onError(error: unknown): void;
  onChange(): void;
  onMotion?(event: MotionEvent): void;
  extensions?: MotionExtensions;
}

/** Owns body playback only. The native runtime still owns action scheduling. */
export function createAnimationPlayer(effects: PlayerEffects) {
  let owner: object | null = null;
  let generation = 0;
  let lastToken = -1;
  let playback: Playback | null = null;
  let pending: { request: AnimationRequest; released: boolean; previous: Playback | null } | null = null;
  let expression: AbortController | null = null;

  // A gesture carries no native operation, token or receipt. Drop it if
  // the body is occupied and let the next native action interrupt it.
  async function express(current: object, gesture: ExpressionGesture): Promise<void> {
    if (owner !== current || playback || !effects.express) return;
    expression?.abort();
    const controller = new AbortController();
    expression = controller;
    try {
      await effects.express(gesture, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) effects.onError(error);
    } finally {
      if (expression === controller) expression = null;
      effects.onChange();
    }
  }

  function endSessionBody(): void {
    if (!playback) return;
    // Ordinary recovery can span sessions. A held button never can, even
    // when the terminal event beats the native receipt back to the player.
    if (!playback.reached || playback.retainsHold || playback.flow.requested || playback.flow.yielded) abort(playback);
  }

  function begin(next: object): void {
    pending = null;
    expression?.abort();
    generation += 1;
    owner = next;
    lastToken = -1;
    endSessionBody();
  }

  function finish(current: object): void {
    if (owner !== current) return;
    pending = null;
    owner = null;
    generation += 1;
    endSessionBody();
  }

  // A yielded body stays owned until another body starts or cleanup finishes.
  function releaseBody(running: Playback): void {
    running.flow.yielded = false;
    const release = running.flow.release;
    running.flow.release = undefined;
    running.finished = running.finished.then(release).catch(effects.onError).finally(() => {
      if (playback === running) playback = null;
      effects.onChange();
    });
  }

  function abort(running: Playback): void {
    if (running.controller.signal.aborted) return;
    running.state.cancel();
    running.controller.abort();
    if (running.settled) releaseBody(running);
  }

  function cancel(): void {
    pending = null;
    expression?.abort();
    owner = null;
    generation += 1;
    if (playback) abort(playback);
    effects.onChange();
  }

  function release(identity: Pick<AnimationRequest, 'id' | 'token'>): void {
    const matches = (request: AnimationRequest) => request.id === identity.id && request.token === identity.token;
    if (pending && matches(pending.request)) {
      pending.released = true;
      if (pending.previous) pending.previous.flow.requested = false;
      pending = null;
    }
    if (playback && matches(playback.request) && !playback.reached) abort(playback);
  }

  async function play(current: object, request: AnimationRequest): Promise<void> {
    if (owner !== current || !Number.isSafeInteger(request.token) || request.token <= lastToken) return;
    lastToken = request.token;
    expression?.abort();
    const revision = generation;
    const waiting = { request, released: false, previous: playback };
    pending = waiting;
    const isCurrent = () => !waiting.released && owner === current && generation === revision && lastToken === request.token;
    const kind = request.gesture?.kind;
    const previous = playback;
    // A following native action can arrive while the previous body is settling.
    // Ask the body to release at its next safe frame; never overlap bodies.
    if (previous) {
      if (previous.state.canHandoff && !previous.controller.signal.aborted) previous.flow.requested = true;
      await previous.finished;
      if (!isCurrent()) {
        if (waiting.released && owner === current && generation === revision && lastToken === request.token
          && playback === previous && previous.flow.yielded && !previous.flow.holding) releaseBody(previous);
        return;
      }
      if (previous.flow.holding && kind !== 'move' && kind !== 'mouse_up') {
        abort(previous);
        await previous.finished;
        if (!isCurrent()) return;
      }
      // A station pose uses the idle rig. Release the frozen mouse pose
      // here, before mounting it, instead of handing it to another swing.
      if (!('x' in request) && previous.flow.yielded && !previous.controller.signal.aborted) {
        releaseBody(previous);
        await previous.finished;
        if (!isCurrent()) return;
      }
    }

    if (pending === waiting) pending = null;
    const predecessor = previous?.flow.yielded && !previous.controller.signal.aborted ? previous : null;
    const state = createMotionState({ ...request, previous: predecessor ? {
      id: predecessor.request.id, token: predecessor.request.token, carry: predecessor.flow.carry,
    } : undefined }, event => effects.onMotion?.(event), effects.extensions, effects.onError);
    const flow: ContactFlow = { requested: false, yielded: false, phase: value => state.phase(value) };
    if (predecessor) {
      flow.home = predecessor.flow.home;
      flow.carry = predecessor.flow.carry;
      if (predecessor.flow.holding) flow.holding = true;
      // Keep cleanup until the new body has actually acquired and restored it.
      flow.release = predecessor.flow.release;
      predecessor.flow.release = undefined;
    }
    const running: Playback = {
      controller: new AbortController(), reached: false, finished: Promise.resolve(),
      retainsHold: kind === 'mouse_down' || (kind === 'move' && !!flow.holding),
      flow, state, request, settled: false,
    };
    playback = running;
    let reported = false;
    running.finished = Promise.resolve().then(async () => {
      try {
        await effects.perform(request, running.controller.signal, async () => {
          if (running.controller.signal.aborted || reported || owner !== current || generation !== revision) return;
          running.reached = true;
          reported = true;
          state.contact();
          try {
            const cursor = await effects.report(request, true);
            if (cursor) flow.cursor = cursor;
          } catch (error) {
            // The contact may have lost a race with native cancellation.
            // Stop this body without reporting or retrying the operation.
            abort(running);
            if (!(error instanceof Error && error.name === 'AbortError')) effects.onError(error);
            throw error;
          }
        }, flow);
        if (!running.reached && !running.controller.signal.aborted) {
          throw new Error('角色动作结束，但未触达目标。');
        }
      } catch (error) {
        if (running.controller.signal.aborted) return;
        flow.yielded = false;
        if (running.retainsHold || flow.holding) state.cancel();
        if (!reported) {
          reported = true;
          try { await effects.report(request, false); }
          catch (reportError) { effects.onError(reportError); }
        }
        effects.onError(error);
      } finally {
        if (running.controller.signal.aborted) state.cancel();
        else if (flow.yielded) state.phase(flow.holding ? 'holding' : 'handoff');
        if (running.controller.signal.aborted || !flow.yielded) {
          try { await flow.release?.(); }
          catch (error) { effects.onError(error); }
          flow.release = undefined;
          if (!running.controller.signal.aborted) state.complete();
        }
        running.settled = true;
        if (playback === running && (!flow.yielded || running.controller.signal.aborted)) playback = null;
        effects.onChange();
      }
    });
    effects.onChange();
    await running.finished;
  }

  return {
    begin, finish, cancel, release, play, express,
    get busy() { return (playback !== null && !playback.controller.signal.aborted) || (expression !== null && !expression.signal.aborted); },
    get cleaning() { return Boolean(playback?.controller.signal.aborted || expression?.signal.aborted); },
  };
}
