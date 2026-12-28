import test from 'node:test'
import assert from 'node:assert/strict'
import { createAnimationPlayer, type AnimationRequest } from '../src/animation-player.ts'
import type { ContactFlow } from '../src/body.ts'

const request = (token: number): AnimationRequest => ({ id: 17, token, x: 240, y: 300 })
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

function fixture(reportFailure = false) {
  const calls: { token: number; signal: AbortSignal; contact(): Promise<void>; finish(): void; fail(error: Error): void }[] = []
  const reports: { token: number; reached: boolean }[] = []
  const errors: unknown[] = []
  const flows: ContactFlow[] = []
  const player = createAnimationPlayer({
    perform(req, signal, contact, flow) {
      flows.push(flow)
      return new Promise<void>((resolve, reject) => {
        calls.push({ token: req.token, signal, contact, finish: resolve, fail: reject })
        signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
      })
    },
    async report(req, reached) {
      reports.push({ token: req.token, reached })
      if (reportFailure) throw new Error('IPC disconnected')
    },
    onError(error) { errors.push(error) },
    onChange() {},
  })
  const owner = {}
  player.begin(owner)
  return { player, calls, reports, errors, flows, owner }
}

test('contact reports once before recovery, and done preserves recovery', async () => {
  const f = fixture()
  const playing = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  await f.calls[0].contact()
  assert.deepEqual(f.reports, [{ token: 1, reached: true }])
  f.player.finish(f.owner)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(f.player.busy, true)
  f.calls[0].finish()
  await playing
  assert.equal(f.player.busy, false)
})

test('next native animation waits for complete recovery', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  const second = f.player.play(f.owner, request(2))
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].signal.aborted, false)
  f.calls[0].finish()
  await first
  await flush()
  assert.equal(f.calls[1].token, 2)
  await f.calls[1].contact()
  f.calls[1].finish()
  await second
})

test('precontact failure reports false once; postcontact failure never reports false', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  f.calls[0].fail(new Error('hand unavailable'))
  await first
  const second = f.player.play(f.owner, request(2))
  await flush()
  await f.calls[1].contact()
  f.calls[1].fail(new Error('restore failed'))
  await second
  assert.deepEqual(f.reports, [{ token: 1, reached: false }, { token: 2, reached: true }])
  assert.equal(f.errors.length, 2)
})

test('explicit cancellation suppresses late contact and waiting actions', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  const second = f.player.play(f.owner, request(2))
  f.player.cancel()
  await f.calls[0].contact()
  await Promise.all([first, second])
  assert.deepEqual(f.reports, [])
  assert.equal(f.calls.length, 1)
  assert.equal(f.player.busy, false)
})

test('old session and duplicate tokens cannot trigger contact in a new request', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  const nextOwner = {}
  f.player.begin(nextOwner)
  await f.calls[0].contact()
  await first
  await f.player.play(f.owner, request(99))
  const next = f.player.play(nextOwner, request(1))
  await flush()
  await f.player.play(nextOwner, request(1))
  assert.equal(f.calls.length, 2)
  await f.calls[1].contact()
  f.calls[1].finish()
  await next
  assert.deepEqual(f.reports, [{ token: 1, reached: true }])
})

test('native terminal before contact aborts without a late report', async () => {
  const f = fixture()
  const playing = f.player.play(f.owner, request(1))
  await flush()
  f.player.finish(f.owner)
  await f.calls[0].contact()
  await playing
  assert.deepEqual(f.reports, [])
  assert.equal(f.calls[0].signal.aborted, true)
})

test('contact IPC failure is surfaced without retrying or reporting false', async () => {
  const f = fixture(true)
  const playing = f.player.play(f.owner, request(1))
  await flush()
  await assert.rejects(f.calls[0].contact(), /IPC disconnected/)
  f.calls[0].fail(new Error('IPC disconnected'))
  await playing
  assert.deepEqual(f.reports, [{ token: 1, reached: true }])
  assert.equal(f.errors.length, 1)
})

