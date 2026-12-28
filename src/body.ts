import { anchorRoute } from './anchor-route.ts'
import { mouseContactTiming, type MouseGesture } from './mouse-gesture.ts'
import { isPenGesture, penContactTiming, type PenGesture } from './pen-gesture.ts'
import { createSwingPath, type Point, type SwingSpace, type TravelStyle } from './travel.ts'

type ContactGesture = MouseGesture | PenGesture

function contactTiming(gesture?: ContactGesture) {
  if (isPenGesture(gesture)) return penContactTiming
  return gesture && mouseContactTiming(gesture)
}

export interface MotionContext {
  anchors: Point[]
  pace(): number
  phase(phase: 'moving' | 'reaching' | 'touching' | 'dragging' | 'recovering' | 'returning'): void
  home?: Point
}

export type ContactFlow = {
  home?: Point
  requested: boolean
  yielded: boolean
  holding?: boolean
  cursor?: Point
  carry?: { outer: Point; hip: Point; velocity: Point; grip?: Point }
  release?: () => Promise<void>
  phase(value: 'moving' | 'reaching' | 'touching' | 'dragging' | 'holding' | 'recovering' | 'returning' | 'handoff'): void
}

// Control flow only: never represents a pending computer operation.
const handedOff = Symbol('body handed off')
type FlowTracking = { flow: ContactFlow; last?: { hip: Point; time: number }; velocity: Point }

async function track(effects: BodyEffects, tracking?: FlowTracking, time?: number): Promise<void> {
  if (!tracking) return
  const sample = effects.bodySample ? await effects.bodySample() : await effects.sample(false).then(value => ({ outer: value.outer, hip: value.outer }))
  const now = time ?? performance.now()
  const last = tracking.last
  if (last && now > last.time) {
    tracking.velocity = { x: (sample.hip.x - last.hip.x) / (now - last.time), y: (sample.hip.y - last.hip.y) / (now - last.time) }
  }
  tracking.last = { hip: sample.hip, time: now }
  tracking.flow.carry = { ...sample, velocity: { ...tracking.velocity } }
}

async function yieldBody(effects: BodyEffects, signal: AbortSignal, tracking?: FlowTracking): Promise<void> {
  if (!tracking?.flow.requested) return
  check(signal)
  // The previous render already sampled velocity. Sampling it twice here
  // would replace a moving body's velocity with zero.
  if (!tracking.flow.carry) await track(effects, tracking)
  check(signal)
  tracking.flow.yielded = true
  tracking.flow.phase('handoff')
  throw handedOff
}

type WorldSwingFrame = { progress: number; direction: 1 | -1; anchor: Point; returning: boolean }

interface HandSample {
  outer: Point
  tip: Point
}

// A sample is expressed entirely in physical desktop pixels, including the
// coordinates of the window's content origin and the rendered hand tip.
export interface BodyEffects {
  // Optional character adapters can own visual relocation without owning
  // input scheduling, contact confirmation or the operation callback.
  relocate?(from: Point, to: Point, signal: AbortSignal): Promise<void>
  phase?(value: Parameters<ContactFlow['phase']>[0]): void
  enter(target: Point): Promise<void>
  pose(press: number, sweep?: number): void
  walk(stride?: number, returning?: boolean): void
  swingSpace?(from: Point, to: Point): Promise<SwingSpace | undefined>
  swing?(frame: WorldSwingFrame | null): Promise<void>
  clipOffset?(progress: number, direction: 1 | -1, scale: number): number
  frame(signal: AbortSignal): Promise<number>
  sample(projectedLanding: boolean): Promise<HandSample>
  outerPosition?(): Promise<Point>
  // Geometry for a successor's route while the predecessor still covers the
  // idle rig. This is never used to confirm an actual contact.
  projectLanding?(): Promise<HandSample>
  takeCarryOffset?(): Point | undefined
  bodySample?(): Promise<{ outer: Point; hip: Point }>
  place(outer: Point): Promise<void>
  passthrough(enabled: boolean, target?: Point): Promise<void>
  restore(restorePosition?: boolean, position?: Point): Promise<void>
}

const tolerance = 2

