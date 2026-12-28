import test from "node:test";
import assert from "node:assert/strict";
import { ReadingDirector, type ReadingCue } from "../src/director.ts";

const fragments = [
  { id: "unless", text: "unless", explanation: "除非。", followup: "没有分享就留在本机。" },
  { id: "device", text: "on this device", explanation: "在这台设备上。", followup: "强调存放位置。" },
];

function fixture() {
  const cues: ReadingCue[] = [];
  const jobs: { callback: () => void; canceled: boolean }[] = [];
  const director = new ReadingDirector((cue) => cues.push(cue), {
    schedule(callback) {
      const job = { callback, canceled: false };
      jobs.push(job);
      return () => { job.canceled = true; };
    },
  });
  director.setFragments(fragments);
  return { director, cues, jobs, last: () => cues.at(-1)! };
}

test("semantic intent binds to a fragment and produces coordinated cues", () => {
  const { director, jobs, last } = fixture();
  assert.equal(director.dispatch({ kind: "explain", fragmentId: "unless" }), true);
  assert.equal(last().phase, "thinking");
  assert.equal(last().fragmentId, "unless");
  jobs[0].callback();
  assert.deepEqual(last(), { phase: "speaking", fragmentId: "unless", text: "除非。", mood: "point" });
  jobs[1].callback();
  assert.deepEqual(last(), { phase: "settled", fragmentId: "unless", text: "除非。", mood: "happy" });
  assert.equal(director.dispatch({ kind: "followup", fragmentId: "unless" }), true);
  jobs[2].callback();
  assert.equal(last().text, "没有分享就留在本机。");
});

test("interruption cancels pending cues, including callbacks already queued", () => {
  const { director, cues, jobs, last } = fixture();
  director.dispatch({ kind: "explain", fragmentId: "unless" });
  jobs[0].callback();
  director.dispatch({ kind: "explain", fragmentId: "device" });
  const before = cues.length;
  assert.equal(jobs[1].canceled, true);
  jobs[1].callback();
  assert.equal(cues.length, before);
  assert.equal(last().fragmentId, "device");
  jobs[2].callback();
  assert.equal(last().text, "在这台设备上。");
  assert.equal(last().mood, "point");
});

test("pause preserves the current anchor and blocks queued cues until resume", () => {
  const { director, cues, jobs, last } = fixture();
  director.dispatch({ kind: "explain", fragmentId: "unless" });
  assert.equal(director.pause(), true);
  assert.equal(last().phase, "paused");
  assert.equal(last().fragmentId, "unless");
  const paused = cues.length;
  jobs[0].callback();
  assert.equal(cues.length, paused);
  assert.equal(director.resume(), true);
  jobs[1].callback();
  assert.equal(last().phase, "speaking");
  assert.equal(director.pause(), true);
  assert.equal(last().text, "除非。");
  jobs[2].callback();
  assert.equal(last().phase, "paused");
  assert.equal(director.resume(), true);
  assert.equal(last().phase, "speaking");
  jobs[3].callback();
  assert.equal(last().phase, "settled");
});

test("replacing the passage clears the reference and rejects expired or unsupported intents", () => {
  const { director, cues, jobs, last } = fixture();
  director.dispatch({ kind: "explain", fragmentId: "unless" });
  director.setFragments([{ id: "selection-0", text: "任意用户文本" }]);
  const reset = cues.length;
  jobs[0].callback();
  assert.equal(director.dispatch({ kind: "followup", fragmentId: "unless" }), false);
  assert.equal(director.dispatch({ kind: "explain", fragmentId: "selection-0" }), false);
  assert.equal(cues.length, reset);
  assert.equal(last().fragmentId, null);
  assert.equal(director.dispatch({ kind: "mark", fragmentId: "selection-0" }), true);
  jobs[1].callback();
  assert.equal(last().fragmentId, "selection-0");
  assert.equal(last().mood, "point");
});

test("closing clears the selection and does not emit old narration after close", () => {
  const { director, cues, jobs, last } = fixture();
  director.dispatch({ kind: "explain", fragmentId: "device" });
  jobs[0].callback();
  director.setFragments([]);
  const closed = cues.length;
  assert.equal(last().fragmentId, null);
  assert.equal(last().mood, "idle");
  jobs[1].callback();
  assert.equal(cues.length, closed);
  assert.equal(director.resume(), false);
  assert.equal(director.dispatch({ kind: "explain", fragmentId: "device" }), false);
});

test("successive external explanation cards with the same anchor id replace the previous subject", () => {
  const { director, cues, jobs, last } = fixture();
  director.setFragments([{ id: "external", text: "第一个主题", explanation: "第一轮解释。" }]);
  director.dispatch({ kind: "explain", fragmentId: "external" });
  director.setFragments([{ id: "external", text: "第二个主题", explanation: "第二轮解释。", followup: "继续第二轮。" }]);
  director.dispatch({ kind: "explain", fragmentId: "external" });
  const replaced = cues.length;
  jobs[0].callback();
  assert.equal(cues.length, replaced);
  jobs[1].callback();
  assert.equal(last().text, "第二轮解释。");
  assert.equal(director.dispatch({ kind: "followup", fragmentId: "external" }), true);
  jobs[3].callback();
  assert.equal(last().text, "继续第二轮。");
});
