import test from 'node:test'
import assert from 'node:assert/strict'
import { createMotionState, type MotionEvent } from '../src/animation-state.ts'
import { createAnimationPlayer } from '../src/animation-player.ts'
import type { ContactFlow } from '../src/body.ts'

const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }

test('holding requires measured contact and preserves the gesture without announcing release', () => {
  const events: MotionEvent[] = []
  const layers: string[] = []
  const identity = { id: 9, token: 4, gesture: { kind: 'mouse_down' as const } }
  const state = createMotionState(identity, event => events.push(event), {
    layers(_event, value) { layers.push(value.movement + '/' + value.interaction) },
  })
  state.phase('holding')
  state.contact(); state.phase('holding'); state.phase('holding')
  state.phase('handoff'); state.complete()
  assert.deepEqual(events, ['contact', 'holding'].map(phase => ({ ...identity, phase })))
  assert.deepEqual(layers, ['still/contact', 'still/contact'])
  state.cancel(); state.cancel()
  assert.equal(events.at(-1)?.phase, 'cancelled')
  assert.equal(events.length, 3)
})

test('scroll notifications carry both axes and plain click events retain their old shape', () => {
  const events: MotionEvent[] = []
  const gesture = { kind: 'scroll' as const, dx: -120, dy: 60 }
  createMotionState({ id: 3, token: 1, gesture }, event => events.push(event)).contact()
  createMotionState({ id: 3, token: 2 }, event => events.push(event)).contact()
  assert.deepEqual(events, [
    { id: 3, token: 1, phase: 'contact', gesture },
    { id: 3, token: 2, phase: 'contact' },
  ])
})

test('dragging requires contact and remains one held interaction until recovery', () => {
  const phases: string[] = []
  const interactions: string[] = []
  const movements: string[] = []
  const state = createMotionState({ id: 8, token: 2 }, event => phases.push(event.phase), {
    layers(_event, value) { interactions.push(value.interaction); movements.push(value.movement) },
  })
  state.phase('dragging')
  assert.deepEqual(phases, [])
  state.phase('touching'); state.contact(); state.phase('dragging'); state.phase('dragging')
  state.contact(); state.phase('recovering'); state.phase('dragging'); state.complete()
  assert.deepEqual(phases, ['touching', 'contact', 'dragging', 'recovering', 'idle'])
  assert.deepEqual(interactions, ['reach', 'contact', 'contact', 'release', 'none'])
  assert.deepEqual(movements, ['still', 'still', 'travel', 'settle', 'still'])
})

test('only measured contact emits contact once; frame and terminal notifications deduplicate', () => {
  const events: MotionEvent[] = []
  const state = createMotionState({ id: 3, token: 7 }, event => events.push(event))
  state.phase('moving'); state.phase('moving'); state.phase('reaching'); state.phase('touching')
  state.phase('recovering')
  assert.equal(state.canHandoff, false)
  assert.deepEqual(events.map(e => e.phase), ['moving', 'reaching', 'touching'])
  state.contact(); state.contact(); state.phase('recovering'); state.phase('returning')
  assert.equal(state.canHandoff, true)
  state.phase('moving'); state.phase('reaching'); state.phase('touching')
  state.complete(); state.complete(); state.contact(); state.cancel()
  assert.equal(state.canHandoff, false)
  assert.deepEqual(events.map(e => e.phase), ['moving', 'reaching', 'touching', 'contact', 'recovering', 'returning', 'idle'])
  assert.ok(events.every(e => e.id === 3 && e.token === 7))
})

test('cancel prevents late frame or contact; optional blend/layer adapters are isolated', () => {
  const events: MotionEvent[] = []
  const errors: unknown[] = []
  const layers: string[] = []
  const state = createMotionState({ id: 1, token: 1 }, event => events.push(event), {
    blend() { throw new Error('optional adapter failed') },
    layers(_event, value) { layers.push(value.movement) },
  }, error => errors.push(error))
  state.phase('moving'); state.cancel(); state.contact(); state.phase('touching')
  assert.deepEqual(events.map(e => e.phase), ['moving', 'cancelled'])
  assert.deepEqual(layers, ['travel', 'still'])
  assert.equal(errors.length, 2)
})

