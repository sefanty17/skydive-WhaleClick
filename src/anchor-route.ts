import type { Point, SwingSpace, SwingPath } from './travel.ts'
import { createSwingPath } from './travel.ts'

const SAMPLES = 128
const MAX_ANCHORS = 12
const PER_LEG = 5
const REELS = [0, 0.06, 0.12, 0.19, 0.27, 0.36] as const

const finite = (n: number): boolean => Number.isFinite(n)
const usable = (p: Point | null | undefined): p is Point =>
  !!p && typeof p === 'object' && finite(p.x) && finite(p.y)
const inside = (p: Point, b: SwingSpace['bounds']): boolean =>
  finite(p.x) && finite(p.y) &&
  p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY
const addRef = (p: Point, r: Point): Point => ({ x: p.x + r.x, y: p.y + r.y })
const smooth = (u: number): number => (1 - Math.cos(Math.PI * u)) / 2

function fallback(from: Point, to: Point, space: SwingSpace): SwingPath[] {
  try {
    const path = createSwingPath(from, to, space)
    return path ? [path] : []
  } catch {
    return []
  }
}

function buildLeg(
  sOuter: Point,
  tOuter: Point,
  anchor: Point,
  space: SwingSpace,
  count: number,
  dir: 1 | -1,
): SwingPath | undefined {
  const { bounds, reference, scale } = space
  const s = addRef(sOuter, reference)
  const t = addRef(tOuter, reference)
  const r0 = Math.hypot(s.x - anchor.x, s.y - anchor.y)
  const r1 = Math.hypot(t.x - anchor.x, t.y - anchor.y)
  if (!finite(r0) || !finite(r1) || r0 <= 16 * scale || r1 <= 16 * scale) return

  const start = Math.atan2(s.y - anchor.y, s.x - anchor.x)
  const end = Math.atan2(t.y - anchor.y, t.x - anchor.x)
  const delta = Math.atan2(Math.sin(end - start), Math.cos(end - start))
  if (Math.abs(delta) < 0.035 || Math.abs(delta) > Math.PI * 0.94) return

  const minR = Math.min(r0, r1)
  const span = Math.abs(tOuter.x - sOuter.x)
  const base =
    500 + Math.abs(delta) * 150 + Math.min(span / scale, 500) * 0.35 + Math.min(minR / scale, 400) * 0.3
  const minDur = count === 1 ? 620 : 520
  const maxDur = count === 1 ? 1300 : count === 2 ? 1100 : 760
  const duration = Math.round(Math.max(minDur, Math.min(maxDur, base)))
  const segDir: 1 | -1 = tOuter.x === sOuter.x ? dir : tOuter.x > sOuter.x ? 1 : -1

  for (const factor of REELS) {
    const reel = Math.min(factor * minR, 170 * scale)
    const at = (u: number): { r: number; p: Point } => {
      const eased = smooth(u)
      const r = r0 + (r1 - r0) * eased - reel * Math.sin(Math.PI * u)
      const angle = start + delta * eased
      return {
        r,
        p: {
          x: anchor.x + r * Math.cos(angle) - reference.x,
          y: anchor.y + r * Math.sin(angle) - reference.y,
        },
      }
    }

    let fits = true
    let mainSeen = 0
    let mainVisible = 0
    for (let i = 1; i < SAMPLES; i++) {
      const u = i / SAMPLES
      const sample = at(u)
      if (sample.r <= 10 * scale || !inside(sample.p, bounds)) {
        fits = false
        break
      }
      if (u >= .16 && u <= .84) {
        mainSeen++
        const offX = anchor.x - (sample.p.x + reference.x)
        const offY = anchor.y - (sample.p.y + reference.y)
        if (Math.abs(offX) <= 180 * scale && offY <= 0 && offY >= -200 * scale) mainVisible++
      }
    }
    if (!fits || (mainSeen > 0 && mainVisible / mainSeen < 0.65)) continue

    return {
      anchor: { x: anchor.x, y: anchor.y },
      direction: segDir,
      duration,
      position(progress: number): Point {
        if (!(progress > 0)) return { x: sOuter.x, y: sOuter.y }
        if (progress >= 1) return { x: tOuter.x, y: tOuter.y }
        const p = at(progress).p
        return {
          x: Math.min(bounds.maxX, Math.max(bounds.minX, p.x)),
          y: Math.min(bounds.maxY, Math.max(bounds.minY, p.y)),
        }
      },
    }
  }
  return
}

