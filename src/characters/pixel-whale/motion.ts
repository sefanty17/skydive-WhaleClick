import type { Mood } from '../../model-moods.ts'
import { gestureProfile, type MouseGesture } from '../../mouse-gesture.ts'
import type { PenGesture } from '../../pen-gesture.ts'

export type Facing = 1 | -1
export type Route = 'swim' | 'dive'
export type Phase = 'prepare' | 'strike' | 'perform' | 'release'
export type Gesture = MouseGesture | PenGesture | undefined

// Distances are sprite cells. The nose is the pivot, including on a hard stop.
export type Pose = {
  face: Facing
  reach: number
  y: number
  width: number
  height: number
  tilt: number
  tail: number
  blink?: boolean
  wake?: number
  water?: number
  pen?: number
  impact?: number
}

const wave = (t: number) => Math.sin(Math.PI * t)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
export const rest = (face: Facing): Pose => ({ face, reach: 24, y: 0, width: 48, height: 35, tilt: 0, tail: 0 })

export function idlePose(face: Facing, t: number, mood: Mood, look: number) {
  const p = rest(face)
  const sleep = mood === 'sleep'
  const bob = Math.sin(t * (sleep ? 1.8 : 3.1))
  p.y = bob * (sleep ? 1 : 1.7) + look * 1.5
  p.tilt = -bob - look * 2
  p.tail = Math.sin(t * (sleep ? 2 : 4.3)) * (sleep ? 1 : 2.4)
  p.blink = sleep || t % 4.7 > 4.55
  if (mood === 'drag' || mood === 'point') { p.tilt -= 6; p.tail += 3 }
  if (mood === 'think') { p.y -= 2; p.tilt += 4 }
  if (mood === 'pet' || mood === 'land' || mood === 'happy' || mood === 'wave') {
    const hop = Math.abs(Math.sin(t * 6))
    p.height += 4 * hop - 3
    p.y -= 5 * hop
    p.tail += 3 * Math.cos(t * 12)
  }
  return p
}

// Carry the last visible pose into the next move. Turn edge-on before mirroring.
export function join(from: Pose, to: Pose, t: number): Pose {
  if (t >= 1) return to
  if (t <= 0) return from
  const f = from.face !== to.face ? .46 + .54 * Math.abs(1 - 2 * t) : 1
  return {
    ...to, face: t < .5 ? from.face : to.face, reach: f * mix(from.reach, to.reach, t),
    width: f * mix(from.width, to.width, t), height: mix(from.height, to.height, t) - 8 * (1 - f),
    y: mix(from.y, to.y, t), tilt: mix(from.tilt, to.tilt, t), tail: mix(from.tail, to.tail, t),
    pen: mix(from.pen ?? 0, to.pen ?? 0, t),
  }
}

export function travelPose(from: Pose, face: Facing, route: Route, p: number, bend: number): Pose {
  const pose = rest(face)
  const power = wave(p)
  if (route === 'swim') {
    pose.width += power * 5
    pose.height -= power * 3
    pose.tilt = -9 * bend * power
    pose.y = -pose.tilt / 2 + 1.5 * wave(p * 4)
    pose.tail = 4.5 * wave(5 * p) * power
    pose.wake = power
    return join(from, pose, p * 4)
  }
  // Break a single waterline twice. Turn below the surface, out of sight.
  const depth = 1 - Math.abs(1 - 2 * p)
  pose.face = p < .5 ? from.face : face
  pose.water = depth
  pose.tilt = (p < .5 ? -1 : 1) * 14 * wave(depth)
  pose.y = 42 * depth * depth - pose.tilt / 2 - 6 * wave(depth)
  pose.tail = -5 * wave(depth * 2)
  pose.width -= depth * 7
  return join(from, pose, p * 6)
}

export function actionPose(face: Facing, gesture: Gesture, grasp: boolean,
  press: number, sweep: number, recovering: boolean): Pose {
  const p = rest(face)
  const kind = gesture?.kind
  const pen = kind === 'stroke' || kind === 'circle' || kind === 'ellipse'
  const light = kind === 'move' || kind === 'scroll' || pen || grasp
  const lift = Math.min(1, 1 + press)
  const drive = Math.max(0, press)
  const hit = !recovering && !kind && !grasp ? drive * drive : drive
  const force = light ? .38 : 1
  const load = lift - hit
  const spring = wave(hit) * force
  // Pull away first, dart forward, compress against the target, recoil.
  p.reach += (pen ? 2 : 8) * hit - force * (recovering ? 4 : 6) * load
  p.width += -5 * force * load + 7 * spring - 4 * force * hit
  p.height += 3 * force * load - 4 * spring + 4 * force * hit
  const side = kind === 'right_click' ? 1 : -1
  p.y = side * (kind === 'right_click' ? 7 : 4) * load + (kind === 'middle_click' ? 8 : 1) * hit
  p.tilt = -p.y * 1.6 - 4 * spring + 2 * hit
  p.tail = -4 * load + 5 * hit - 5 * spring
  p.blink = !light && hit > .91
  if (pen) p.pen = lift
  if (!light && hit === 1) p.impact = 1
  if (kind === 'scroll') {
    const { direction } = gestureProfile(gesture)
    p.reach += face * direction.x * sweep * 9
    p.y += direction.y * sweep * 9
    p.tilt -= direction.y * sweep * 8
    p.tail += sweep * 3
  }
  return p
}

export function stationPose(face: Facing, kind: string, phase: Phase, progress: number) {
  const p = rest(face)
  const amount = phase === 'prepare' ? progress : phase === 'release' ? 1 - progress : 1
  const t = phase === 'strike' ? progress : phase === 'perform' ? 1 + progress : phase === 'release' ? 2 : 0
  const beat = kind === 'type' && phase === 'perform' ? Math.cos(progress * 4 * Math.PI)
    : t <= 1 ? t : Math.max(0, 1 - (t - 1) * 3)
  const keys = kind === 'type' || kind === 'press' || kind === 'hotkey'
  if (kind !== 'noop') {
    p.y = amount * (keys ? -4 + 6 * Math.max(0, beat) : -3 - 4 * wave(t / 2))
    p.tilt = amount * (keys ? -2 - 3 * beat : 6 * wave(t / 2))
    p.tail = amount * (keys ? 4 * beat : 4 * wave(2 * t))
    p.blink = kind === 'wait' && t > 1.3 && t < 1.6
  }
  return { pose: p, amount, beat, keys, t, kind }
}