test('player requests a safe handoff and inherits body state across a terminal session', async () => {
  const calls: { flow: ContactFlow; contact(): Promise<void>; finish(): void }[] = []
  const events: MotionEvent[] = []
  const reports: number[] = []
  const player = createAnimationPlayer({
    perform(_request, _signal, contact, flow) {
      flow.phase('moving')
      return new Promise<void>(finish => calls.push({ flow, contact, finish }))
    },
    async report(req) { reports.push(req.id) },
    onMotion(event) { events.push(event) },
    onError(error) { throw error },
    onChange() {},
  })
  const firstOwner = {}; const nextOwner = {}
  player.begin(firstOwner)
  const first = player.play(firstOwner, { id: 1, token: 1, x: 1, y: 2 })
  await flush()
  const body = calls[0]
  body.flow.home = { x: 10, y: 20 }
  body.flow.carry = { outer: { x: 30, y: 40 }, hip: { x: 50, y: 60 }, velocity: { x: 1, y: 0 } }
  await body.contact()
  player.finish(firstOwner); player.begin(nextOwner)
  const next = player.play(nextOwner, { id: 2, token: 1, x: 3, y: 4 })
  assert.equal(body.flow.requested, true)
  assert.equal(calls.length, 1)
  body.flow.yielded = true; body.flow.phase('handoff'); body.finish()
  await first; await flush()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].flow.home, body.flow.home)
  assert.deepEqual(calls[1].flow.carry, body.flow.carry)
  await calls[1].contact(); calls[1].finish(); await next
  assert.deepEqual(reports, [1, 2])
  assert.equal(events.filter(e => e.id === 1 && e.phase === 'handoff').length, 1)
  assert.equal(events.filter(e => e.phase === 'contact').length, 2)
})

test('a cancelled yielded body releases once and a new body waits for cleanup', async () => {
  const calls: { flow: ContactFlow; contact(): Promise<void>; finish(): void }[] = []
  let released = 0
  let finishRelease!: () => void
  const player = createAnimationPlayer({
    perform(_request, _signal, contact, flow) {
      return new Promise<void>(finish => calls.push({ flow, contact, finish }))
    },
    async report() {}, onChange() {}, onError(error) { throw error },
  })
  const owner = {}
  player.begin(owner)
  const first = player.play(owner, { id: 1, token: 1, x: 1, y: 2 })
  await flush(); await calls[0].contact()
  const second = player.play(owner, { id: 1, token: 2, x: 2, y: 3 })
  calls[0].flow.yielded = true
  calls[0].flow.release = () => { released++; return new Promise<void>(resolve => { finishRelease = resolve }) }
  // Cancellation between the body's release frame and the successor's start.
  calls[0].finish(); player.cancel()
  const nextOwner = {}; player.begin(nextOwner)
  const third = player.play(nextOwner, { id: 2, token: 1, x: 3, y: 4 })
  await flush()
  assert.equal(released, 1)
  assert.equal(calls.length, 1)
  finishRelease(); await first; await second; await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].flow.carry, undefined)
  await calls[1].contact(); calls[1].finish(); await third
  assert.equal(released, 1)
})

test('superseded waiting tokens leave retained body ownership to the latest token', async () => {
  const calls: { token: number; flow: ContactFlow; contact(): Promise<void>; finish(): void }[] = []
  let released = 0
  const player = createAnimationPlayer({
    perform(req, _signal, contact, flow) {
      return new Promise<void>(finish => calls.push({ token: req.token, flow, contact, finish }))
    },
    async report() {}, onChange() {}, onError(error) { throw error },
  })
  const owner = {}; player.begin(owner)
  const first = player.play(owner, { id: 1, token: 1, x: 1, y: 2 })
  await flush(); await calls[0].contact()
  calls[0].flow.home = { x: 10, y: 20 }
  calls[0].flow.release = async () => { released++ }
  const stale = player.play(owner, { id: 1, token: 2, x: 2, y: 3 })
  const latest = player.play(owner, { id: 1, token: 3, x: 3, y: 4 })
  calls[0].flow.yielded = true; calls[0].finish()
  await first; await stale; await flush()
  assert.deepEqual(calls.map(c => c.token), [1, 3])
  assert.deepEqual(calls[1].flow.home, { x: 10, y: 20 })
  assert.equal(released, 0)
  assert.equal(calls[0].flow.release, undefined)
  // The next body acquires the retained frame and owns normal restoration.
  calls[1].flow.release = undefined
  await calls[1].contact(); calls[1].finish(); await latest
})