test('new session preserves old recovery; closing cancels both recovery and its waiting replacement', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  f.player.finish(f.owner)
  const nextOwner = {}
  f.player.begin(nextOwner)
  const second = f.player.play(nextOwner, request(1))
  await flush()
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(f.calls.length, 1)
  f.player.cancel()
  await Promise.all([first, second])
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.reports, [{ token: 1, reached: true }])
})

test('completion without physical callback reports failure, never a timed success', async () => {
  const f = fixture()
  const playing = f.player.play(f.owner, request(1))
  await flush()
  f.calls[0].finish()
  await playing
  assert.deepEqual(f.reports, [{ token: 1, reached: false }])
})

test('native release aborts only the matching precontact body and permits the next token', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  f.player.release({ id: 18, token: 1 })
  assert.equal(f.calls[0].signal.aborted, false)
  f.player.release({ id: 17, token: 1 })
  await f.calls[0].contact()
  await first
  assert.equal(f.calls[0].signal.aborted, true)
  assert.deepEqual(f.reports, [])
  const next = f.player.play(f.owner, request(2))
  await flush()
  f.player.release({ id: 17, token: 1 })
  assert.equal(f.calls[1].signal.aborted, false)
  await f.calls[1].contact()
  f.calls[1].finish()
  await next
  assert.deepEqual(f.reports, [{ token: 2, reached: true }])
})

test('native release invalidates a body waiting behind recovery without aborting recovery', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  const waiting = f.player.play(f.owner, request(2))
  assert.equal(f.flows[0].requested, true)
  f.player.release({ id: 17, token: 2 })
  assert.equal(f.flows[0].requested, false)
  assert.equal(f.calls[0].signal.aborted, false)
  f.calls[0].finish()
  await Promise.all([first, waiting])
  assert.equal(f.calls.length, 1)
  const next = f.player.play(f.owner, request(3))
  await flush()
  f.player.release({ id: 17, token: 2 })
  assert.equal(f.calls[1].token, 3)
  assert.equal(f.calls[1].signal.aborted, false)
  await f.calls[1].contact()
  f.calls[1].finish()
  await next
})

test('release of waiting successor cleans only its already yielded predecessor', async () => {
  const f = fixture()
  let cleanup = 0
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  const waiting = f.player.play(f.owner, request(2))
  f.flows[0].yielded = true
  f.flows[0].release = async () => { cleanup++ }
  f.calls[0].finish()
  f.player.release({ id: 17, token: 2 })
  await Promise.all([first, waiting]); await flush()
  assert.equal(cleanup, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal(f.player.busy, false)
})

test('a new body arriving during cancelled-successor cleanup cannot inherit the retired pose', async () => {
  const f = fixture()
  let cleanupStarted = false
  let finishCleanup!: () => void
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve })
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  const waiting = f.player.play(f.owner, request(2))
  f.flows[0].yielded = true
  f.flows[0].home = { x: 40, y: 60 }
  f.flows[0].carry = { outer: { x: 40, y: 60 }, hip: { x: 80, y: 100 }, velocity: { x: 2, y: -1 } }
  f.flows[0].release = async () => { cleanupStarted = true; await cleanup }
  f.calls[0].finish()
  f.player.release({ id: 17, token: 2 })
  await Promise.all([first, waiting]); await flush()
  assert.equal(cleanupStarted, true)
  const next = f.player.play(f.owner, request(3))
  await flush()
  assert.equal(f.calls.length, 1)
  finishCleanup()
  await flush()
  assert.equal(f.calls[1].token, 3)
  assert.equal(f.flows[1].carry, undefined)
  assert.equal(f.flows[1].home, undefined)
  assert.equal(f.flows[1].release, undefined)
  await f.calls[1].contact()
  f.calls[1].finish()
  await next
  assert.deepEqual(f.reports, [{ token: 1, reached: true }, { token: 3, reached: true }])
})

