import type { Mood } from "./model-moods";
import { getCharacter } from "./characters/registry";

export type { Mood } from "./model-moods";

export interface CharacterRenderer {
  readonly ready?: Promise<void>;
  setMood(mood: Mood): void;
  lookAt(x: number, y: number): void;
  destroy(): void;
}

export function mountCharacter(host: HTMLElement): CharacterRenderer & { ready: Promise<void> } {
  const renderer = getCharacter()!.mount(host);
  return {
    ready: renderer.ready ?? Promise.resolve(),
    setMood: mood => renderer.setMood(mood),
    lookAt(x, y) {
      const clamp = (value: number) => Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
      renderer.lookAt(clamp(x), clamp(y));
    },
    destroy: () => renderer.destroy(),
  };
}
