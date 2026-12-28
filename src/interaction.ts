export interface HitRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DRAG_THRESHOLD = 7;

export function isDragDistance(startX: number, startY: number, x: number, y: number): boolean {
  return Math.hypot(x - startX, y - startY) >= DRAG_THRESHOLD;
}

export function clipRegion(region: HitRegion, width: number, height: number): HitRegion | undefined {
  const left = Math.max(0, Math.floor(region.x));
  const top = Math.max(0, Math.floor(region.y));
  const right = Math.min(width, Math.ceil(region.x + region.width));
  const bottom = Math.min(height, Math.ceil(region.y + region.height));
  if (right <= left || bottom <= top) return undefined;
  return { x: left, y: top, width: right - left, height: bottom - top };
}
