export type ReadingMood = "idle" | "think" | "point" | "happy";

export interface ReadingFragment {
  id: string;
  text: string;
  explanation?: string;
  followup?: string;
}

export interface ReadingIntent {
  kind: "explain" | "followup" | "mark";
  fragmentId: string;
}

export interface ReadingCue {
  phase: "ready" | "thinking" | "speaking" | "settled" | "paused";
  fragmentId: string | null;
  text: string;
  mood: ReadingMood;
}

interface ReadingClock {
  schedule(callback: () => void, delay: number): () => void;
}

const browserClock: ReadingClock = {
  schedule(callback, delay) {
    const handle = setTimeout(callback, delay);
    return () => clearTimeout(handle);
  },
};

export const READY_CUE: ReadingCue = {
  phase: "ready", fragmentId: null, text: "点一下划线的词组，我们一起读。", mood: "idle",
};

export class ReadingDirector {
  private generation = 0;
  private cancelTimer?: () => void;
  private fragments = new Map<string, ReadingFragment>();
  private current?: ReadingIntent;
  private pausedPhase?: "thinking" | "speaking";
  private cue: ReadingCue = READY_CUE;
  private readonly render: (cue: ReadingCue) => void;
  private readonly clock: ReadingClock;

  constructor(
    render: (cue: ReadingCue) => void,
    clock: ReadingClock = browserClock,
  ) {
    this.render = render;
    this.clock = clock;
  }

  setFragments(fragments: readonly ReadingFragment[]): void {
    this.cancel();
    this.fragments = new Map(fragments.map((fragment) => [fragment.id, fragment]));
  }

  dispatch(intent: ReadingIntent): boolean {
    const fragment = this.fragments.get(intent.fragmentId);
    if (!fragment) return false;

    const line = intent.kind === "explain" ? fragment.explanation
      : intent.kind === "followup" ? fragment.followup
      : "已经标好这一段，继续点选就可以。";
    if (!line) return false;

    this.invalidate();
    this.current = intent;
    this.pausedPhase = undefined;
    const generation = this.generation;
    this.present({ phase: "thinking", fragmentId: fragment.id, text: "我看看这儿……", mood: "think" });
    this.after(generation, () => {
      this.present({ phase: "speaking", fragmentId: fragment.id, text: line, mood: "point" });
      this.after(generation, () => {
        this.present({ phase: "settled", fragmentId: fragment.id, text: line, mood: "happy" });
      }, 2100);
    }, 360);
    return true;
  }

  pause(): boolean {
    if (!this.current || (this.cue.phase !== "thinking" && this.cue.phase !== "speaking")) return false;
    this.invalidate();
    this.pausedPhase = this.cue.phase;
    this.present({ ...this.cue, phase: "paused", mood: "idle" });
    return true;
  }

  resume(): boolean {
    if (!this.pausedPhase || !this.current) return false;
    if (this.pausedPhase === "thinking") return this.dispatch(this.current);

    this.pausedPhase = undefined;
    const generation = this.generation;
    const cue = this.cue;
    this.present({ ...cue, phase: "speaking", mood: "point" });
    this.after(generation, () => this.present({ ...cue, phase: "settled", mood: "happy" }), 2100);
    return true;
  }

  cancel(): void {
    this.invalidate();
    this.current = undefined;
    this.pausedPhase = undefined;
    this.present(READY_CUE);
  }

  private invalidate(): void {
    this.generation += 1;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  private after(generation: number, callback: () => void, delay: number): void {
    if (generation !== this.generation) return;
    this.cancelTimer = this.clock.schedule(() => {
      if (generation !== this.generation) return;
      this.cancelTimer = undefined;
      callback();
    }, delay);
  }

  private present(cue: ReadingCue): void {
    this.cue = cue;
    this.render(cue);
  }
}
