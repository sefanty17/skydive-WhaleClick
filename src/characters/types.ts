import type { CharacterRenderer, Mood } from '../character';
import type { BodyEffects, ContactFlow, MotionContext } from '../body';
import type { MouseGesture } from '../mouse-gesture';
import type { PenGesture } from '../pen-gesture';
import type { Point } from '../travel';
import type { HitRegion } from '../interaction';

export type StationPhase = 'prepare' | 'strike' | 'perform' | 'release';
export interface CharacterDefinition {
  id: string;
  label: string;
  menuId: string;
  mount(host: HTMLElement): CharacterRenderer;
  /** Dispatch characterlayout on stage when a visual-only pose changes its region. */
  regions(stage: HTMLElement, character: HTMLElement, mood: Mood): HitRegion[];
  chatBottom: number;
  entrance?(stage: HTMLElement): () => void;
  createEffects(stage: HTMLElement, onLayout: () => void, motion?: MotionContext,
    flow?: ContactFlow, gesture?: MouseGesture | PenGesture, drag?: Point): Promise<BodyEffects>;
  station(stage: HTMLElement, kind: string): {
    paint(phase: StationPhase, progress: number): void;
    dispose(): void;
  };
}
