import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceInput, DICTATION_UNAVAILABLE } from '../src/dictation.ts';
function fixture(available = true) {
    const states: string[] = [], errors: string[] = [];
    const starts: {
        resolve(): void;
        reject(error: unknown): void;
    }[] = [];
    const stops: {
        resolve(): void;
        reject(error: unknown): void;
    }[] = [];
    const voice = createVoiceInput({
        available,
        start: () => new Promise<void>((resolve, reject) => starts.push({
            resolve, reject
        })),
        stop: () => new Promise<void>((resolve, reject) => stops.push({
            resolve, reject
        })),
        onState: state => states.push(state),
        onError: message => errors.push(message),
    });
    return {
        voice, states, errors, starts, stops
    };
}
const flush = async () => {
    for (let i = 0; i < 20; i++)
        await Promise.resolve();
};
test('native readiness, rather than invoke completion, lights the continuous microphone', async () => {
    const f = fixture();
    assert.equal(f.starts.length, 0);
    const pending = f.voice.start();
    assert.deepEqual(f.states, ['starting']);
    f.starts[0].resolve();
    await pending;
    assert.equal(f.voice.state, 'starting');
    f.voice.ready();
    assert.equal(f.voice.state, 'listening');
    f.voice.ready();
    assert.deepEqual(f.states, ['starting', 'listening']);
});
test('stop is immediate, deduplicated and remains lit until the native close acknowledgement', async () => {
    const f = fixture();
    void f.voice.start();
    f.voice.ready();
    const stopped = f.voice.stop();
    void f.voice.stop();
    assert.equal(f.stops.length, 1);
    assert.equal(f.voice.state, 'stopping');
    f.starts[0].reject('late start failure');
    await flush();
    assert.deepEqual(f.errors, []);
    f.stops[0].resolve();
    await stopped;
    assert.equal(f.voice.state, 'idle');
    void f.voice.start();
    assert.equal(f.starts.length, 2);
});
test('a failed stop stays visibly stopping and can be retried', async () => {
    const f = fixture();
    void f.voice.start();
    f.voice.ready();
    const stopped = f.voice.stop();
    f.stops[0].reject('native close failed');
    await stopped;
    assert.equal(f.voice.state, 'stopping');
    assert.match(f.errors[0], /重试/);
    const retry = f.voice.stop();
    f.stops[1].resolve();
    await retry;
    assert.equal(f.voice.state, 'idle');
});
test('dispose closes capture once and suppresses late state and error callbacks', async () => {
    const f = fixture();
    void f.voice.start();
    f.voice.dispose();
    const snapshot = [...f.states];
    f.starts[0].reject('late permission error');
    f.stops[0].resolve();
    await flush();
    f.voice.ready();
    f.voice.toggle();
    assert.deepEqual(f.states, snapshot);
    assert.deepEqual(f.errors, []);
    assert.equal(f.starts.length, 1);
    assert.equal(f.stops.length, 1);
});
test('unavailable and denied microphones never pretend to be listening', async () => {
    const unavailable = fixture(false);
    await unavailable.voice.start();
    assert.deepEqual(unavailable.errors, [DICTATION_UNAVAILABLE]);
    assert.equal(unavailable.starts.length, 0);
    const f = fixture();
    const pending = f.voice.start();
    f.starts[0].reject('麦克风权限已禁用');
    await pending;
    assert.equal(f.voice.state, 'idle');
    assert.match(f.errors[0], /权限/);
});
