import test from 'node:test'
import assert from 'node:assert/strict'
import { chatVisibleArea, placeComposer, placeBubble } from '../src/chat-placement.ts'

const work = { x: 0, y: 0, width: 1280, height: 720 }

test('composer is centered at half its original width with full-height controls', () => {
  const area = chatVisibleArea(400, 100, 388, 360, work)
  assert.deepEqual(placeComposer(area, 388, 360, 178), { x: 105, y: 290, width: 178, height: 54 })
})

test('bottom edge places composer above the character and reply above the composer', () => {
  const area = chatVisibleArea(400, 430, 388, 360, work)
  const composer = placeComposer(area, 388, 360, 178)
  assert.equal(composer.y, 112)
  const bubble = placeBubble(area, composer, 240, 130, 74, 59)
  assert.ok(bubble.y >= area.y)
  assert.ok(bubble.y + bubble.height < composer.y)
})

test('both horizontal edges keep the full composer and send button footprint visible', () => {
  for (const windowX of [-125, 1010]) {
    const area = chatVisibleArea(windowX, 100, 388, 360, work)
    const composer = placeComposer(area, 388, 360, 178)
    assert.ok(composer.x >= area.x)
    assert.ok(composer.x + composer.width <= area.x + area.width)
    assert.equal(composer.width, 178)
    const bubble = placeBubble(area, composer, 220, 110, 84, 79)
    assert.ok(bubble.x >= area.x)
    assert.ok(bubble.x + bubble.width <= area.x + area.width)
  }
})

test('DPI-scaled logical coordinates and a negative monitor origin use the same intersection', () => {
  assert.deepEqual(chatVisibleArea(-1280, 0, 388, 360, { x: -1280, y: 0, width: 1280, height: 720 }),
    { x: 0, y: 0, width: 388, height: 360 })
  assert.deepEqual(chatVisibleArea(1010, 430, 388, 360, work),
    chatVisibleArea(1515 / 1.5, 645 / 1.5, 388, 360,
      { x: 0, y: 0, width: 1920 / 1.5, height: 1080 / 1.5 }))
})

test('top edge preserves one reply line above the input by using compact bubble padding', () => {
  const area = chatVisibleArea(400, -252, 388, 360, work)
  const composer = placeComposer(area, 388, 360, 178)
  const bubble = placeBubble(area, composer, 240, 130, 74, 59)
  assert.equal(composer.y, 298)
  assert.ok(bubble.height - 4 >= 20.8)
})

test('expanded three-line composer grows upward and stays centered', () => {
  const area = chatVisibleArea(400, 100, 388, 360, work)
  const composer = placeComposer(area, 388, 360, 178, 356, 82)
  assert.deepEqual(composer, { x: 16, y: 262, width: 356, height: 82 })
  const bubble = placeBubble(area, composer, 240, 130, 74, 150)
  assert.ok(bubble.y + bubble.height <= composer.y - 12)
})

test('expanded composer fits the visible work area at every edge', () => {
  for (const [x, y] of [[-125, 100], [1010, 100], [400, 430], [400, -252]]) {
    const area = chatVisibleArea(x, y, 388, 360, work)
    const composer = placeComposer(area, 388, 360, 178, 356, 82)
    assert.ok(composer.x >= area.x + 8)
    assert.ok(composer.x + composer.width <= area.x + area.width - 8)
    assert.ok(composer.y >= area.y + 8)
    assert.ok(composer.y + composer.height <= area.y + area.height - 8)
  }
})

test('reply width is constrained when the window is clipped', () => {
  const area = chatVisibleArea(1010, 100, 388, 360, work)
  const composer = placeComposer(area, 388, 360, 178, 356, 82)
  const bubble = placeBubble(area, composer, 310, 112, 0, 200)
  assert.ok(bubble.x >= area.x + 8)
  assert.ok(bubble.x + bubble.width <= area.x + area.width - 8)
  assert.ok(bubble.y + bubble.height <= composer.y - 12)
})
