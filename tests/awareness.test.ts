import test from "node:test";
import assert from "node:assert/strict";
import { createAwareness, type AwarenessView } from "../src/awareness.ts";

const sight = { epoch: 3, revision: 19, ready: true, changed: true, width: 1920, height: 1080 };

function fixture(available = true) {
  const calls: { command: string; args?: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void; handled: boolean }[] = [];
  const timers: { callback: () => void; delay: number; canceled: boolean; fired: boolean }[] = [];
  const views: AwarenessView[] = [];
  const awareness = createAwareness({
    available,
    onLayout() {},
    call<T>(command: string, args?: Record<string, unknown>) {
      return new Promise<T>((resolve, reject) => calls.push({ command, args, resolve: value => resolve(value as T), reject, handled: false }));
    },
    schedule(callback, delay) {
      const timer = { callback, delay, canceled: false, fired: false };
      timers.push(timer);
      return () => { timer.canceled = true; };
    },
  });
  awareness.subscribe(view => views.push(view));

  function take(command: string) {
    const call = calls.find(call => call.command === command && !call.handled);
    assert.ok(call, `${command} not called`);
    call.handled = true;
    return call;
  }

  function run(delay: number) {
    for (const timer of timers.slice()) {
      if (timer.delay === delay && !timer.canceled && !timer.fired) {
        timer.fired = true;
        timer.callback();
      }
    }
  }

  function pendingDelays() {
    return timers.filter(timer => !timer.canceled && !timer.fired).map(timer => timer.delay).sort((a, b) => a - b);
  }

  return { awareness, calls, views, take, run, pendingDelays };
}

function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

test("desktop observation starts once and publishes only capability indicators and scene versions", async () => {
  const f = fixture();
  f.awareness.start();
  f.awareness.start();
  f.run(0);
  assert.deepEqual(f.calls.map(call => call.command), ["sight_poll", "watch_start"]);
  f.take("sight_poll").resolve(sight);
  f.take("watch_start").resolve(7);
  await settle();
  const poll = f.take("watch_poll");
  assert.deepEqual(poll.args, { session: 7 });
  poll.resolve({ revision: 2, text: "simulated private text", selected: true });
  await settle();
  assert.deepEqual(f.awareness.view, { available: true, paused: false, ready: true, changed: true, textReady: true });
  assert.deepEqual(f.awareness.scene(), { epoch: 3, session: 7, revision: 2 });
  assert.equal(JSON.stringify(f.views).includes("simulated private text"), false);
  assert.deepEqual(f.pendingDelays(), [500, 800]);
  f.run(500);
  f.run(500);
  assert.equal(f.calls.filter(call => call.command === "sight_poll").length, 2);
});

test("screen failures leave UIA observation alive and stale UIA sessions automatically rebind", async () => {
  const f = fixture();
  f.awareness.start();
  f.run(0);
  f.take("sight_poll").reject(new Error("simulated screen unavailable"));
  f.take("watch_start").resolve(4);
  await settle();
  f.take("watch_poll").resolve({ revision: 1, text: "simulated", selected: false });
  await settle();
  assert.equal(f.awareness.view.ready, false);
  assert.equal(f.awareness.view.textReady, true);
  assert.deepEqual(f.awareness.scene(), { epoch: 0, session: 4, revision: 1 });
  f.run(800);
  f.take("watch_poll").reject("正在读取当前窗口，请稍后再试");
  await settle();
  assert.deepEqual(f.awareness.scene(), { epoch: 0, session: 4, revision: 1 });
  assert.equal(f.calls.some(call => call.command === "watch_stop"), false);
  f.run(800);
  f.take("watch_poll").reject(new Error("simulated foreground changed"));
  await settle();
  assert.deepEqual(f.awareness.scene(), { epoch: 0, session: 0, revision: 0 });
  assert.equal(f.awareness.view.textReady, false);
  const stopped = f.take("watch_stop");
  assert.deepEqual(stopped.args, { session: 4 });
  stopped.reject(new Error("already stopped"));
  await settle();
  f.run(800);
  f.take("watch_start").resolve(9);
  await settle();
  f.take("watch_poll").resolve({ revision: 5, text: "", selected: false });
  await settle();
  assert.deepEqual(f.awareness.scene(), { epoch: 0, session: 9, revision: 5 });
  assert.equal(f.awareness.view.textReady, false);
});