test('a stale pending release from the old owner cannot alter a newer pending body', async () => {
  const f = fixture()
  const first = f.player.play(f.owner, request(1))
  await flush()
  await f.calls[0].contact()
  const oldWaiting = f.player.play(f.owner, request(2))
  f.player.finish(f.owner)
  const nextOwner = {}
  f.player.begin(nextOwner)
  const next = f.player.play(nextOwner, { ...request(1), id: 18 })
  f.player.release({ id: 17, token: 2 })
  await Promise.all([first, oldWaiting]); await flush()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].signal.aborted, false)
  await f.calls[1].contact()
  f.calls[1].finish()
  await next
})

test('normal native release preserves postcontact recovery and held poses', async () => {
  for (const gesture of [undefined, { kind: 'mouse_down' } as const]) {
    const f = fixture()
    const playing = f.player.play(f.owner, { ...request(1), gesture })
    await flush()
    await f.calls[0].contact()
    f.player.release({ id: 17, token: 1 })
    assert.equal(f.calls[0].signal.aborted, false)
    f.calls[0].finish()
    await playing
    assert.deepEqual(f.errors, [])
  }
})

test('rejected native contact cancels motion instead of publishing successful idle', async () => {
  const phases: string[] = []
  const errors: unknown[] = []
  let rejectReport!: (error: Error) => void
  const player = createAnimationPlayer({
    async perform(_request, _signal, contact) { await contact() },
    report() { return new Promise<void>((_resolve, reject) => { rejectReport = reject }) },
    onMotion(event) { phases.push(event.phase) },
    onError(error) { errors.push(error) }, onChange() {},
  })
  const owner = {}
  player.begin(owner)
  const playing = player.play(owner, request(1))
  await flush()
  player.release({ id: 17, token: 1 })
  rejectReport(new Error('stale contact'))
  await playing
  assert.equal(phases.includes('idle'), false)
  assert.equal(phases.at(-1), 'cancelled')
  assert.equal(errors.length, 1)
  assert.equal(player.busy, false)
})

test('normal release after native receipt preserves a retained hold until explicit cancellation', async () => {
  let cleanup = 0
  let signal!: AbortSignal
  const player = createAnimationPlayer({
    async perform(_request, abortSignal, contact, flow) {
      signal = abortSignal
      await contact()
      flow.holding = true
      flow.yielded = true
      flow.release = async () => { cleanup++ }
    },
    async report() {}, onChange() {}, onError(error) { throw error },
  })
  const owner = {}
  player.begin(owner)
  await player.play(owner, { ...request(1), gesture: { kind: 'mouse_down' } })
  player.release({ id: 17, token: 1 })
  player.release({ id: 17, token: 1 })
  assert.equal(signal.aborted, false)
  assert.equal(cleanup, 0)
  assert.equal(player.busy, true)
  player.cancel()
  await flush()
  assert.equal(cleanup, 1)
  assert.equal(player.busy, false)
})

test('stale contact cancellation releases an inherited hold once without surfacing an error', async () => {
  let cleanup = 0
  const reports: number[] = []
  const errors: unknown[] = []
  const player = createAnimationPlayer({
    async perform(req, signal, contact, flow) {
      await contact()
      signal.throwIfAborted()
      if (req.token === 1) {
        flow.holding = flow.yielded = true
        flow.release = async () => { cleanup++; flow.holding = false }
      }
    },
    async report(req) {
      reports.push(req.token)
      if (req.token === 2) {
        const error = new Error('触达信号已失效')
        error.name = 'AbortError'
        throw error
      }
    },
    onChange() {}, onError(error) { errors.push(error) },
  })
  const owner = {}
  player.begin(owner)
  await player.play(owner, { ...request(1), gesture: { kind: 'mouse_down' } })
  assert.equal(player.busy, true)
  await player.play(owner, { ...request(2), gesture: { kind: 'move' } })
  assert.equal(cleanup, 1)
  assert.equal(player.busy, false)
  assert.deepEqual(errors, [])
  assert.deepEqual(reports, [1, 2])
})
