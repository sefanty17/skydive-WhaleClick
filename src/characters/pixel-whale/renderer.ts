import type { CharacterRenderer } from '../../character.ts'
import type { Mood } from '../../model-moods.ts'
import type { Point } from '../../travel.ts'
import { draw, geometry, height, width } from './draw.ts'
import { actionPose, idlePose, join, rest, stationPose, travelPose,
  type Facing, type Gesture, type Phase, type Pose, type Route } from './motion.ts'

export interface WhaleRenderer extends CharacterRenderer {
  canvas: HTMLCanvasElement
  begin(face: Facing, gesture: Gesture, grasp: boolean): void
  nextRoute(): Route
  travel(route: Route, progress: number, bend: number): void
  pose(press: number, sweep: number, recovering: boolean): void
  sample(projected: boolean): { center: Point; tip: Point; visible: boolean }
  station(kind: string, phase: Phase, progress: number): void
  idle(): void
}

const instances = new WeakMap<HTMLElement, WhaleRenderer>()
export function getWhale(stage: HTMLElement) {
  const canvas = stage.querySelector<HTMLCanvasElement>('[data-pixel-whale]')
  return instances.get(stage) ?? (canvas && instances.get(canvas)) ?? null
}

export function mountWhale(host: HTMLElement): WhaleRenderer {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  canvas.dataset.pixelWhale = ''
  canvas.setAttribute('aria-hidden', 'true')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('像素鲸鱼画布初始化失败。')
  ctx.imageSmoothingEnabled = false
  host.append(canvas)

  let face: Facing = -1
  let mood: Mood = 'idle'
  let gaze = 0
  let route: Route = 'swim'
  let gesture: Gesture
  let grasp = false
  let last = rest(face)
  let actual = draw(ctx, last)
  let departure = last
  let idleSince = performance.now()
  let lastIdle = idleSince
  let raf = 0
  let disposed = false

  function paint(p: Pose, station?: ReturnType<typeof stationPose>) {
    if (disposed) return
    last = p
    actual = draw(ctx!, p, station)
  }

  // Only idle needs its own clock. The shared player paints action frames
  // synchronously, so a held nose or nib cannot drift during a native receipt.
  function float(time: number) {
    if (disposed) return
    if (time - lastIdle >= 48) {
      lastIdle = time
      paint(join(departure, idlePose(face, time / 1000, mood, gaze), (time - idleSince) / 180))
    }
    raf = requestAnimationFrame(float)
  }
  function stopIdle() {
    if (raf) cancelAnimationFrame(raf)
    raf = 0
  }

  const renderer: WhaleRenderer = {
    canvas,
    setMood(value) { mood = value },
    lookAt(_x, y) { gaze = y },
    begin(next, action, grabbing) {
      stopIdle()
      departure = last
      face = next
      gesture = action
      grasp = grabbing
    },
    nextRoute() {
      const next = route
      route = route === 'swim' ? 'dive' : 'swim'
      return next
    },
    travel(mode, p, bend) {
      canvas.dataset.route = mode
      paint(travelPose(departure, face, mode, p, bend))
      if (p === 1) departure = last
    },
    pose(press, sweep, recovering) {
      const p = actionPose(face, gesture, grasp, press, sweep, recovering)
      paint(!recovering && press < 0 ? join(departure, p, (1 + press) * 2) : p)
    },
    sample(projected) {
      // Plan from the final pose, confirm from the geometry actually painted.
      const g = projected ? geometry(actionPose(face, gesture, grasp, 1, 0, false)) : actual
      const box = canvas.getBoundingClientRect()
      const point = (v: Point) => ({
        x: box.left + v.x * box.width / width,
        y: box.top + v.y * box.height / height,
      })
      return { tip: point(g.tip), center: point(g.center),
        visible: !disposed && g.visible && box.width > 0 && box.height > 0 }
    },
    station(kind, phase, progress) {
      if (raf) { stopIdle(); departure = last }
      const s = stationPose(face, kind, phase, progress)
      paint(phase === 'prepare' ? join(departure, s.pose, progress * 2) : s.pose, s)
    },
    idle() {
      if (disposed || raf) return
      delete canvas.dataset.route
      if (last.water) paint(rest(face))
      departure = last
      idleSince = performance.now()
      raf = requestAnimationFrame(float)
    },
    destroy() {
      disposed = true
      stopIdle()
      instances.delete(host)
      instances.delete(canvas)
      canvas.remove()
    },
  }
  instances.set(canvas, renderer)
  instances.set(host, renderer)
  renderer.idle()
  return renderer
}
