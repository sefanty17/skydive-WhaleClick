import test from "node:test";
import assert from "node:assert/strict";
import {
  createVoiceHooks, type AudioOutputSink, type CloudRecognitionStream,
  type CloudVoiceProvider, type RecognitionEvent, type VoiceAudio, type VoiceUtterance,
} from "../src/voice.ts";

const audio: VoiceAudio = { mimeType: "audio/wav", data: new Uint8Array([1, 2, 3]) };
const beat = { text: "你好！" } as const;
const nextBeat = { text: "继续聊吧。" } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture() {
  const synthesis: { utterance: VoiceUtterance; signal: AbortSignal; result: ReturnType<typeof deferred<VoiceAudio>> }[] = [];
  const played: { audio: VoiceAudio; utterance: VoiceUtterance; signal: AbortSignal; result: ReturnType<typeof deferred<void>> }[] = [];
  const stopped: number[] = [];
  const sessions: {
    sessionId: number; onEvent(event: RecognitionEvent): void; signal: AbortSignal;
    result: ReturnType<typeof deferred<CloudRecognitionStream>>;
  }[] = [];
  const provider: CloudVoiceProvider = {
    synthesize(utterance, signal) {
      const result = deferred<VoiceAudio>();
      synthesis.push({ utterance, signal, result });
      return result.promise;
    },
    startRecognition(request, signal) {
      const result = deferred<CloudRecognitionStream>();
      sessions.push({ ...request, signal, result });
      return result.promise;
    },
  };
  const sink: AudioOutputSink = {
    play(audio, utterance, signal) {
      const result = deferred<void>();
      played.push({ audio, utterance, signal, result });
      return result.promise;
    },
    stop(id) { stopped.push(id); },
  };
  return { voice: createVoiceHooks(provider, sink), provider, sink, synthesis, played, stopped, sessions };
}

test("disabled hooks never synthesize, play or open recognition", async () => {
  const { provider, sink, synthesis, played, stopped, sessions } = fixture();
  for (const voice of [createVoiceHooks(), createVoiceHooks({ synthesize: provider.synthesize }), createVoiceHooks(undefined, sink)]) {
    assert.equal(voice.enabled, false);
    voice.onBeat(1, 1, beat);
    voice.onInterrupt(1);
    assert.equal(await voice.startRecognition({ confirmed: true, onEvent: () => assert.fail() }), undefined);
    voice.stopRecognition();
  }
  await tick();
  assert.deepEqual([synthesis.length, played.length, stopped.length, sessions.length], [0, 0, 0, 0]);
});

test("a recognition-only provider can accept frames after confirmation without a playback sink", async () => {
  const { provider, synthesis, sessions } = fixture();
  const voice = createVoiceHooks({ startRecognition: provider.startRecognition });
  assert.equal(voice.enabled, true);
  assert.equal(voice.playbackEnabled, false);
  assert.equal(voice.recognitionEnabled, true);
  voice.onBeat(1, 1, beat);
  assert.equal(await voice.startRecognition({ confirmed: false, onEvent: () => assert.fail() }), undefined);
  assert.equal(sessions.length, 0);
  const events: RecognitionEvent[] = [];
  const opening = voice.startRecognition({ confirmed: true, onEvent: event => events.push(event) });
  const frames: VoiceAudio[] = [];
  sessions[0].result.resolve({ async write(frame) { frames.push(frame); } });
  const recognition = (await opening)!;
  assert.equal(await recognition.write(audio), true);
  sessions[0].onEvent({ type: "final", text: "听到了。" });
  assert.deepEqual(frames, [audio]);
  assert.deepEqual(events, [{ type: "final", text: "听到了。" }]);
  assert.equal(synthesis.length, 0);
  recognition.stop();
});

test("validated beat text and its turn/index are queued in playback order", async () => {
  const { voice, synthesis, played } = fixture();
  voice.onBeat(1, 1, beat);
  voice.onBeat(1, 2, nextBeat);
  voice.onBeat(1, 1, beat);
  await tick();
  assert.deepEqual(synthesis.map(job => job.utterance), [{ turnId: 1, beatIndex: 1, text: beat.text }]);
  synthesis[0].result.resolve(audio);
  await tick();
  assert.equal(played.length, 1);
  assert.equal(played[0].audio, audio);
  assert.equal(played[0].signal, synthesis[0].signal);
  assert.equal(synthesis.length, 1);
  played[0].result.resolve();
  await tick();
  assert.deepEqual(synthesis[1].utterance, { turnId: 1, beatIndex: 2, text: nextBeat.text });
  synthesis[1].result.resolve(audio);
  await tick();
  assert.deepEqual(played.map(job => job.utterance.beatIndex), [1, 2]);
  played[1].result.resolve();
});

test("interruption immediately mutes old playback and permits a new turn without awaiting it", async () => {
  const { voice, synthesis, played, stopped } = fixture();
  voice.onBeat(1, 1, beat);
  voice.onBeat(1, 2, nextBeat);
  await tick();
  synthesis[0].result.resolve(audio);
  await tick();
  voice.onInterrupt(1);
  assert.deepEqual(stopped, [1]);
  assert.equal(synthesis[0].signal.aborted, true);
  assert.equal(played[0].signal.aborted, true);

  voice.onBeat(2, 1, beat);
  voice.onBeat(1, 3, nextBeat);
  await tick();
  assert.equal(synthesis[1].utterance.turnId, 2);
  voice.onInterrupt(1);
  assert.equal(synthesis[1].signal.aborted, false);
  played[0].result.resolve();
  synthesis[1].result.resolve(audio);
  await tick();
  assert.deepEqual(played.map(job => job.utterance.turnId), [1, 2]);
  assert.equal(synthesis.length, 2);
  voice.onInterrupt(2);
  played[1].result.resolve();
});