test("pause invalidates late results, closes late bindings and resume starts fresh without overlapping polls", async () => {
  const f = fixture();
  f.awareness.start();
  f.run(0);
  const oldSight = f.take("sight_poll");
  const oldStart = f.take("watch_start");
  f.awareness.toggle();
  assert.equal(f.awareness.view.paused, true);
  assert.equal(f.awareness.scene(), undefined);
  const stopping = f.take("sight_stop");
  f.awareness.toggle();
  assert.equal(f.awareness.view.paused, false);
  f.run(0);
  assert.equal(f.calls.filter(call => call.command === "sight_poll").length, 1);
  assert.equal(f.calls.filter(call => call.command === "watch_start").length, 1);
  oldSight.resolve(sight);
  oldStart.resolve(11);
  await settle();
  assert.equal(f.awareness.view.ready, false);
  assert.equal(f.awareness.view.textReady, false);
  let oldStop = f.take("watch_stop");
  assert.deepEqual(oldStop.args, { session: 11 });
  oldStop.resolve(undefined);
  stopping.resolve(undefined);
  await settle();
  f.run(0);
  f.take("sight_poll").resolve({ ...sight, epoch: 8 });
  f.take("watch_start").resolve(12);
  await settle();
  f.take("watch_poll").resolve({ revision: 1, text: "fresh", selected: false });
  await settle();
  assert.deepEqual(f.awareness.scene(), { epoch: 8, session: 12, revision: 1 });
  f.awareness.toggle();
  assert.deepEqual(f.pendingDelays(), []);
  assert.equal(f.awareness.scene(), undefined);
  assert.equal(f.awareness.view.textReady, false);
  oldStop = f.take("watch_stop");
  assert.deepEqual(oldStop.args, { session: 12 });
});

test("dispose cancels scheduled polls and stops current observation; browser stays offline", async () => {
  const f = fixture();
  f.awareness.start();
  f.run(0);
  f.take("sight_poll").resolve(sight);
  f.take("watch_start").resolve(4);
  await settle();
  f.take("watch_poll").resolve({ revision: 1, text: "example", selected: false });
  await settle();
  f.awareness.dispose();
  f.awareness.start();
  f.awareness.toggle();
  assert.equal(f.awareness.scene(), undefined);
  assert.deepEqual(f.pendingDelays(), []);
  assert.deepEqual(f.take("watch_stop").args, { session: 4 });
  assert.ok(f.take("sight_stop"));

  const offline = fixture(false);
  offline.awareness.start();
  offline.awareness.toggle();
  offline.awareness.dispose();
  assert.equal(offline.awareness.view.available, false);
  assert.equal(offline.awareness.scene(), undefined);
  assert.deepEqual(offline.calls, []);
  assert.deepEqual(offline.pendingDelays(), []);
});

test("capture reason is retained only for the current unavailable observation", async () => {
  const f = fixture();
  f.awareness.start();
  f.run(0);
  f.take("sight_poll").resolve({ ...sight, ready: false, reason: "暂时无法采集当前屏幕。" });
  await settle();
  assert.equal(f.awareness.view.reason, "暂时无法采集当前屏幕。");
  assert.equal(f.awareness.scene()?.epoch, 0);
  f.run(500);
  f.take("sight_poll").resolve(sight);
  await settle();
  assert.equal(f.awareness.view.reason, undefined);
  assert.equal(f.awareness.scene()?.epoch, sight.epoch);
});
