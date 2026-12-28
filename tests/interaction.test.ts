import assert from "node:assert/strict";
import test from "node:test";
import { clipRegion, isDragDistance } from "../src/interaction.ts";

test("点击抖动不会被误认为拖动", () => {
  assert.equal(isDragDistance(20, 20, 22, 24), false);
  assert.equal(isDragDistance(20, 20, 27, 20), true);
  assert.equal(isDragDistance(20, 20, 25, 25), true);
});

test("宿主命中区向外取整并限制在可见窗口内", () => {
  assert.deepEqual(clipRegion({ x: -2.5, y: 10.2, width: 20, height: 100 }, 330, 360), {
    x: 0, y: 10, width: 18, height: 101,
  });
  assert.deepEqual(clipRegion({ x: 320, y: 350, width: 30, height: 45 }, 330, 360), {
    x: 320, y: 350, width: 10, height: 10,
  });
  assert.equal(clipRegion({ x: 335, y: 0, width: 20, height: 20 }, 330, 360), undefined);
});
