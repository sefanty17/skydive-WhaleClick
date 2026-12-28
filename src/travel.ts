export type Point = { x: number; y: number }
export type TravelStyle = 'walk' | 'swing'

export interface SwingSpace {
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  scale: number
  reference: Point
}

export interface SwingPath {
  anchor: Point
  direction: 1 | -1
  duration: number
  position(progress: number): Point
}

function inside(point: Point, bounds: SwingSpace['bounds']): boolean {
  return point.x >= bounds.minX && point.x <= bounds.maxX && point.y >= bounds.minY && point.y <= bounds.maxY
}

function ease(progress: number): number {
  return (1 - Math.cos(Math.PI * progress)) / 2
}

/** A fixed-anchor pendulum in physical desktop coordinates. The ends can reel
 * up and down briefly, so a swing between two low points stays on screen. */
export function createSwingPath(from: Point, to: Point, space: SwingSpace): SwingPath | undefined {
  const { bounds, scale, reference } = space
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (!(scale > 0) || length < 72 * scale || Math.abs(dx) < Math.max(24 * scale, Math.abs(dy) * .18)
    || !inside(from, bounds) || !inside(to, bounds)) return

  const direction = dx > 0 ? 1 : -1
  // The upper intersection of the chord's perpendicular bisector gives one
  // world anchor at equal distance from both ends of the swinging segment.
  const normal = { x: dy * direction / length, y: -Math.abs(dx) / length }
  const height = Math.max(length * .82, (Math.abs(dy) / 2 + 48 * scale) / -normal.y)
  const center = { x: (from.x + to.x) / 2 + normal.x * height, y: (from.y + to.y) / 2 + normal.y * height }
  const radius = Math.hypot(from.x - center.x, from.y - center.y)
  const startAngle = Math.atan2(from.y - center.y, from.x - center.x)
  const endAngle = Math.atan2(to.y - center.y, to.x - center.x)
  const delta = Math.atan2(Math.sin(endAngle - startAngle), Math.cos(endAngle - startAngle))
  const onArc = (angle: number): Point => ({ x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) })

  // Include each extreme of the circular arc in the screen-fit check, not
  // merely its endpoints. The visible avatar's envelope defines these bounds.
  const low = Math.min(startAngle, startAngle + delta)
  const high = Math.max(startAngle, startAngle + delta)
  const extrema = [from, to]
  for (let n = Math.ceil(low / (Math.PI / 2)); n <= Math.floor(high / (Math.PI / 2)); n++) {
    extrema.push(onArc(n * Math.PI / 2))
  }
  const top = Math.min(...extrema.map(point => point.y))
  const bottom = Math.max(...extrema.map(point => point.y))
  const requiredLift = Math.max(0, bottom - bounds.maxY)
  const lift = Math.min(top - bounds.minY, Math.max(requiredLift, 28 * scale))
  if (lift < requiredLift || extrema.some(point => !inside({ x: point.x, y: point.y - lift }, bounds))) return

  return {
    anchor: { x: center.x + reference.x, y: center.y - lift + reference.y },
    direction,
    duration: Math.max(740, Math.min(1800, 610 + Math.sqrt(radius / scale) * 40)),
    position(progress) {
      if (progress <= 0) return { ...from }
      if (progress >= 1) return { ...to }
      if (progress < .16) return { x: from.x, y: from.y - lift * ease(progress / .16) }
      if (progress > .84) return { x: to.x, y: to.y - lift * ease((1 - progress) / .16) }
      const angle = startAngle + delta * ease((progress - .16) / .68)
      const point = onArc(angle)
      return { x: point.x, y: point.y - lift }
    },
  }
}
