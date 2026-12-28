import test from 'node:test'
import assert from 'node:assert/strict'
import { createAnimationPlayer, type AnimationRequest } from '../src/animation-player.ts'
import { runStation } from '../src/station-player.ts'
import type { MotionEvent } from '../src/animation-state.ts'

const flush = () => new Promise<void>(resolve => setImmediate(resolve))
const type = { id: 1, token: 1, gesture: { kind: 'type', length: 1 } } as const
const click = { id: 1, token: 2, x: 55, y: 80 }

function fixture(receipt?: Promise<void>) {
  let now = 0
  let id = 0
  let visible = 0
  const frames = new Map<number, FrameRequestCallback>()
  const clock = {
    requestAnimationFrame(callback: FrameRequestCallback) { frames.set(++id, callback); return id },
    cancelAnimationFrame(key: number) { frames.delete(key) },
  }
  async function advance(ms: number) {
    await flush()
    for (let n = 0; n < ms; n += 20) {
      now += 20
      const callbacks = Array.from(frames.values())
      frames.clear()
      for (const callback of callbacks) callback(now)
      await flush()
    }
  }
  const events: MotionEvent[] = []
  const poses: string[] = []
  const errors: unknown[] = []
  const reports: [number, boolean, string | undefined][] = []
  function mount(kind: string) {
    assert.equal(visible++, 0)
    return {
      paint(phase: string, p: number) { poses.push(kind + '/' + phase + '/' + p) },
      dispose() { visible--; poses.push(kind + '/disposed') },
    }
  }
  const player = createAnimationPlayer({
    perform(req, signal, onContact, flow) {
      if ('x' in req) {
        assert.equal(visible, 0)
        return onContact()
      }
      return runStation(req.gesture, signal, mount(req.gesture.kind), { onContact, flow }, clock)
    },
    express(gesture, signal) { return runStation(gesture, signal, mount(gesture.kind), undefined, clock) },
    async report(req, reached) {
      reports.push([req.token, reached, poses.at(-1)])
      await receipt
    },
    onMotion(event) { events.push(event) },
    onError(error) { errors.push(error) },
    onChange() {},
  })
  const owner = {}
  player.begin(owner)
  return { player, owner, advance, events, poses, errors, reports, visible: () => visible, frames }
}

test('first strike alone dispatches type, multiple beats stay visible and late receipt releases once', async () => {
  const receipt = Promise.withResolvers<void>()
  const f = fixture(receipt.promise)
  const playing = f.player.play(f.owner, type)
  await f.advance(500)
  assert.equal(f.reports.length, 0)
  await f.advance(1700)
  await f.player.play(f.owner, type)
  assert.deepEqual(f.reports, [[1, true, 'type/strike/1']])
  assert.ok(f.poses.filter(p => p === 'type/perform/1').length >= 3)
  assert.ok(!f.poses.some(p => p.startsWith('type/release')))
  f.player.finish(f.owner)
  receipt.resolve()
  await f.advance(800)
  await playing
  assert.deepEqual(f.events.map(e => e.phase), ['reaching', 'touching', 'contact', 'recovering', 'idle'])
  assert.equal(f.visible(), 0)
  assert.deepEqual(f.errors, [])
})

test('short type remains visible through a second even after an immediate receipt', async () => {
  const f = fixture()
  const playing = f.player.play(f.owner, type)
  await f.advance(1050)
  assert.equal(f.visible(), 1)
  await f.advance(700)
  await playing
  assert.equal(f.poses.filter(p => p === 'type/perform/1').length, 2)
  assert.equal(f.visible(), 0)
  assert.deepEqual(f.errors, [])
})

for (const kind of ['press', 'hotkey', 'open_app', 'open_url'] as const) {
  test(kind + ' dispatches once without a point and releases the stage', async () => {
    const f = fixture()
    const playing = f.player.play(f.owner, { id: 3, token: 4, gesture: { kind } })
    await f.advance(1600)
    await playing
    assert.deepEqual(f.reports, [[4, true, kind + '/strike/1']])
    assert.equal(f.poses.at(-1), kind + '/disposed')
    assert.equal(f.frames.size, 0)
    assert.deepEqual(f.errors, [])
  })
}

test('cancel before the strike clears the frame and never reports a contact', async () => {
  const f = fixture()
  const playing = f.player.play(f.owner, type)
  await f.advance(500)
  f.player.cancel()
  await playing
  assert.equal(f.visible(), 0)
  assert.equal(f.frames.size, 0)
  assert.deepEqual(f.reports, [])
  assert.deepEqual(f.errors, [])
})

test('a rejected contact receipt cleans up without a second report', async () => {
  const receipt = Promise.withResolvers<void>()
  const f = fixture(receipt.promise)
  const playing = f.player.play(f.owner, type)
  await f.advance(600)
  receipt.reject(new Error('IPC failed'))
  await playing
  assert.equal(f.visible(), 0)
  assert.equal(f.frames.size, 0)
  assert.deepEqual(f.reports, [[1, true, 'type/strike/1']])
  assert.equal(f.errors.length, 1)
})

test('expressions yield immediately to type, and type wraps up promptly before a click', async () => {
  const f = fixture()
  const waiting = f.player.express(f.owner, { kind: 'wait' })
  await f.advance(120)
  const playing = f.player.play(f.owner, type)
  await f.advance(620)
  await f.player.express(f.owner, { kind: 'done' })
  const next = f.player.play(f.owner, click)
  await f.advance(200)
  await Promise.all([waiting, playing, next])
  assert.deepEqual(f.reports, [[1, true, 'type/strike/1'], [2, true, 'type/disposed']])
  assert.ok(!f.poses.some(p => p.startsWith('done/')))
  assert.equal(f.visible(), 0)
  assert.deepEqual(f.errors, [])
})

test('a station gesture waits for the frozen mouse rig to be released', async () => {
  const owner = {}
  const cleanup = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<void>()
  const starts: AnimationRequest[] = []
  const errors: unknown[] = []
  const player = createAnimationPlayer({
    async perform(req, _signal, contact, flow) {
      starts.push(req)
      await contact()
      if ('x' in req) {
        assert.ok(flow.requested)
        flow.yielded = true
        flow.release = () => cleanup.promise
      } else {
        assert.equal(flow.release, undefined)
        assert.equal(flow.carry, undefined)
      }
    },
    async report() { await receipt.promise },
    onError(error) { errors.push(error) },
    onChange() {},
  })
  player.begin(owner)
  const first = player.play(owner, click)
  await flush()
  const next = player.play(owner, { ...type, token: 3 })
  receipt.resolve()
  await flush()
  assert.deepEqual(starts, [click])
  cleanup.resolve()
  await Promise.all([first, next])
  assert.deepEqual(starts, [click, { ...type, token: 3 }])
  assert.deepEqual(errors, [])
})
