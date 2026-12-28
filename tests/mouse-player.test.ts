import test from 'node:test'
import assert from 'node:assert/strict'
import { createAnimationPlayer, type AnimationRequest } from '../src/animation-player.ts'
import type { MotionEvent } from '../src/animation-state.ts'
import { runContact, type BodyEffects, type ContactFlow } from '../src/body.ts'
import type { MouseGesture } from '../src/mouse-gesture.ts'

const request = (token: number, kind: MouseGesture['kind']): AnimationRequest =>
  ({ id: 7, token, x: 50 * token, y: 90, gesture: { kind } })
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

test('the real body continues from its grip without travelling again or releasing passthrough early', async () => {
  let now = 0
  let outer = { x: 40, y: 70 }
  let press = -1
  const releases: number[] = []
  const restores: number[] = []
  const events: MotionEvent[] = []
  const errors: unknown[] = []
  const contacts: [number, number, number][] = []
  const down = Promise.withResolvers<void>()
  const player = createAnimationPlayer({
    perform(req, signal, contact, flow) {
      const effects: BodyEffects = {
        async enter() {}, walk() {}, pose(p) { press = p },
        async frame() { return now += 40 },
        async place(point) { outer = point },
        async sample(projected) {
          return { outer, tip: { x: outer.x + 10, y: outer.y + (projected ? 20 : press * 20) } }
        },
        async passthrough(enabled) { if (!enabled) releases.push(req.token) },
        async restore(_reset, position) {
          restores.push(req.token)
          flow.release = undefined
          if (position) outer = position
        },
      }
      return runContact(req, signal, effects, contact, 'swing', undefined, flow, 'stay', undefined, req.gesture)
    },
    async report(req, reached) {
      assert.ok(reached)
      contacts.push([req.token, outer.x + 10, press])
      if (req.token === 1) return down.promise
      return { x: req.x + 6, y: req.y }
    },
    onMotion(event) { events.push(event) },
    onError(error) { errors.push(error) },
    onChange() {},
  })
  const owner = {}
  player.begin(owner)
  const first = player.play(owner, request(1, 'mouse_down'))
  await flush()
  const second = player.play(owner, request(2, 'move'))
  assert.deepEqual(contacts, [[1, 50, 1]])
  down.resolve()
  await Promise.all([first, second])
  assert.deepEqual(releases, [])
  assert.deepEqual(restores, [])
  await player.play(owner, request(3, 'mouse_up'))
  assert.deepEqual(errors, [])
  assert.deepEqual(contacts, [[1, 50, 1], [2, 50, 1], [3, 106, 1]])
  assert.deepEqual(events.filter(e => e.phase === 'moving').map(e => e.token), [1])
  assert.deepEqual(events.filter(e => e.phase === 'holding').map(e => e.token), [1, 2])
  assert.deepEqual(releases, [3])
  assert.deepEqual(restores, [3])
  assert.deepEqual(outer, { x: 146, y: 70 })
  assert.equal(player.busy, false)
})

// The body and IPC are isolated. Let a receipt arrive even after cancellation
// to verify the player releases any frame that is handed back too late.
function fixture(options: { receipt?: Promise<void>; cleanup?: Promise<void>; failEnter?: number; failReport?: number } = {}) {
  const events: MotionEvent[] = []
  const starts: { token: number; holding?: boolean; home?: ContactFlow['home']; release?: ContactFlow['release'] }[] = []
  const reports: [number, boolean][] = []
  const errors: unknown[] = []
  const flows: ContactFlow[] = []
  let releases = 0
  const release = async () => { releases++; await options.cleanup }
  const player = createAnimationPlayer({
    async perform(req, _signal, contact, flow) {
      flows.push(flow)
      starts.push({ token: req.token, holding: flow.holding, home: flow.home, release: flow.release })
      if (req.token === options.failEnter) throw new Error('body unavailable')
      const held = flow.holding
      flow.holding = false
      await contact(); await contact()
      if (req.gesture?.kind === 'mouse_down' || (held && req.gesture?.kind === 'move')) {
        flow.home = flow.cursor ?? { x: req.x, y: req.y }
        flow.release = release
        flow.yielded = flow.holding = true
        flow.phase('holding')
      } else {
        flow.phase('recovering')
      }
    },
    async report(req, reached) {
      reports.push([req.token, reached])
      if (req.token === options.failReport) throw new Error('receipt failed')
      await options.receipt
      return req.gesture?.kind === 'mouse_down' ? null : { x: req.x + 1, y: req.y - 1 }
    },
    onMotion(event) { events.push(event) },
    onError(error) { errors.push(error) },
    onChange() {},
  })
  const owner = {}
  player.begin(owner)
  return { player, owner, events, reports, starts, flows, errors, release, releases: () => releases }
}

