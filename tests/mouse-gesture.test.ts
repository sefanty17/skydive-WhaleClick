import test from 'node:test'
import assert from 'node:assert/strict'
import { gestureProfile } from '../src/mouse-gesture.ts'

test('an omitted gesture preserves the original left click', () => {
  assert.deepEqual(gestureProfile(), { kind: 'click', timing: 'instant', direction: { x: 0, y: 0 } })
})

test('only down and up change timing, and non-scroll gestures ignore deltas', () => {
  for (const [kind, timing] of [
    ['move', 'instant'], ['double_click', 'instant'], ['right_click', 'instant'],
    ['middle_click', 'instant'], ['mouse_down', 'hold'], ['mouse_up', 'release'],
  ] as const) {
    assert.deepEqual(gestureProfile({ kind, dx: 3, dy: 4 }), { kind, timing, direction: { x: 0, y: 0 } })
  }
})

test('scroll preserves screen direction and normalizes only the pose', () => {
  const gesture = Object.freeze({ kind: 'scroll', dx: -3, dy: 4 } as const)
  assert.deepEqual(gestureProfile(gesture), { kind: 'scroll', timing: 'instant', direction: { x: -0.6, y: 0.8 } })
  assert.deepEqual(gestureProfile({ kind: 'scroll', dx: 5 }).direction, { x: 1, y: 0 })
  assert.deepEqual(gestureProfile({ kind: 'scroll', dy: -5 }).direction, { x: 0, y: -1 })
  assert.deepEqual(gestureProfile({ kind: 'scroll', dx: 0, dy: 0 }).direction, { x: 0, y: 0 })
  assert.deepEqual(gestureProfile({ kind: 'scroll' }).direction, { x: 0, y: 0 })
})
