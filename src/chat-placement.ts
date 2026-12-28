export interface ChatRect { x: number; y: number; width: number; height: number }

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))

// Screen and window coordinates supplied here are CSS pixels, including at high DPI.
export function chatVisibleArea(windowX: number, windowY: number, width: number, height: number, work: ChatRect): ChatRect {
  const x = Math.max(0, work.x - windowX)
  const y = Math.max(0, work.y - windowY)
  return { x, y, width: Math.max(0, Math.min(width, work.x + work.width - windowX) - x),
    height: Math.max(0, Math.min(height, work.y + work.height - windowY) - y) }
}

export function placeComposer(area: ChatRect, width: number, height: number, characterTop: number,
  desiredWidth = 178, desiredHeight = 54): ChatRect {
  const composerWidth = Math.min(desiredWidth, Math.max(0, area.width - 16))
  const composerHeight = Math.min(desiredHeight, Math.max(0, area.height - 16))
  const x = clamp((width - composerWidth) / 2, area.x + 8, area.x + area.width - composerWidth - 8)
  const defaultY = height - composerHeight - 16
  const y = area.y > 0
    ? Math.max(area.y + 8, area.y + area.height - composerHeight - 8)
    : defaultY + composerHeight > area.y + area.height - 8
    ? clamp(characterTop - composerHeight - 12, area.y + 8, area.y + area.height - composerHeight - 8)
    : clamp(defaultY, area.y + 8, area.y + area.height - composerHeight - 8)
  return { x, y, width: composerWidth, height: composerHeight }
}

export function placeBubble(area: ChatRect, composer: ChatRect, width: number, height: number, defaultX: number, defaultY: number): ChatRect {
  width = Math.min(width, Math.max(0, area.width - 16))
  const x = clamp(defaultX, area.x + 8, area.x + area.width - width - 8)
  let y = clamp(defaultY, area.y + 8, area.y + area.height - height - 8)
  if (y < composer.y + composer.height + 8 && y + height > composer.y - 8) {
    y = composer.y - height - 12
  }
  const top = Math.max(area.y + 8, y)
  return { x, y: top, width, height: Math.max(0, Math.min(height, composer.y - top - 12)) }
}