test('held moves and up inherit one grip, receive the native cursor and report each token once', async () => {
  const f = fixture()
  const kinds = ['mouse_down', 'move', 'move', 'mouse_up'] as const
  for (const [i, kind] of kinds.entries()) {
    await f.player.play(f.owner, request(i + 1, kind))
    await f.player.play(f.owner, request(i + 1, kind))
    assert.equal(f.player.busy, kind !== 'mouse_up')
    assert.equal(f.releases(), kind === 'mouse_up' ? 1 : 0)
  }
  assert.deepEqual(f.starts.map(s => s.holding), [undefined, true, true, true])
  assert.ok(f.starts.slice(1).every(s => s.release === f.release))
  assert.deepEqual(f.starts.map(s => s.home), [undefined, { x: 50, y: 90 }, { x: 101, y: 89 }, { x: 151, y: 89 }])
  assert.deepEqual(f.flows[3].cursor, { x: 201, y: 89 })
  assert.deepEqual(f.events.map(e => e.phase), ['contact', 'holding', 'contact', 'holding', 'contact', 'holding', 'contact', 'recovering', 'idle'])
  assert.ok(f.events.every(e => e.gesture?.kind === kinds[e.token - 1]))
  assert.deepEqual(f.reports, [[1, true], [2, true], [3, true], [4, true]])
  assert.deepEqual(f.errors, [])
})

test('finish before a down receipt discards the late grip and the waiting move', async () => {
  const receipt = Promise.withResolvers<void>()
  const f = fixture({ receipt: receipt.promise })
  const down = f.player.play(f.owner, request(1, 'mouse_down'))
  await flush()
  const move = f.player.play(f.owner, request(2, 'move'))
  f.player.finish(f.owner)
  receipt.resolve()
  await Promise.all([down, move])
  assert.deepEqual(f.events.map(e => e.phase), ['contact', 'cancelled'])
  assert.deepEqual(f.reports, [[1, true]])
  assert.equal(f.releases(), 1)
  assert.equal(f.player.busy, false)
})

for (const end of ['finish', 'cancel', 'replace', 'unrelated action'] as const) {
  test(end + ' releases an acknowledged hold before any fresh body acquires the window', async () => {
    const cleanup = Promise.withResolvers<void>()
    const f = fixture({ cleanup: cleanup.promise })
    await f.player.play(f.owner, request(1, 'mouse_down'))
    if (end === 'finish') f.player.finish(f.owner)
    if (end === 'cancel') f.player.cancel()
    const nextOwner = end === 'unrelated action' ? f.owner : {}
    if (nextOwner !== f.owner) f.player.begin(nextOwner)
    const next = f.player.play(nextOwner, request(2, end === 'unrelated action' ? 'scroll' : 'move'))
    await flush()
    assert.equal(f.releases(), 1)
    assert.equal(f.starts.length, 1)
    cleanup.resolve()
    await next
    assert.deepEqual(f.starts[1], { token: 2, holding: undefined, home: undefined, release: undefined })
    assert.equal(f.releases(), 1)
    assert.equal(f.player.busy, false)
    assert.deepEqual(f.errors, [])
  })
}

for (const failure of ['failEnter', 'failReport'] as const) {
  test(failure + ' during a held move releases the inherited body without retry', async () => {
    const f = fixture({ [failure]: 2 })
    await f.player.play(f.owner, request(1, 'mouse_down'))
    await f.player.play(f.owner, request(2, 'move'))
    assert.equal(f.player.busy, false)
    assert.equal(f.releases(), 1)
    assert.equal(f.errors.length, 1)
    assert.deepEqual(f.reports, [[1, true], [2, failure === 'failReport']])
    await f.player.play(f.owner, request(3, 'move'))
    assert.equal(f.starts[2].holding, undefined)
  })
}
