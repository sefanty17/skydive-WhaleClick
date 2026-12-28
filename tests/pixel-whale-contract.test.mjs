import test from 'node:test'
import assert from 'node:assert/strict'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { mountWhale } from '../src/characters/pixel-whale/renderer.ts'
import { createWhaleEffects } from '../src/characters/pixel-whale/effects.ts'
import { runContact } from '../src/body.ts'
import { createAnimationPlayer } from '../src/animation-player.ts'

const close = (a, b, tolerance = 2) => assert.ok(Math.hypot(a.x - b.x, a.y - b.y) <= tolerance,
  `${JSON.stringify(a)} must be within ${tolerance}px of ${JSON.stringify(b)}`)
const flush = () => new Promise(resolve => setImmediate(resolve))
const request = (token, kind = 'click', x = -300, y = 700) => ({ id: 42, token, x, y,
  ...(kind === 'click' ? {} : { gesture: { kind, ...(kind === 'scroll' ? { dx: 0, dy: -3 } : {}) } }) })

// Browser drawing primitives, display geometry and native IPC are isolated.
// The production whale renderer, adapter, runContact and player run unchanged.
function fixture(t, scale = 1.5) {
  let now = 1000
  let outer = { x: -1000, y: 80 }
  let rafId = 0
  const raf = new Map()
  const globals = new Map()
  const calls = [], moves = [], drawings = [], reports = [], events = [], errors = []
  let reportHook = () => {}
  const context = new Proxy({
    clearRect() { drawings.push({ rectangles: [], colors: new Set() }) },
    fillRect(...rectangle) {
      if (!drawings.length) drawings.push({ rectangles: [], colors: new Set() })
      drawings.at(-1).rectangles.push(rectangle)
      drawings.at(-1).colors.add(context.fillStyle)
    },
  }, { get(target, key) { return target[key] ?? (() => {}) } })
  const canvas = {
    dataset: {}, style: { setProperty(name, value) { this[name] = value } }, isConnected: true,
    setAttribute() {}, getContext: () => context,
    // The CSS transform and native display scale are deliberately independent.
    getBoundingClientRect: () => ({ x: 300, y: 200, left: 300, top: 200, width: 240, height: 200, right: 540, bottom: 400 }),
    remove() { this.isConnected = false },
  }
  const stage = {
    dataset: { characterModel: 'pixel-whale' }, style: {},
    append() {}, appendChild() {}, closest: () => stage,
    querySelector: selector => selector.includes('pixel-whale') || selector.includes('pixelWhale') || selector === 'canvas' ? canvas : null,
  }
  const documentEvents = new EventTarget()
  function global(name, value) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  const requestFrame = callback => { raf.set(++rafId, callback); return rafId }
  const cancelFrame = id => raf.delete(id)
  global('window', { innerWidth: 1200, innerHeight: 900, devicePixelRatio: scale,
    crypto: globalThis.crypto, requestAnimationFrame: requestFrame, cancelAnimationFrame: cancelFrame,
    matchMedia: () => ({ matches: false }) })
  global('document', { visibilityState: 'visible', createElement: () => canvas,
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents) })
  global('getComputedStyle', element => ({ display: 'block', visibility: 'visible', opacity: '1', ...element.style }))
  global('requestAnimationFrame', requestFrame)
  global('cancelAnimationFrame', cancelFrame)
  global('isTauri', true)
  t.mock.method(performance, 'now', () => now)
  mockWindows('main')
  mockIPC((command, args) => {
    switch (command) {
      case 'plugin:window|outer_position': return { ...outer }
      case 'plugin:window|inner_position': return { x: outer.x + 8, y: outer.y + 12 }
      case 'plugin:window|scale_factor': return scale
      case 'plugin:window|monitor_from_point': return {
        name: 'isolated', scaleFactor: scale, position: { x: -4000, y: -2000 },
        size: { width: 8000, height: 4000 }, workArea: { position: { x: -4000, y: -2000 }, size: { width: 8000, height: 4000 } },
      }
      case 'plugin:window|set_position': {
        const p = args.value.position
        outer = { x: p.x, y: p.y }
        moves.push({ ...outer, visible: whale.sample(false).visible, route: canvas.dataset.route })
        return
      }
      case 'body_passthrough': calls.push({ ...args }); return
      default: throw new Error(`Unexpected native command: ${command}`)
    }
  })
  const whale = mountWhale(stage)
  const physical = () => {
    const local = whale.sample(false)
    return { x: outer.x + 8 + local.tip.x * scale, y: outer.y + 12 + local.tip.y * scale }
  }
  const player = createAnimationPlayer({
    async perform(req, signal, contact, flow) {
      const effects = await createWhaleEffects(stage, () => {}, undefined, flow, req.gesture, req.drag)
      return runContact(req, signal, effects, contact, 'swing', undefined, flow, 'stay', req.drag, req.gesture)
    },
    async report(req, reached) {
      reports.push({ token: req.token, reached, tip: physical(), route: canvas.dataset.route,
        visible: whale.sample(false).visible, outer: { ...outer } })
      await reportHook(req, reached)
      return { x: req.x, y: req.y }
    },
    onMotion(event) { events.push(event) }, onChange() {}, onError(error) { errors.push(error) },
  })
  const owner = {}
  player.begin(owner)
  t.after(async () => {
    player.cancel()
    await flush()
    whale.destroy()
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })
  async function tick(elapsed = 40) {
    await flush()
    now += elapsed
    const callbacks = [...raf.values()]
    raf.clear()
    callbacks.forEach(callback => callback(now))
    await flush()
  }
  async function until(predicate) {
    for (let i = 0; i < 300 && !predicate(); i++) await tick()
    assert.ok(predicate(), `animation boundary missing: ${errors.map(String)} / ${JSON.stringify(events)}`)
  }
  async function finish(promise) {
    let done = false, failure
    promise.then(() => { done = true }, error => { failure = error; done = true })
    await until(() => done)
    if (failure) throw failure
  }
  return { whale, canvas, stage, player, owner, calls, moves, drawings, reports, events, errors,
    tick, until, finish, physical, outer: () => ({ ...outer }),
    nativeMove(point) { outer = { ...point } }, reportHook(value) { reportHook = value } }
}

