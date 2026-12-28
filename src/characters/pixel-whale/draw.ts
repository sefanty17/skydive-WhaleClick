import { sprite } from './sprite.ts'
import type { Pose, stationPose } from './motion.ts'

export const width = 96
export const height = 80
const blue = '#4d6bfe'
const white = '#ffffff'
const spray = '#40bbff'
const deep = '#243fbc'
const surface = 60
type Station = ReturnType<typeof stationPose>
type Rect = (x: number, y: number, w: number, h: number, color: string) => void

// Vertical spans keep every edge on the grid, even when the tail changes angle.
const columns = Array.from({ length: 48 }, (_, x) => {
  const spans = []
  for (let y = 0; y < sprite.length;) {
    const start = y
    const pixel = sprite[y][x]
    while (sprite[y]?.[x] === pixel) y++
    if (pixel !== '.') spans.push({ start, end: y, color: pixel === 'W' ? white : blue })
  }
  return spans
})

export function geometry(p: Pose) {
  const w = Math.round(p.width)
  const x = width / 2 + (p.face === 1 ? Math.round(p.reach) - 1 : -Math.round(p.reach))
  const y = height / 2 + Math.round(p.y)
  const pen = Math.round(6 * (p.pen ?? 0))
  return {
    w, x, y, pen,
    tip: { x: x + p.face * pen + .5, y: y + pen + .5 },
    center: { x: x - p.face * Math.round(w * .42) + .5, y: y + Math.round(p.tilt * .45) + .5 },
    visible: !p.water || y < surface,
  }
}

export function draw(ctx: CanvasRenderingContext2D, p: Pose, station?: Station) {
  const g = geometry(p)
  const { x, y, w, pen } = g
  const rect: Rect = (a, b, sx, sy, color) => {
    ctx.fillStyle = color
    ctx.fillRect(Math.round(a), Math.round(b), sx, sy)
  }
  ctx.clearRect(0, 0, width, height)
  const clip = p.water ? surface : height
  for (let i = 0; i < w; i++) {
    const u = Math.floor((i + .5) * 48 / w)
    const col = x - p.face * i
    const baseline = y + p.tilt * u / 47
    // The flukes hinge at the tail stock. The eye blinks independently.
    const boundary = (row: number) => Math.min(clip, Math.round(baseline + .5
      + (row - 17.5) * p.height / 35
      + (u >= 32 ? p.tail * Math.min(1, Math.max(0, (15 - row) / 10)) : 0)))
    for (const span of columns[u]) {
      const top = boundary(span.start)
      const bottom = boundary(span.end)
      if (bottom > top) rect(col, top, 1, bottom - top,
        p.blink && u === 25 && span.start === 17 ? blue : span.color)
    }
  }

  if (p.water && p.water < 1) {
    const spread = Math.round(28 * Math.sin(Math.PI * p.water))
    for (const side of [-1, 1]) {
      rect(48 + side * spread - 8, surface, 16, 1, spray)
      rect(48 + side * (spread + 6) - 3, surface + 2, 6, 1, blue)
      rect(48 + side * (spread + 4), surface - spread / 3, 2, 2, spray)
      rect(48 + side * (spread + 9), surface - spread / 5, 1, 1, blue)
    }
  }
  if (p.wake && p.wake > .3) {
    const length = Math.round(p.wake * 9)
    const tail = x - p.face * (w + 3)
    rect(tail - (p.face === 1 ? length : 0), 41, length, 1, spray)
    rect(tail - p.face * 4 - 2, 46, 4, 1, blue)
  }
  if (p.impact) {
    for (const side of [-1, 1]) {
      rect(x + 3 * p.face, y + 4 * side, 2, 2, spray)
      rect(x + 5 * p.face, y + 6 * side, 2, 2, blue)
    }
    rect(x + 7 * p.face - 2, y, 5, 1, blue)
  }
  if (pen) {
    for (let i = -3; i <= pen; i++) {
      rect(x + i * p.face - 1, y + i - 1, 3, 2, i < pen - 1 ? '#ffb445' : deep)
    }
    rect(x + pen * p.face, y + pen, 1, 1, deep)
  }
  if (station) drawStation(rect, station)
  return g
}

const marks: Record<string, string[]> = {
  done: ['      #', '     ##', '#   ## ', '## ##  ', ' ###   ', '  #    '],
  open_app: ['#######', '#     #', '#######', '#     #', '#     #', '#######'],
  open_url: ['  #####', '     ##', '    # #', '   #  #', '  #   #', ' #     ', '#      '],
  escalate: [' ### ', '#   #', '   # ', '  #  ', '     ', '  #  '],
  clear: ['#   #', ' # # ', '  #  ', ' # # ', '#   #'],
  label: ['###### ', '#    ##', '# #   #', '#    ##', '###### '],
  caption: ['#######', '       ', '#####  '],
}

function drawStation(rect: Rect, s: Station) {
  if (s.amount <= .05 || s.kind === 'noop') return
  if (s.keys) {
    const y = 58 + Math.round(8 * (1 - s.amount))
    const cols = Math.ceil(s.amount * 7)
    const active = s.kind === 'type' ? 3 + Math.round(Math.cos(2 * s.t * Math.PI)) : 3
    rect(46 - 3 * cols, y, 4 + 6 * cols, 11, deep)
    for (let i = 0; i < cols; i++) {
      const x = 48 - 3 * cols + 6 * i
      const down = s.beat > .7 && (s.kind === 'hotkey' ? i === 2 || i === 4 : i === active)
      rect(x, y + (down ? 3 : 2), 5, down ? 2 : 3, down ? spray : white)
      rect(x, y + 6, 5, 3, i === 3 ? spray : white)
      if (down) rect(x, y - 4, 5, 4, spray)
    }
    return
  }
  const y = 5 + Math.round((1 - s.amount) * 7)
  if (s.kind === 'pen' || s.kind === 'marker') {
    rect(37, y + 4, Math.round(22 * Math.min(1, s.t)), s.kind === 'pen' ? 1 : 4, spray)
  } else if (s.kind === 'say' || s.kind === 'wait') {
    for (let i = 0; i < 3; i++) {
      const lift = Math.max(0, Math.sin(s.t * Math.PI * 2 - i * 1.4))
      rect(40 + i * 7, y + 4 - 4 * lift, 3, 3, i === 1 ? spray : blue)
    }
  } else {
    const mark = marks[s.kind]
    mark?.forEach((row, i) => [...row].forEach((pixel, j) => {
      if (pixel === '#') rect(48 - row.length + j * 2, y + i * 2, 2, 2, blue)
    }))
  }
}