export function anchorRoute(
  from: Point,
  to: Point,
  space: SwingSpace,
  anchors: readonly Point[],
): SwingPath[] {
  if (!usable(from) || !usable(to) || !space || !space.bounds || !usable(space.reference)) return []
  const { bounds, reference, scale } = space
  if (
    !finite(scale) || scale <= 0 ||
    ![bounds.minX, bounds.minY, bounds.maxX, bounds.maxY].every(finite) ||
    bounds.minX > bounds.maxX || bounds.minY > bounds.maxY
  ) return []
  if (!inside(from, bounds) || !inside(to, bounds)) return fallback(from, to, space)

  const dx = to.x - from.x
  const dy = to.y - from.y
  const travel = Math.hypot(dx, dy)
  if (travel < 48 * scale) return []
  if (Math.abs(dx) < 16 * scale) return fallback(from, to, space)
  if (!Array.isArray(anchors) || anchors.length === 0) return fallback(from, to, space)

  const dir: 1 | -1 = dx >= 0 ? 1 : -1
  const a0 = addRef(from, reference)
  const a1 = addRef(to, reference)
  const midX = (a0.x + a1.x) / 2
  const spanX = Math.abs(dx)
  const found: { a: Point; score: number }[] = []
  const seen = new Set<string>()

  for (const raw of anchors) {
    if (!usable(raw)) continue
    const a = { x: raw.x, y: raw.y }
    const along = (a.x - a0.x) * dir
    if (along < 0 || along > spanX + 100 * scale) continue
    const ratio = dx === 0 ? 0 : Math.max(0, Math.min(1, (a.x - a0.x) / dx))
    const localBaseY = a0.y + (a1.y - a0.y) * ratio
    const rise = localBaseY - a.y
    if (rise < 10 * scale || rise > 230 * scale) continue
    const key = `${a.x},${a.y}`
    if (seen.has(key)) continue
    seen.add(key)
    found.push({
      a,
      score: Math.abs(a.x - midX) / scale + 0.35 * Math.abs(rise / scale - 90),
    })
  }

  if (found.length === 0) return fallback(from, to, space)
  found.sort((p, q) => p.score - q.score)
  const candidates = found.slice(0, MAX_ANCHORS).map(item => item.a)

  const routeFor = (count: number): SwingPath[] | undefined => {
    const chosen: SwingPath[] = []
    const used = new Set<number>()
    const outerAt = (index: number): Point => {
      if (index === 0) return { x: from.x, y: from.y }
      if (index === count) return { x: to.x, y: to.y }
      return { x: from.x + dx * index / count, y: from.y + dy * index / count }
    }

    const place = (leg: number): boolean => {
      if (leg === count) return true
      const sOuter = outerAt(leg)
      const tOuter = outerAt(leg + 1)
      const sA = addRef(sOuter, reference)
      const tA = addRef(tOuter, reference)
      const legMidX = (sA.x + tA.x) / 2
      const legTopY = Math.min(sA.y, tA.y)
      const legSpan = Math.abs(tA.x - sA.x)
      const ordered: { i: number; a: Point; score: number }[] = []

      for (let i = 0; i < candidates.length; i++) {
        const a = candidates[i]
        if (!a || used.has(i)) continue
        const ahead = (a.x - sA.x) * dir
        const rise = legTopY - a.y
        if (ahead < -2 * scale || ahead > legSpan + 80 * scale) continue
        if (rise < 10 * scale || rise > 230 * scale) continue
        ordered.push({
          i,
          a,
          score: Math.abs(a.x - legMidX) / scale + 0.35 * Math.abs(rise / scale - 90),
        })
      }
      ordered.sort((p, q) => p.score - q.score)

      for (const item of ordered.slice(0, PER_LEG)) {
        const path = buildLeg(sOuter, tOuter, item.a, space, count, dir)
        if (!path) continue
        used.add(item.i)
        chosen.push(path)
        if (place(leg + 1)) return true
        chosen.pop()
        used.delete(item.i)
      }
      return false
    }

    return place(0) ? chosen : undefined
  }

  const target = Math.min(3, Math.max(1, Math.ceil(travel / (360 * scale))))
  const order: number[] = []
  for (const n of [target, 1, 2, 3]) {
    if (!order.includes(n)) order.push(n)
  }
  for (const count of order) {
    if (count > candidates.length) continue
    const route = routeFor(count)
    if (route && route.length > 0) return route
  }
  return fallback(from, to, space)
}
