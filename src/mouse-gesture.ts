export type MouseGesture = {
  kind: 'move' | 'double_click' | 'right_click' | 'middle_click' | 'mouse_down' | 'mouse_up' | 'scroll';
  dx?: number;
  dy?: number;
};

export function gestureProfile(gesture?: MouseGesture): {
  kind: MouseGesture['kind'] | 'click';
  timing: 'instant' | 'hold' | 'release';
  direction: { x: number; y: number };
} {
  const kind = gesture?.kind ?? 'click';
  const timing = kind === 'mouse_down' ? 'hold' : kind === 'mouse_up' ? 'release' : 'instant';
  if (gesture?.kind === 'scroll') {
    // Screen coordinates use positive y downwards. Only the pose needs a unit vector.
    const { dx = 0, dy = 0 } = gesture;
    const length = Math.hypot(dx, dy);
    if (length > 0) return { kind, timing, direction: { x: dx / length, y: dy / length } };
  }
  return { kind, timing, direction: { x: 0, y: 0 } };
}

// Shared native-contact rhythm, independent of any character's geometry.
const contactTiming = {
  move:         { strike: 135, pause: 100 },
  right_click:  { strike: 100, pause: 80 },
  middle_click: { strike: 90,  pause: 85 },
  double_click: { strike: 110, pause: 60 },
  mouse_down:   { strike: 115, pause: 80 },
  mouse_up:     { strike: 115, pause: 35 },
  scroll:       { strike: 95,  pause: 45 },
} as const

export function mouseContactTiming(gesture: MouseGesture) {
  return contactTiming[gesture.kind]
}
