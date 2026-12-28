// MiniSkydive console_ui colors, extended to cover the remaining parser names.
const palette: Record<string, string> = {
  coral: '#FF685C', amber: '#FFB547', gold: '#F5C451', sky: '#38BDF8', cyan: '#22D3EE',
  mint: '#34D399', emerald: '#10B981', green: '#22C55E', rose: '#F472B6', pink: '#EC4899',
  red: '#EF4444', violet: '#A78BFA', purple: '#9333EA', blue: '#3B82F6', orange: '#FB923C',
  yellow: '#FACC15', white: '#F8FAFC', ink: '#162235', black: '#111827', gray: '#94A3B8',
  crimson: '#DC143C', maroon: '#800000', lime: '#84CC16', magenta: '#FF00FF', peach: '#FFDAB9',
  teal: '#0D9488', indigo: '#4F46E5', navy: '#000080', brown: '#A52A2A', chocolate: '#D2691E',
  tan: '#D2B48C', beige: '#F5F5DC', cream: '#FFFDD0', grey: '#94A3B8', silver: '#C0C0C0',
}

function inkColor(value: unknown) {
  if (typeof value !== 'string') return palette.coral
  if (/^#[0-9a-f]{6}$/i.test(value)) return value
  const name = value.toLowerCase()
  return Object.hasOwn(palette, name) ? palette[name] : palette.coral
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function point(value: unknown): value is [number, number] {
  return Array.isArray(value) && finite(value[0]) && finite(value[1])
}

const svgNS = 'http://www.w3.org/2000/svg'

function render(shape: string, p: Record<string, unknown>, color: string) {
  const w = finite(p.frame_w) && p.frame_w > 0 ? p.frame_w : 0
  const h = finite(p.frame_h) && p.frame_h > 0 ? p.frame_h : 0
  if (shape === 'label' || shape === 'caption') {
    if (typeof p.text !== 'string' || !p.text.trim()) return
    const el = document.createElement('div')
    el.className = shape
    el.textContent = p.text
    if (shape === 'caption') return el

    const x = w && finite(p.x) ? p.x / w : p.nx
    const y = h && finite(p.y) ? p.y / h : p.ny
    if (!finite(x) || !finite(y)) return
    el.style.setProperty('--x', `${100 * x}vw`)
    el.style.setProperty('--y', `${100 * y}vh`)
    el.style.color = color
    const [r, g, b] = color.slice(1).match(/../g)!.map(hex => parseInt(hex, 16))
    el.dataset.bg = p.bg === false ? 'off' : (r * 0.299 + g * 0.587 + b * 0.114 > 128 ? 'dark' : 'light')
    return el
  }

  if (shape !== 'pen' && shape !== 'marker' && shape !== 'path') return
  // Each stroke retains its own capture frame. SVG maps it into the entire primary
  // monitor, including after a resize. Native path events only have pixel points.
  const pixels = w && h && Array.isArray(p.points) && p.points.length >= 2
  const points = pixels ? p.points : p.norm_points
  if (!Array.isArray(points) || points.length < 2 || !points.every(point)) return
  const width = w || window.innerWidth
  const height = h || window.innerHeight
  const svg = document.createElementNS(svgNS, 'svg')
  svg.setAttribute('class', shape)
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
  svg.setAttribute('preserveAspectRatio', 'none')
  const line = document.createElementNS(svgNS, 'polyline')
  line.setAttribute('points', points.map(([x, y]) => pixels ? `${x},${y}` : `${x * width},${y * height}`).join(' '))
  line.setAttribute('stroke', color)
  line.setAttribute('stroke-width', String(finite(p.width) && p.width > 0 ? p.width : shape === 'marker' ? 18 : 6))
  line.setAttribute('pathLength', '1')
  svg.append(line)
  return svg
}

export function createInkScene(root: HTMLElement) {
  const timers = new Map<Element, number>()
  function remove(el: Element) {
    window.clearTimeout(timers.get(el))
    timers.delete(el)
    el.remove()
  }

  function draw(payload: unknown) {
    if (!record(payload) || typeof payload.shape !== 'string') return
    if (payload.shape === 'clear') {
      for (const el of timers.keys()) remove(el)
      return
    }
    if (!record(payload.params)) return
    const el = render(payload.shape, payload.params, inkColor(payload.color))
    if (!el) return
    if (payload.shape === 'caption') {
      const previous = root.querySelector('.caption')
      if (previous) remove(previous)
    }
    const ttl = finite(payload.ttl_ms) && payload.ttl_ms > 0 ? payload.ttl_ms : 10_000
    root.append(el)
    timers.set(el, window.setTimeout(() => remove(el), Math.min(ttl, 2_147_483_647)))
  }
  return { draw }
}