test("late synthesis cannot restart an interrupted turn or block the new turn", async () => {
  const { voice, synthesis, played } = fixture();
  voice.onInterrupt(1); // The user may stop while the AI request is still pending.
  voice.onBeat(1, 1, beat);
  voice.onBeat(2, 1, beat);
  await tick();
  assert.equal(synthesis.length, 1);
  assert.equal(synthesis[0].utterance.turnId, 2);
  voice.onBeat(3, 1, nextBeat);
  await tick();
  assert.equal(synthesis[0].signal.aborted, true);
  synthesis[0].result.resolve(audio);
  synthesis[1].result.resolve(audio);
  await tick();
  assert.deepEqual(played.map(job => job.utterance.turnId), [3]);
  played[0].result.resolve();
});

test("failed synthesis and playback leave subsequent beats available", async () => {
  const { voice, synthesis, played } = fixture();
  voice.onBeat(1, 1, beat);
  voice.onBeat(1, 2, nextBeat);
  voice.onBeat(1, 3, beat);
  await tick();
  synthesis[0].result.reject(new Error("synthesis failed"));
  await tick();
  synthesis[1].result.resolve(audio);
  await tick();
  played[0].result.reject(new Error("decode failed"));
  await tick();
  synthesis[2].result.resolve(audio);
  await tick();
  assert.deepEqual(played.map(job => job.utterance.beatIndex), [2, 3]);
  played[1].result.resolve();
});

test("recognition opens only on confirmed start and speech onset stops playback before notifying its caller", async () => {
  const { voice, synthesis, played, stopped, sessions } = fixture();
  const observed: RecognitionEvent[] = [];
  const frames: VoiceAudio[] = [];
  assert.equal(await voice.startRecognition({ confirmed: false, onEvent: () => assert.fail() }), undefined);
  assert.equal(sessions.length, 0);
  const opening = voice.startRecognition({ confirmed: true, onEvent(event) {
    if (event.type === "speechStart") assert.deepEqual(stopped, [1]);
    observed.push(event);
  } });
  sessions[0].result.resolve({ async write(frame) { frames.push(frame); } });
  const recognition = (await opening)!;
  assert.equal(recognition.id, sessions[0].sessionId);
  assert.equal(await recognition.write(audio), true);
  assert.deepEqual(frames, [audio]);

  voice.onBeat(1, 1, beat);
  await tick();
  synthesis[0].result.resolve(audio);
  await tick();
  sessions[0].onEvent({ type: "speechStart" });
  sessions[0].onEvent({ type: "partial", text: "听" });
  sessions[0].onEvent({ type: "final", text: "听我说。" });
  assert.equal(played[0].signal.aborted, true);
  assert.deepEqual(observed, [
    { type: "speechStart" }, { type: "partial", text: "听" }, { type: "final", text: "听我说。" },
  ]);
  recognition.stop();
  assert.equal(sessions[0].signal.aborted, true);
  assert.equal(await recognition.write(audio), false);
  sessions[0].onEvent({ type: "final", text: "已过期" });
  assert.equal(observed.length, 3);
  played[0].result.resolve();
});

test("a replaced or canceled recognition session cannot consume audio or deliver late callbacks", async () => {
  const { voice, sessions } = fixture();
  const firstOpening = voice.startRecognition({ confirmed: true, onEvent: () => assert.fail() });
  const secondOpening = voice.startRecognition({ confirmed: true, onEvent: () => assert.fail() });
  assert.equal(sessions[0].signal.aborted, true);
  sessions[0].onEvent({ type: "speechStart" });
  sessions[0].result.resolve({ async write() { assert.fail(); } });
  assert.equal(await firstOpening, undefined);

  const pending = deferred<void>();
  sessions[1].result.resolve({ write() { return pending.promise; } });
  const second = (await secondOpening)!;
  const writing = second.write(audio);
  voice.stopRecognition();
  const thirdOpening = voice.startRecognition({ confirmed: true, onEvent: () => assert.fail() });
  sessions[2].result.resolve({ async write() {} });
  const third = (await thirdOpening)!;
  pending.reject(new Error("old transport closed"));
  assert.equal(await writing, false);
  second.stop();
  sessions[1].onEvent({ type: "final", text: "过期" });
  assert.equal(sessions[2].signal.aborted, false);
  assert.equal(await third.write(audio), true);
  third.stop();
});

test("recognition connection and input errors can be retried with a fresh session", async () => {
  const { voice, sessions } = fixture();
  const options = { confirmed: true, onEvent: () => assert.fail() };
  const failed = voice.startRecognition(options);
  sessions[0].result.reject(new Error("connection failed"));
  await assert.rejects(failed, /connection failed/);
  assert.equal(sessions[0].signal.aborted, true);

  const opening = voice.startRecognition(options);
  sessions[1].result.resolve({ async write() { throw new Error("input failed"); } });
  const second = (await opening)!;
  await assert.rejects(second.write(audio), /input failed/);
  assert.equal(sessions[1].signal.aborted, true);
  assert.equal(await second.write(audio), false);

  const retry = voice.startRecognition(options);
  sessions[2].result.resolve({ async write() {} });
  const third = (await retry)!;
  assert.equal(await third.write(audio), true);
  third.stop();
});
