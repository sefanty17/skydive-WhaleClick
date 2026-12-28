import test from 'node:test'
import assert from 'node:assert/strict'
import { draw, geometry } from '../src/characters/pixel-whale/draw.ts'
import { rest, actionPose, stationPose, travelPose } from '../src/characters/pixel-whale/motion.ts'
import { sprite } from '../src/characters/pixel-whale/sprite.ts'

function paint(pose, station) {
  const pixels = new Map()
  const visible = draw({
    clearRect() { pixels.clear() },
    fillRect(x, y, w, h) {
      assert.ok([x, y, w, h].every(Number.isInteger))
      assert.ok(x >= 0 && y >= 0 && x + w <= 96 && y + h <= 80)
      for (let col = x; col < x + w; col++) {
        for (let row = y; row < y + h; row++) pixels.set(row * 96 + col, this.fillStyle)
      }
    },
  }, pose, station)
  const colorAt = (x, y) => pixels.get(96 * Math.floor(y) + Math.floor(x))
  return { visible, pixels, colorAt }
}

test('neutral frame reproduces all 48 × 35 cells of selected icon 01', () => {
  const { colorAt } = paint(rest(-1))
  assert.equal(sprite.length, 35)
  sprite.forEach((line, y) => {
    assert.equal(line.length, 48)
    Array.from(line).forEach((cell, x) => {
      assert.equal(colorAt(x + 24, y + 23), ({ B: '#4d6bfe', W: '#ffffff' })[cell])
    })
  })
})

test('blue nose and pen nib occupy the measured cell in either direction', () => {
  for (const facing of [-1, 1]) {
    for (const kind of ['click', 'double_click', 'middle_click', 'right_click', 'move', 'scroll',
      'mouse_down', 'mouse_up', 'stroke', 'circle', 'ellipse']) {
      const pen = ['stroke', 'circle', 'ellipse'].includes(kind)
      const pose = actionPose(facing, kind === 'click' ? undefined : { kind }, pen, 1, 0, false)
      const { visible, colorAt } = paint(pose)
      const { x, y } = visible.tip
      assert.equal(colorAt(x, y), pen ? '#243fbc' : '#4d6bfe', kind)
      assert.deepEqual(visible.tip, geometry(pose).tip)
    }
  }
})

test('both routes return to a full frame and relocation is completely hidden', () => {
  for (const mode of ['swim', 'dive']) {
    for (let i = 0; i <= 60; i++) {
      const p = i / 60
      const pose = travelPose(rest(1), -1, mode, p, Math.sin(2 * Math.PI * p))
      const { pixels } = paint(pose)
      if (mode === 'dive' && i === 30) assert.equal(pixels.size, 0)
      if (i === 60) assert.deepEqual(pixels, paint(rest(-1)).pixels)
    }
  }
})

test('keys and gestures affect the sprite, noop leaves the icon unchanged', () => {
  const neutral = paint(rest(-1)).pixels
  const keys = []
  for (const kind of ['type', 'hotkey', 'press', 'open_app', 'open_url', 'wait', 'escalate', 'say',
    'done', 'pen', 'marker', 'label', 'caption', 'clear', 'noop']) {
    const s = stationPose(-1, kind, 'strike', 1)
    const { pixels } = paint(s.pose, s)
    if (kind === 'noop') assert.deepEqual(pixels, neutral)
    else assert.notDeepEqual(pixels, neutral, kind)
    if (s.keys) keys.push(pixels)
    const release = stationPose(-1, kind, 'release', 1)
    assert.deepEqual(paint(release.pose, release).pixels, neutral)
  }
  assert.notDeepEqual(keys[0], keys[1])
  assert.notDeepEqual(keys[1], keys[2])
})