for (const scale of [1, 1.5, 2]) test(`whale uses the drawn CSS contact at ${scale} physical display scale`, async t => {
  const f = fixture(t, scale)
  const effects = await createWhaleEffects(f.stage, () => {})
  await effects.enter({ x: -300, y: 700 })
  effects.pose(0)
  await f.tick()
  const actual = await effects.sample(false)
  const projected = await effects.sample(true)
  close(actual.tip, f.physical())
  assert.ok(Math.hypot(actual.tip.x - projected.tip.x, actual.tip.y - projected.tip.y) > 1,
    'future landing geometry cannot substitute for the currently drawn contact')
  assert.ok(f.drawings.some(d => d.rectangles.length > 0))
  assert.ok(f.drawings.every(d => d.rectangles.every(r => r.every(Number.isInteger))),
    'pixel drawing must use integral rectangle edges')
  f.canvas.isConnected = false
  await assert.rejects(effects.sample(false), /不可见/)
  f.canvas.isConnected = true
  f.canvas.style.visibility = 'hidden'
  await assert.rejects(effects.sample(false), /不可见/)
  delete f.canvas.style.visibility
  await effects.restore()
})

test('whale arc has visible intermediate positions; dive moves its native window only after disappearing', async t => {
  const f = fixture(t, 1)
  const effects = await createWhaleEffects(f.stage, () => {})
  await effects.enter({ x: 100, y: 700 })
  const routes = new Set()
  for (let i = 0; i < 2; i++) {
    const from = f.outer(), to = { x: from.x + (i ? -1000 : 1000), y: from.y }
    const start = f.moves.length
    await f.finish(effects.relocate(from, to, new AbortController().signal))
    const moved = f.moves.slice(start)
    const route = f.canvas.dataset.route
    routes.add(route)
    close(f.outer(), to)
    if (route === 'swim') {
      assert.ok(moved.some(p => Math.abs(p.y - from.y) > 10 && p.visible), 'swim must follow a visible arc')
    } else {
      assert.equal(route, 'dive')
      assert.ok(moved.length > 0)
      assert.ok(moved.every(p => !p.visible), 'dive must hide all pixels before changing native position')
    }
    assert.equal(f.whale.sample(false).visible, true)
  }
  assert.deepEqual([...routes].sort(), ['dive', 'swim'])
  assert.deepEqual(f.calls, [], 'relocation never dispatches native input')
  await f.finish(effects.restore())
})

test('mouse gestures notify once at the visible measured touch and duplicate tokens never replay', async t => {
  const f = fixture(t)
  const kinds = ['click', 'double_click', 'right_click', 'middle_click', 'move', 'scroll']
  for (const [index, kind] of kinds.entries()) {
    const req = request(index + 1, kind, index % 2 ? -1000 : -300, 700)
    await f.finish(f.player.play(f.owner, req))
    await f.player.play(f.owner, req)
    const report = f.reports.at(-1)
    assert.equal(report.token, req.token)
    assert.equal(report.reached, true)
    assert.equal(report.visible, true)
    close(report.tip, req)
    const settled = f.outer()
    for (let i = 0; i < 4; i++) await f.tick()
    close(f.outer(), settled, 0)
  }
  assert.equal(f.reports.length, kinds.length)
  assert.deepEqual(f.errors, [])
  assert.equal(f.stage.dataset.bodyContact, undefined)
  assert.equal(f.player.busy, false)
})

test('cancel before touch restores the confirmed position and never posts a late contact', async t => {
  const f = fixture(t)
  const home = f.outer()
  const playing = f.player.play(f.owner, request(1, 'click', 1700, 700))
  await f.until(() => f.moves.length > 0)
  assert.equal(f.reports.length, 0)
  f.player.cancel()
  await f.finish(playing)
  for (let i = 0; i < 6; i++) await f.tick()
  assert.deepEqual(f.reports, [])
  assert.deepEqual(f.errors, [])
  close(f.outer(), home)
  assert.equal(f.calls.some(c => c.enabled), false)
  assert.equal(f.stage.dataset.bodyContact, undefined)
})

