import type { MouseGesture } from './mouse-gesture.ts'

export type PenGesture = { kind: 'stroke' | 'circle' | 'ellipse' }

export function isPenGesture(gesture?: MouseGesture | PenGesture): gesture is PenGesture {
  return gesture?.kind === 'stroke' || gesture?.kind === 'circle' || gesture?.kind === 'ellipse'
}

// Shared by the contact player and each pen-capable character.
export const penContactTiming = { strike: 155, pause: 35 } as const