function interpolate(from: Point, to: Point, progress: number): Point {
  return { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress }
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function translatedOuter(sample: HandSample, destination: Point): Point {
  return { x: Math.round(sample.outer.x + destination.x - sample.tip.x), y: Math.round(sample.outer.y + destination.y - sample.tip.y) }
}

function check(signal: AbortSignal): void {
  signal.throwIfAborted()
}

async function animate(effects: BodyEffects, signal: AbortSignal, duration: number, render: (p: number, time: number) => void | Promise<void>, maxStep = 1, motion?: MotionContext): Promise<void> {
  if (!motion) {
    const start = await effects.frame(signal)
    let progress = 0
    while (progress < 1) {
      const now = await effects.frame(signal)
      check(signal)
      const next = Math.min(1, (now - start) / duration, progress + maxStep)
      if (next <= progress) continue
      progress = next
      await render(progress, now)
      check(signal)
    }
    return
  }
  let last = await effects.frame(signal)
  let elapsed = 0
  let progress = 0
  let pace = 1
  while (progress < 1) {
    const now = await effects.frame(signal)
    check(signal)
    const sampled = motion.pace()
    const target = Number.isFinite(sampled) ? Math.min(1.8, Math.max(1, sampled)) : 1
    const delta = Math.max(0, now - last)
    last = now
    // Smooth the sampled pace with a ~90ms time constant before integrating
    // this frame's delta, so speed changes cannot jump the hand's position.
    const blend = 1 - Math.exp(-delta / 90)
    pace += (target - pace) * blend
    elapsed += delta * pace
    const next = Math.min(1, elapsed / duration, progress + maxStep)
    if (next <= progress) continue
    progress = next
    await render(progress, now)
    check(signal)
  }
}

async function align(effects: BodyEffects, signal: AbortSignal, target: Point, projectedLanding: boolean, initial?: HandSample): Promise<HandSample> {
  // Moving between monitors can change scale and content origin; verify the
  // physical position again after each native move and observed render frame.
  for (let attempt = 0; attempt < 3; attempt++) {
    check(signal)
    const measured = attempt === 0 && initial ? initial : await effects.sample(projectedLanding)
    check(signal)
    if (distance(measured.tip, target) <= tolerance) return measured
    await effects.place(translatedOuter(measured, target))
    await effects.frame(signal)
  }
  const measured = await effects.sample(projectedLanding)
  check(signal)
  if (distance(measured.tip, target) > tolerance) throw new Error('手尖未能对准屏幕目标。')
  return measured
}

async function walkBetween(effects: BodyEffects, signal: AbortSignal, from: Point, to: Point, returning = false, motion?: MotionContext): Promise<void> {
  const travel = distance(from, to)
  if (travel <= tolerance) return
  await animate(effects, signal, Math.max(520, Math.min(1800, travel * 1.2)), p => {
    const progress = p * p * (3 - 2 * p)
    effects.walk(travel * progress / 90, returning)
    check(signal)
    return effects.place(interpolate(from, to, progress))
  }, 1, motion)
  effects.walk()
  await effects.frame(signal)
}

async function travelBetween(effects: BodyEffects, signal: AbortSignal, from: Point, to: Point, style?: TravelStyle, returning = false, motion?: MotionContext, useAnchors = false, tracking?: FlowTracking, incoming?: ContactFlow['carry']): Promise<void> {
  if (effects.relocate) {
    await effects.relocate(from, to, signal)
    if (returning) {
      await track(effects, tracking)
      await yieldBody(effects, signal, tracking)
    }
    return
  }
  if (style !== 'walk' && effects.swingSpace && effects.swing && distance(from, to) > tolerance) {
    const space = await effects.swingSpace(from, to).catch(() => undefined)
    check(signal)
    let routes: ReturnType<typeof anchorRoute> = []
    if (space) {
      if (motion && useAnchors) routes = anchorRoute(from, to, space, motion.anchors)
      if (!routes.length && (style === 'swing' || distance(from, to) / space.scale >= 360)) {
        const route = createSwingPath(from, to, space)
        if (route) routes = [route]
      }
    }
    if (routes.length) {
      const total = routes.reduce((sum, route) => sum + route.duration, 0)
      if (total > 0) {
        const locate = (progress: number) => {
          let elapsed = progress * total
          for (let index = 0; index < routes.length; index++) {
            const route = routes[index]!
            if (elapsed <= route.duration || index === routes.length - 1) {
              return { route, progress: route.duration > 0 ? Math.min(1, elapsed / route.duration) : 1 }
            }
            elapsed -= route.duration
          }
          return { route: routes[routes.length - 1]!, progress: 1 }
        }
        let correction: Point | undefined
        const render = async (progress: number, time?: number) => {
          if (returning) await yieldBody(effects, signal, tracking)
          const { route, progress: local } = locate(progress)
          const position = route.position(local)
          const dx = effects.clipOffset?.(progress, route.direction, space!.scale) ?? 0
          let outer = { x: position.x + dx, y: position.y }
          if (correction) {
            const p = Math.min(1, progress / .2)
            const remaining = 1 - p * p * (3 - 2 * p)
            const tangent = 520 * p * (1 - p) * (1 - p)
            outer = { x: outer.x + correction.x * remaining + (incoming?.velocity.x ?? 0) * tangent,
              y: outer.y + correction.y * remaining + (incoming?.velocity.y ?? 0) * tangent }
          }
          await effects.place(outer)
          check(signal)
          await effects.swing!({ progress, returning, direction: route.direction, anchor: route.anchor })
          if (!correction && (incoming || (!returning && time === undefined))) {
            const synchronousOffset = !returning && time === undefined ? effects.takeCarryOffset?.() : undefined
            if (synchronousOffset) correction = synchronousOffset
            else if (incoming) {
              const rendered = effects.bodySample ? await effects.bodySample() : { hip: outer }
              correction = { x: incoming.hip.x - rendered.hip.x, y: incoming.hip.y - rendered.hip.y }
            }
            if (correction) await effects.place({ x: outer.x + correction.x, y: outer.y + correction.y })
          }
          if (returning && time !== undefined) await track(effects, tracking, time)
        }
        try {
          await effects.swing!({ progress: 0, returning, direction: routes[0].direction, anchor: routes[0].anchor })
          await render(0)
          await animate(effects, signal, 2600, render)
          await effects.frame(signal)
        } finally {
          if (!tracking?.flow.yielded) await effects.swing(null)
        }
        if (effects.clipOffset) await effects.place(to)
        await effects.frame(signal)
        return
      }
    }
  }
  // Walking and reduced-motion keep their established movement strategy.
  // A queued action may take over only after this grounded trip finishes.
  if (incoming) effects.walk(0, returning)
  await walkBetween(effects, signal, from, to, returning, motion)
  if (returning) await track(effects, tracking)
  if (returning) await yieldBody(effects, signal, tracking)
}

/** The same frame loop drives the pose, window coordinates and physical contact. */
export async function runContact(
  target: Point,
  signal: AbortSignal,
  effects: BodyEffects,
  onContact: () => Promise<void>,
  travel?: TravelStyle,
  motion?: MotionContext,
  flow?: ContactFlow,
  ending: 'stay' | 'return' = 'stay',
  drag?: Point,
  gesture?: ContactGesture,
): Promise<void> {
  const style = contactTiming(gesture)
  const held = flow?.holding && (gesture?.kind === 'move' || gesture?.kind === 'mouse_up')
  // Until enter succeeds, only the previous owner has references to the
  // frozen SVG arm. It must also be able to clean up a failed acquisition.
  let inheritedRelease = held ? flow?.release : undefined
  let passthrough = Boolean(held)
  if (flow?.holding) flow.holding = false
  let recoveryPosition: Point | undefined
  let preservePosition = false
  let releaseTarget = target
  const incoming = flow?.carry
  const tracking: FlowTracking | undefined = flow ? { flow, velocity: incoming?.velocity ?? { x: 0, y: 0 } } : undefined
  const phase = (value: Parameters<ContactFlow['phase']>[0]) => {
    effects.phase?.(value)
    if (value !== 'handoff' && value !== 'holding') motion?.phase(value)
    flow?.phase(value)
  }
  try {
    check(signal)
    if (![target.x, target.y].every(Number.isFinite)) throw new Error('触达坐标无效。')
    if (drag && ![drag.x, drag.y].every(Number.isFinite)) throw new Error('拖拽终点无效。')
    await effects.enter(target)
    if (held && flow) flow.release = inheritedRelease = undefined
    check(signal)
    const initial = held ? await effects.sample(false)
      : incoming && effects.projectLanding ? await effects.projectLanding() : await effects.sample(true)
    if (motion && !motion.home) motion.home = { x: initial.outer.x, y: initial.outer.y }
    if (flow && !flow.home) flow.home = { ...(motion?.home ?? initial.outer) }
    check(signal)
    // While already gripping, the contact is the object being held. The
    // native move/up will relocate the cursor only after this notification.
    const contactPoint = held ? incoming?.grip : target
    if (!contactPoint) throw new Error('无法确认上次抓取的位置。')
    if (!held) {
      const outerTarget = translatedOuter(initial, target)
      phase('moving')
      await travelBetween(effects, signal, initial.outer, outerTarget, travel, false, motion, Boolean(motion), tracking, incoming)
      phase('reaching')
      await animate(effects, signal, style ? 145 : 200, p => effects.pose(style ? -((1 - p) ** 2) : p - 1), 1, motion)
      await align(effects, signal, target, true)
    }
    phase('touching')
    if (!held) {
      passthrough = true
      await effects.passthrough(true, target)
      check(signal)
      await animate(effects, signal, style?.strike ?? 170, p => effects.pose(style ? p * p : p))
      await effects.frame(signal)
    }
    let touchdown = held ? initial : await effects.sample(false)
    check(signal)
    if (distance(touchdown.tip, contactPoint) > tolerance) throw new Error('手尖没有触达目标。')
    await effects.passthrough(true, contactPoint)
    check(signal)

    // The physical touchdown is confirmed. This callback is the only place
    // that may perform the real operation; it runs once and cancellation
    // before this point never replays it.
    if (drag) {
      // Native execution owns every drag movement. Hold this measured pose
      // until its release receipt, then read the window it actually moved.
      preservePosition = true
      let contactFailed = false
      try {
        const released = onContact()
        phase('dragging')
        await released
      } catch (error) {
        contactFailed = true
        throw error
      } finally {
        try {
          const outer = effects.outerPosition ? await effects.outerPosition() : (await effects.sample(false)).outer
          if (![outer.x, outer.y].every(Number.isFinite)) throw new Error('无法读取拖拽后的角色位置。')
          recoveryPosition = { ...outer }
          releaseTarget = { x: target.x + outer.x - touchdown.outer.x, y: target.y + outer.y - touchdown.outer.y }
          if (flow) { flow.home = { ...outer }; flow.carry = undefined }
          if (motion) motion.home = { ...outer }
          if (tracking) tracking.velocity = { x: 0, y: 0 }
          preservePosition = false
        } catch (error) {
          // Cleanup must never restore the pre-drag home when sampling fails.
          if (!contactFailed) throw error
        }
      }
    } else await onContact()
    if (held || gesture?.kind === 'mouse_down') {
      releaseTarget = flow?.cursor ?? target
      // Held move/up only relocate the native cursor. The window and grip
      // stayed frozen during the receipt, so reuse their measured origin.
      touchdown = await align(effects, signal, releaseTarget, false, held ? touchdown : undefined)
    }
    if (!drag && ending === 'stay') {
      // The measured contact position is stable; a carried hip or clip offset
      // only belongs to the transition and must never become the next home.
      recoveryPosition = { ...touchdown.outer }
      if (flow) flow.home = { ...recoveryPosition }
      if (motion) motion.home = { ...recoveryPosition }
    }
    if (flow && (gesture?.kind === 'mouse_down' || (held && gesture?.kind === 'move'))) {
      await track(effects, tracking)
      check(signal)
      if (flow.carry) flow.carry.grip = { ...touchdown.tip }
      flow.release = async () => {
        flow.holding = false
        flow.release = undefined
        try { await effects.passthrough(false) }
        finally { await effects.restore(true, recoveryPosition) }
      }
      flow.holding = flow.yielded = true
      phase('holding')
      return
    }
    await effects.passthrough(false)
    passthrough = false
    check(signal)

    phase('recovering')
    const release = async (press: number, time: number) => {
      effects.pose(press)
      await track(effects, tracking, time)
      if (flow?.requested && distance((await effects.sample(false)).tip, releaseTarget) > tolerance) {
        await yieldBody(effects, signal, tracking)
      }
    }
    if (style) {
      await animate(effects, signal, style.pause, () => effects.pose(1))
      if (gesture?.kind === 'double_click') {
        // A second visible beat only. The native double click already ran.
        await animate(effects, signal, 85, p => effects.pose((1 - p) ** 2))
        await animate(effects, signal, 70, p => effects.pose(p * p))
        await animate(effects, signal, 65, () => effects.pose(1))
      } else if (gesture?.kind === 'scroll') {
        await animate(effects, signal, 145, p => effects.pose(1, 1 - (1 - p) ** 3))
        await animate(effects, signal, 95, p => effects.pose(1, 1 - p * p))
      }
      await animate(effects, signal, 105, (p, time) => release((1 - p) ** 2, time))
      await animate(effects, signal, 155, (p, time) => release(-p * p * (3 - 2 * p), time))
      return
    }
    if (motion) {
      await animate(effects, signal, 100, () => effects.pose(1), 1, motion)
      await animate(effects, signal, 380, (p, time) => release(1 - p * 2, time), 1, motion)
      await effects.frame(signal)
      check(signal)
      if (ending === 'stay') return
      phase('returning')
      const settled = await effects.sample(false)
      check(signal)
      await travelBetween(effects, signal, settled.outer, flow?.home ?? motion.home ?? initial.outer, travel, true, motion, false, tracking)
      return
    }

    // Give the visible touchdown a beat, then release the reaching pose.
    await animate(effects, signal, 200, () => effects.pose(1))
    await animate(effects, signal, 180, (p, time) => release(1 - p, time))
    await animate(effects, signal, 200, (p, time) => release(-p, time))
    await effects.frame(signal)
    check(signal)
    if (ending === 'stay') return
    const settled = await effects.sample(false)
    check(signal)
    phase('returning')
    await travelBetween(effects, signal, settled.outer, flow?.home ?? initial.outer, travel, true, undefined, false, tracking)
  } catch (error) {
    if (error !== handedOff) throw error
  } finally {
    if (inheritedRelease && flow) {
      flow.release = undefined
      await inheritedRelease()
    } else if (!flow?.holding) {
      try {
        if (passthrough) await effects.passthrough(false)
      } finally {
        await effects.restore(preservePosition || (flow?.yielded && !signal.aborted) ? false : true, recoveryPosition)
      }
    }
  }
}

async function desktopEffects(stage: HTMLElement, onLayout: () => void, motion?: MotionContext, flow?: ContactFlow, gesture?: ContactGesture, drag?: Point): Promise<BodyEffects> {
  const { getCharacter } = await import('./characters/registry.ts')
  const definition = getCharacter(stage.dataset.characterModel)
  if (!definition) throw new Error('当前角色缺少可测量的触点。')
  return definition.createEffects(stage, onLayout, motion, flow, gesture, drag)
}

let busy = false

export async function performContact(
  stage: HTMLElement,
  target: Point,
  signal: AbortSignal,
  onLayout: () => void,
  onContact: () => Promise<void>,
  travel?: TravelStyle,
  motion?: MotionContext,
  flow?: ContactFlow,
  drag?: Point,
  gesture?: ContactGesture,
): Promise<void> {
  if (busy) throw new Error('角色正在执行其他动作。')
  busy = true
  try {
    check(signal)
    const effects = await desktopEffects(stage, onLayout, motion, flow, gesture, drag)
    const localAbort = new AbortController()
    const abort = () => localAbort.abort()
    const onVisibility = () => { if (document.visibilityState !== 'visible') abort() }
    signal.addEventListener('abort', abort, { once: true })
    window.addEventListener('beforeunload', abort, { once: true })
    document.addEventListener('visibilitychange', onVisibility)
    if (signal.aborted) abort()
    onVisibility()
    try {
      await runContact(target, localAbort.signal, effects, onContact, travel, motion, flow, 'stay', drag, gesture)
    } finally {
      signal.removeEventListener('abort', abort)
      window.removeEventListener('beforeunload', abort)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  } finally {
    busy = false
  }
}