test('down, native move and up preserve the measured grip until their individual receipts', async t => {
  const f = fixture(t)
  const sequence = [request(1, 'mouse_down'), request(2, 'move', -850, 550), request(3, 'mouse_up', -650, 600)]
  for (const req of sequence) {
    await f.finish(f.player.play(f.owner, req))
    await f.player.play(f.owner, req)
  }
  assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true], [2, true], [3, true]])
  close(f.reports[0].tip, sequence[0])
  close(f.reports[1].tip, sequence[0])
  close(f.reports[2].tip, sequence[1])
  assert.equal(f.calls.filter(c => !c.enabled).length, 1, 'only release restores window input')
  assert.deepEqual(f.errors, [])
  assert.equal(f.player.busy, false)
  assert.equal(f.stage.dataset.bodyContact, undefined)
})

for (const quickNext of [false, true]) test(`native drag recovers at the actual release${quickNext ? ' and hands off' : ''}`, async t => {
  const f = fixture(t)
  const receipt = Promise.withResolvers()
  f.reportHook(req => req.token === 1 ? receipt.promise : undefined)
  const drag = { ...request(1), drag: { x: 100, y: 850 } }
  const playing = f.player.play(f.owner, drag)
  await f.until(() => f.events.some(e => e.phase === 'dragging'))
  const grabbed = f.outer()
  for (let step = 1; step <= 5; step++) {
    f.nativeMove({ x: grabbed.x + 400 * step / 5, y: grabbed.y + 150 * step / 5 })
    await f.tick(31)
    close(f.physical(), { x: drag.x + 400 * step / 5, y: drag.y + 150 * step / 5 })
  }
  assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true]])
  const released = f.outer(), afterRelease = f.moves.length
  receipt.resolve()
  await f.until(() => f.events.some(e => e.phase === 'recovering'))
  close(f.outer(), released)
  const next = quickNext ? f.player.play(f.owner, request(2, 'click', -700, 500)) : undefined
  await f.finish(Promise.all([playing, next]))
  if (quickNext) {
    assert.ok(f.events.some(e => e.token === 1 && e.phase === 'handoff'))
    assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true], [2, true]])
    close(f.reports[1].tip, request(2, 'click', -700, 500))
  } else {
    for (let i = 0; i < 5; i++) await f.tick()
    close(f.outer(), released, 0)
  }
  assert.equal(f.moves.slice(afterRelease).some(p => Math.hypot(p.x - grabbed.x, p.y - grabbed.y) <= 2), false,
    'cleanup cannot restore the position from before the native drag')
  assert.deepEqual(f.errors, [])
  assert.equal(f.player.busy, false)
})

test('a fast next action inherits recovery and a failed receipt remains final', async t => {
  const f = fixture(t)
  const first = f.player.play(f.owner, request(1, 'double_click'))
  await f.until(() => f.events.some(e => e.phase === 'recovering'))
  const second = f.player.play(f.owner, request(2, 'click', -750, 500))
  await f.finish(Promise.all([first, second]))
  assert.ok(f.events.some(e => e.token === 1 && e.phase === 'handoff'))
  assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true], [2, true]])
  const failure = new Error('receipt unavailable')
  f.reportHook(() => { throw failure })
  await f.finish(f.player.play(f.owner, request(3)))
  await f.player.play(f.owner, request(3))
  assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true], [2, true], [3, true]])
  assert.deepEqual(f.errors, [failure])
  assert.equal(f.stage.dataset.bodyContact, undefined)
  assert.equal(f.calls.at(-1).enabled, false)
})

test('switching away while held cleans the old body without emitting an extra native operation', async t => {
  const f = fixture(t)
  await f.finish(f.player.play(f.owner, request(1, 'mouse_down')))
  const held = f.outer()
  assert.equal(f.player.busy, true)
  const nextOwner = {}
  f.player.begin(nextOwner)
  // busy becomes false as soon as cancellation is requested. The retained
  // grip releases asynchronously through its existing native passthrough.
  await f.until(() => !f.player.busy && f.stage.dataset.bodyContact === undefined)
  assert.deepEqual(f.reports.map(r => [r.token, r.reached]), [[1, true]])
  close(f.outer(), held)
  assert.equal(f.stage.dataset.bodyContact, undefined)
  assert.equal(f.calls.at(-1).enabled, false)
  assert.deepEqual(f.errors, [])
})

test('whale faces toward horizontal screen edges so its body stays inward', async t => {
  const f = fixture(t, 1)
  for (const x of [3999, -3999]) {
    const effects = await createWhaleEffects(f.stage, () => {})
    await effects.enter({ x, y: 700 })
    const { tip, center } = f.whale.sample(true)
    assert.ok(x > 0 ? tip.x > center.x : tip.x < center.x, 'the nose must face the edge and keep the body inward')
    await effects.restore()
  }
  assert.deepEqual(f.calls, [])
})
