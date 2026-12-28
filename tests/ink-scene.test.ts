import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createInkScene } from '../src/ink-scene.ts'

// Exercise the real renderer and expiration timers without opening a desktop window.
function scene(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const children: any[] = []
  const make = (tag: string) => ({
    tag, attrs: new Map(), dataset: {}, style: { setProperty(key: string, value: string) { this[key] = value } },
    setAttribute(key: string, value: string) { this.attrs.set(key, value) },
    append(el: unknown) { this.line = el },
    remove() { children.splice(children.indexOf(this), 1) },
  })
  globalThis.window = globalThis
  globalThis.document = {
    createElement: make,
    createElementNS: (_: string, tag: string) => make(tag),
  }
  t.after(() => {
    delete globalThis.window
    delete globalThis.document
  })
  const root = {
    append: (el: unknown) => children.push(el),
    querySelector: (selector: string) => children.find(el => '.' + el.className === selector),
  }
  return { children, ...createInkScene(root) }
}

const frame = { frame_w: 1280, frame_h: 800 }
const line = { ...frame, points: [[20, 40], [640, 400]] }

test('native path retains its own pixel frame, floating points and width', t => {
  const { children, draw } = scene(t)
  draw({ shape: 'path', color: 'gold', ttl_ms: 14000,
    params: { ...frame, width: 4.8, points: [[-2.5, 20], [12.5, 800]] } })
  const [path] = children
  assert.equal(path.attrs.get('viewBox'), '0 0 1280 800')
  assert.equal(path.attrs.get('preserveAspectRatio'), 'none')
  assert.equal(path.line.attrs.get('points'), '-2.5,20 12.5,800')
  assert.equal(path.line.attrs.get('stroke-width'), '4.8')
  assert.equal(path.line.attrs.get('stroke'), '#F5C451')
  t.mock.timers.tick(13999)
  assert.equal(children.length, 1)
  t.mock.timers.tick(1)
  assert.equal(children.length, 0)
})

test('pen and marker use native hex and named colors, and accept normalized fallback points', t => {
  const { children, draw } = scene(t)
  draw({ shape: 'pen', color: '#aa33ee', params: { ...line, width: 2 } })
  draw({ shape: 'marker', color: 'mint', params: { ...frame, norm_points: [[.1, .2], [.5, .5]] } })
  const [pen, marker] = children
  assert.equal(pen.line.attrs.get('stroke'), '#aa33ee')
  assert.equal(pen.line.attrs.get('stroke-width'), '2')
  assert.equal(marker.attrs.get('class'), 'marker')
  assert.equal(marker.line.attrs.get('points'), '128,160 640,400')
  assert.equal(marker.line.attrs.get('stroke'), '#34D399')
})

test('label is text, honors bg and maps coordinates independently of display DPI', t => {
  const { children, draw } = scene(t)
  const text = '<img src=x onerror=alert(1)>'
  draw({ shape: 'label', color: 'ink', params: { ...frame, x: 640, y: 200, text, bg: false } })
  const [label] = children
  assert.equal(label.textContent, text)
  assert.equal(label.style['--x'], '50vw')
  assert.equal(label.style['--y'], '25vh')
  assert.equal(label.dataset.bg, 'off')
  draw({ shape: 'label', color: 'white', params: { nx: .5, ny: .25, text } })
  assert.equal(children[1].dataset.bg, 'dark')
})

test('caption replacement, independent expiry, clear and late events leave only current items', t => {
  const { children, draw } = scene(t)
  draw({ shape: 'caption', params: { text: 'old' }, ttl_ms: 100 })
  draw({ shape: 'pen', params: line, ttl_ms: 120 })
  draw({ shape: 'caption', params: { text: 'new' }, ttl_ms: 180 })
  assert.equal(children.length, 2)
  t.mock.timers.tick(120)
  assert.deepEqual(children.map(item => item.textContent), ['new'])
  draw({ shape: 'marker', params: line })
  draw({ shape: 'clear', params: {}, auto: true })
  assert.equal(children.length, 0)
  draw({ shape: 'caption', params: { text: 'after clear' } })
  t.mock.timers.tick(100)
  assert.equal(children[0].textContent, 'after clear')
  t.mock.timers.tick(9900)
  assert.equal(children.length, 0)
})

test('malformed entries skip only themselves and unsafe paint values cannot create URL references', t => {
  const { children, draw } = scene(t)
  draw({ shape: 'caption', params: { text: 'keep' } })
  draw({ shape: 'caption', params: { text: 0 } })
  draw({ shape: 'path', params: { ...frame, points: [[1, 2], null] } })
  draw({ shape: 'pen', params: line, color: 'url(https://example.invalid)' })
  assert.equal(children.length, 2)
  assert.equal(children[0].textContent, 'keep')
  assert.equal(children[1].line.attrs.get('stroke'), '#FF685C')
})
