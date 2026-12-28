import type { BodyEffects, ContactFlow, MotionContext } from '../../body.ts'
import type { MouseGesture } from '../../mouse-gesture.ts'
import type { PenGesture } from '../../pen-gesture.ts'
import type { Point } from '../../travel.ts'
import { getWhale } from './renderer.ts'

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const ease = (p: number) => p * p * (3 - 2 * p)

function frame(signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const abort = () => {
      cancelAnimationFrame(handle)
      reject(signal.reason)
    }
    const handle = requestAnimationFrame(now => {
      signal.removeEventListener('abort', abort)
      resolve(now)
    })
    signal.addEventListener('abort', abort, { once: true })
  })
}

/** Owns only the whale's drawing and window; runContact owns native contact. */
export async function createWhaleEffects(
  stage: HTMLElement, onLayout: () => void, motion?: MotionContext,
  flow?: ContactFlow, gesture?: MouseGesture | PenGesture, drag?: Point,
): Promise<BodyEffects> {
  const { invoke, isTauri } = await import('@tauri-apps/api/core')
  const { getCurrentWindow, monitorFromPoint, PhysicalPosition } = await import('@tauri-apps/api/window')
  if (!isTauri()) throw new Error('当前预览没有桌面窗口。')
  const renderer = getWhale(stage)
  if (!renderer) throw new Error('当前角色缺少可测量的触点。')
  const whale = renderer
  const host = getCurrentWindow()
  const held = Boolean(flow?.holding && (gesture?.kind === 'move' || gesture?.kind === 'mouse_up'))
  let saved: Point | undefined
  let recovering = false
  let hidden = false

  async function place(outer: Point): Promise<void> {
    await host.setPosition(new PhysicalPosition(Math.round(outer.x), Math.round(outer.y)))
  }

  async function animate(signal: AbortSignal, duration: number, render: (p: number) => void | Promise<void>): Promise<void> {
    let last = await frame(signal)
    let elapsed = 0
    let pace = 1
    while (elapsed < duration) {
      const now = await frame(signal)
      signal.throwIfAborted()
      const delta = Math.max(0, now - last)
      last = now
      const requested = motion?.pace() ?? 1
      const target = Number.isFinite(requested) ? Math.min(1.8, Math.max(1, requested)) : 1
      pace += (target - pace) * (1 - Math.exp(-delta / 90))
      elapsed += delta * pace
      await render(Math.min(1, elapsed / duration))
      signal.throwIfAborted()
    }
  }

  async function sample(projected: boolean) {
    const canvas = whale.canvas
    const style = getComputedStyle(canvas)
    if (!canvas.isConnected || document.visibilityState !== 'visible'
      || style.display === 'none' || style.visibility === 'hidden') throw new Error('角色触点不可见。')
    const [outer, inner, scale] = await Promise.all([host.outerPosition(), host.innerPosition(), host.scaleFactor()])
    const local = whale.sample(projected)
    if ((!projected && (hidden || !local.visible)) || ![local.tip.x, local.tip.y, scale].every(Number.isFinite)
      || scale <= 0 || local.tip.x < 0 || local.tip.y < 0
      || local.tip.x >= window.innerWidth || local.tip.y >= window.innerHeight) throw new Error('角色触点超出窗口。')
    return { outer, tip: { x: inner.x + local.tip.x * scale, y: inner.y + local.tip.y * scale } }
  }

  async function dive(to: Point, signal: AbortSignal): Promise<void> {
    await animate(signal, 260, p => whale.travel('dive', p / 2, 1))
    // The whole sprite has disappeared before the native window moves.
    whale.travel('dive', .5, 0)
    hidden = true
    await frame(signal)
    signal.throwIfAborted()
    await place(to)
    await frame(signal)
    signal.throwIfAborted()
    await animate(signal, 320, p => whale.travel('dive', .5 + p / 2, -1))
    hidden = false
  }

  async function relocate(from: Point, to: Point, signal: AbortSignal): Promise<void> {
    const length = distance(from, to)
    if (length <= 2) return
    const [inner, scale] = await Promise.all([host.innerPosition(), host.scaleFactor()])
    const local = whale.sample(false)
    const centerOffset = { x: inner.x - from.x + local.center.x * scale, y: inner.y - from.y + local.center.y * scale }
    const centers = [from, to].map(point => ({ x: point.x + centerOffset.x, y: point.y + centerOffset.y }))
    const [first, last] = await Promise.all(centers.map(point => monitorFromPoint(point.x, point.y)))
    signal.throwIfAborted()
    const sameMonitor = first && last && first.position.x === last.position.x && first.position.y === last.position.y
      && first.size.width === last.size.width && first.size.height === last.size.height
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const mode = !sameMonitor ? 'dive' : length / scale >= 360 ? whale.nextRoute() : 'swim'
    stage.dataset.whaleRoute = mode
    if (mode === 'dive') {
      await dive(to, signal)
      return
    }

    // A single arc leaves and arrives with zero displacement. Pick the side
    // with room for the actual body, rather than sending it above the screen.
    const vertical = Math.abs(to.y - from.y) > Math.abs(to.x - from.x)
    const axis = vertical ? 'x' : 'y'
    const margin = (vertical ? 52 : 38) * scale
    const start = first!.position[axis]
    const end = start + (vertical ? first!.size.width : first!.size.height)
    const roomBefore = Math.min(...centers.map(point => point[axis])) - start - margin
    const roomAfter = end - Math.max(...centers.map(point => point[axis])) - margin
    const amplitude = reduced ? 0 : Math.min(105 * scale, length * .2, Math.max(0, roomBefore, roomAfter))
    const arc = roomBefore >= amplitude ? -amplitude : amplitude
    const curveX = vertical ? arc : 0
    const curveY = vertical ? 0 : arc
    const duration = reduced ? 220 : Math.max(390, Math.min(1150, length / scale * 1.15))
    const incoming = flow?.carry?.velocity
    whale.travel('swim', 0, 0)
    await animate(signal, duration, async p => {
      const q = ease(p)
      // A short inherited tangent lets an interrupted recovery keep its
      // direction, then yields completely to the new route at the landing.
      const tangent = reduced ? 0 : 85 * p * (1 - p) ** 3
      const wave = Math.sin(Math.PI * q)
      const x = from.x + (to.x - from.x) * q + curveX * wave + (incoming?.x ?? 0) * tangent
      const y = from.y + (to.y - from.y) * q + curveY * wave + (incoming?.y ?? 0) * tangent
      await place({ x, y })
      signal.throwIfAborted()
      const dy = to.y - from.y + curveY * Math.PI * Math.cos(Math.PI * q)
      whale.travel('swim', p, Math.max(-1, Math.min(1, dy / Math.max(100 * scale, length))))
    })
    await place(to)
    whale.travel('swim', 1, 0)
  }

  return {
    async enter(target) {
      const monitor = await monitorFromPoint(target.x, target.y)
      if (!monitor) throw new Error('触达目标不在显示器内。')
      saved = await host.outerPosition()
      if (!held) {
        const [inner, scale] = await Promise.all([host.innerPosition(), host.scaleFactor()])
        const center = whale.sample(false).center
        let facing: 1 | -1 = target.x < inner.x + center.x * scale ? -1 : 1
        const destination = drag ? await monitorFromPoint(drag.x, drag.y) : undefined
        const ends = [{ point: target, monitor }, ...(drag && destination ? [{ point: drag, monitor: destination }] : [])]
        // A face at the right edge puts its body to the left, and vice versa.
        // Score both ends of a drag without ever changing its native points.
        const visible = (side: 1 | -1) => Math.min(...ends.map(({ point, monitor: display }) => {
          const cx = point.x - side * 40 * display.scaleFactor
          const half = 48 * display.scaleFactor
          return Math.max(0, Math.min(cx + half, display.position.x + display.size.width) - Math.max(cx - half, display.position.x))
        }))
        if (visible(facing === 1 ? -1 : 1) > visible(facing)) facing = facing === 1 ? -1 : 1
        whale.begin(facing, gesture, Boolean(drag || gesture?.kind === 'mouse_down'))
      }
      stage.dataset.bodyContact = 'true'
      onLayout()
    },
    phase(value) {
      recovering = value === 'recovering' || value === 'returning' || value === 'handoff'
    },
    pose(press, sweep = 0) { whale.pose(press, sweep, recovering) },
    walk() {},
    relocate,
    frame,
    sample,
    projectLanding: () => sample(true),
    outerPosition: () => host.outerPosition(),
    async bodySample() {
      const [outer, inner, scale] = await Promise.all([host.outerPosition(), host.innerPosition(), host.scaleFactor()])
      const { center } = whale.sample(false)
      if (![center.x, center.y, scale].every(Number.isFinite) || scale <= 0) throw new Error('无法测量鲸鱼位置。')
      return { outer, hip: { x: inner.x + center.x * scale, y: inner.y + center.y * scale } }
    },
    place,
    async passthrough(enabled, target) {
      if (enabled && !target) throw new Error('缺少落手位置。')
      await invoke('body_passthrough', { enabled, ...(target ? { x: Math.round(target.x), y: Math.round(target.y) } : {}) })
    },
    async restore(restorePosition = true, position) {
      if (!restorePosition && flow?.yielded) {
        flow.release = async () => {
          flow.release = undefined
          whale.idle()
          delete stage.dataset.bodyContact
          delete stage.dataset.whaleRoute
          onLayout()
        }
        return
      }
      if (flow) flow.release = undefined
      try {
        const destination = position ?? flow?.home ?? motion?.home ?? saved
        if (restorePosition && destination && distance(await host.outerPosition(), destination) > 2) {
          if (hidden || document.visibilityState !== 'visible') {
            whale.travel('dive', .5, 0)
            await place(destination)
          } else {
            const cleanup = new AbortController()
            const visibility = () => { if (document.visibilityState !== 'visible') cleanup.abort() }
            document.addEventListener('visibilitychange', visibility)
            try { await dive(destination, cleanup.signal) }
            catch (error) {
              if (!cleanup.signal.aborted) throw error
              whale.travel('dive', .5, 0)
              await place(destination)
            } finally { document.removeEventListener('visibilitychange', visibility) }
          }
        }
      } finally {
        hidden = false
        whale.idle()
        delete stage.dataset.bodyContact
        delete stage.dataset.whaleRoute
        onLayout()
      }
    },
  }
}
