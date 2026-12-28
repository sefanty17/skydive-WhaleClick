import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { createAnimationPlayer } from '../src/animation-player.ts';
// Exercise the actual chat event handlers without a window, desktop or IPC.
const compiled = ts.transpileModule(readFileSync(new URL('../src/ai-chat.ts', import.meta.url), 'utf8'), {
    compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
    },
}).outputText;
const flush = async () => {
    for (let i = 0; i < 20; i++)
        await Promise.resolve();
};
const dictation = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/dictation.ts', import.meta.url), 'utf8'), {
    compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022
    }
}).outputText, {
    exports: dictation, Error, console
});
function fixture(connected = true, native = false, realPlayer = false) {
    class Element {
        hidden = false;
        value = '';
        textContent = '';
        scrollHeight = 100;
        clientHeight = 100;
        scrollTop = 0;
        dataset = {};
        listeners = new Map();
        children = new Map();
        attrs = {};
        setAttribute(name, value) {
            this.attrs[name] = value;
        }
        toggleAttribute() {
        }
        append() {
        }
        dispatchEvent() { return true; }
        querySelector(selector) {
            if (!this.children.has(selector))
                this.children.set(selector, new Element());
            return this.children.get(selector);
        }
        addEventListener(name, callback) {
            this.listeners.set(name, callback);
        }
        emit(name, event = {}) {
            this.listeners.get(name)?.(event);
        }
    }
    const nodes = [];
    const calls = [];
    const channels = [];
    let listener;
    let focus = Promise.resolve();
    let focusReleases = 0;
    let cancelled = 0;
    let invokeHook = () => undefined;
    const owners = [], plays = [], timers = new Map();
    const motions = [];
    let layouts = 0, fits = 0;
    let timerId = 0;
    const view = {
        available: true, paused: false, ready: true, changed: false, textReady: true
    };
    const awareness = {
        get view() {
            return view;
        },
        subscribe(fn) {
            listener = fn;
            fn(view);
            return () => {
            };
        },
        toggle() {
            view.paused = !view.paused;
            listener(view);
        },
    };
    const exports = {};
    vm.runInNewContext(compiled, {
        exports,
        Error,
        AbortController,
        CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
        document: {
            createElement() {
                const node = new Element();
                nodes.push(node);
                return node;
            }
        },
        window: {
            setTimeout(fn, ms) {
                timers.set(++timerId, {
                    fn, ms
                });
                return timerId;
            }, clearTimeout(id) {
                timers.delete(id);
            }
        },
        require(name) {
            if (name === './body') return {
                performContact(_stage, _target, signal, _layout, contact) {
                    return new Promise((resolve, reject) => {
                        motions.push({signal, contact, finish: resolve});
                        signal.addEventListener('abort', () => reject(new Error('cancelled')), {once: true});
                    });
                }
            };
            if (name === './composer-layout') return { fitComposer() { fits++; } };
            if (name === '@tauri-apps/api/core')
                return {
                    isTauri: () => connected,
                    Channel: class {
                        constructor() {
                            channels.push(this);
                        }
                    },
                    invoke: async (command, args) => {
                        calls.push({
                            command, args
                        });
                        if (command === "session_is_native") {
                            if (native === "reject") throw Error("探测失败");
                            return native;
                        }
                        return invokeHook(command, args);
                    },
                };
            if (name === './dictation')
                return dictation;
            if (name === './animation-player')
                return {
                    createAnimationPlayer: realPlayer ? createAnimationPlayer : () => ({
                        busy: false, cleaning: false, begin(owner) {
                            owners.push(owner);
                        }, finish() {
                        }, cancel() {
                            cancelled++;
                        }, play(owner, request) {
                            plays.push({
                                owner, request
                            });
                        },
                    })
                };
            return {};
        },
    });
    const chat = exports.mountAiChat(new Element(), {
        awareness, onSubmit: () => { focusReleases++; return focus; }, onLayout() {
            layouts++;
        }, onClose() {
        }, pose() {
        },
    });
    chat.open();
    const input = nodes[1].querySelector('#ai-input');
    return {
        chat, input, calls, channels, owners, plays, motions, timers, panel: nodes[0],
        composer: nodes[1],
        sendButton: nodes[1].querySelector('#ai-send'),
        bubble: nodes[0].querySelector('.ai-bubble-text'),
        get layouts() { return layouts; }, get fits() { return fits; },
        microphone: nodes[1].querySelector('#ai-voice'),
        voice: () => nodes[1].querySelector('#ai-voice').emit('click'),
        native(event) {
            channels.at(-1).onmessage({
                text: '', ...event
            });
        },
        invoke(handler) {
            invokeHook = handler;
        },
        enter() {
            input.emit('keydown', {
                key: 'Enter', preventDefault() {
                }
            });
        },
        reply: nodes[0].querySelector('#ai-reply'),
        send: () => nodes[1].querySelector('#ai-send').emit('click'),
        publish(update) {
            Object.assign(view, update);
            listener(view);
        },
        waitForFocus(promise) {
            focus = promise;
        },
        get focusReleases() { return focusReleases; },
        get cancelled() {
            return cancelled;
        },
    };
}
test('paused send keeps the draft and gives feedback; resume permits the same request', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    assert.match(f.input.title, /发送时将主屏画面交给 DeepSeek，Esc 停止/);
    f.input.value = '点一下星星';
    f.chat.toggleAwareness();
    f.send();
    await flush();
    assert.equal(f.input.value, '点一下星星');
    assert.match(f.input.title, /观察已暂停/);
    assert.equal(f.calls.length, 0);
    f.chat.toggleAwareness();
    f.send();
    await flush();
    assert.equal(f.calls.filter(call => call.command === 'session_send').length, 1);
    f.channels[0].onmessage({
        kind: 'accepted', text: ''
    });
    assert.equal(f.input.value, '');
    assert.equal(f.input.disabled, false);
    f.input.value = '下一句草稿';
    f.channels[0].onmessage({
        kind: 'done', text: ''
    });
    assert.equal(f.input.value, '下一句草稿');
});
test('pause while focus release awaits cannot leak a queued send; later resume works', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    let release;
    f.waitForFocus(new Promise(resolve => {
        release = resolve;
    }));
    f.input.value = '保留这一句';
    f.send();
    f.chat.toggleAwareness();
    release();
    await flush();
    assert.equal(f.calls.some(call => call.command === 'session_send'), false);
    assert.equal(f.input.value, '保留这一句');
    f.chat.toggleAwareness();
    f.send();
    await flush();
    assert.equal(f.calls.filter(call => call.command === 'session_send').length, 1);
});
test('known protected content stops a running request and blocks sends until cleared', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.input.value = '第一句';
    f.send();
    await flush();
    f.channels[0].onmessage({
        kind: 'accepted', text: ''
    });
    f.input.value = '保留后续输入';
    f.publish({
        reason: '当前屏幕含有需要保护的内容。', ready: false
    });
    await flush();
    assert.ok(f.calls.some(call => call.command === 'session_stop'));
    assert.ok(f.cancelled > 0);
    f.send();
    await flush();
    assert.match(f.reply.textContent, /需要保护/);
    assert.equal(f.input.value, '保留后续输入');
    assert.equal(f.calls.filter(call => call.command === 'session_send').length, 1);
    // Ordinary WGC failures do not become another desktop execution approval.
    f.publish({
        reason: '画面暂不可用', ready: false
    });
    f.send();
    await flush();
    assert.equal(f.calls.filter(call => call.command === 'session_send').length, 2);
});
test('upstream stopped cancels the current body and leaves the next draft editable', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.input.value = '任务';
    f.send();
    await flush();
    f.channels[0].onmessage({
        kind: 'accepted', text: ''
    });
    f.input.value = '新草稿';
    f.channels[0].onmessage({
        kind: 'stopped', text: '已停止'
    });
    assert.ok(f.cancelled > 0);
    assert.equal(f.chat.busy, false);
    assert.equal(f.input.disabled, false);
    assert.equal(f.input.value, '新草稿');
});
test('continuous microphone starts explicitly and retains one channel across two turns', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.input.value = '未发送草稿';
    f.voice();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_listen').length, 1);
    assert.equal(f.microphone.dataset.state, 'starting');
    f.native({
        kind: 'listening'
    });
    assert.equal(f.microphone.attrs['aria-pressed'], 'true');
    assert.equal(f.chat.busy, false);
    f.native({
        kind: 'accepted', source: 'voice'
    });
    f.native({
        kind: 'animation', id: 1, token: 1, x: 100, y: 100
    });
    f.native({
        kind: 'turn_done', text: '完成第一轮'
    });
    assert.equal(f.chat.busy, false);
    assert.equal(f.chat.listening, true);
    f.native({
        kind: 'accepted', source: 'voice'
    });
    f.native({
        kind: 'animation', id: 1, token: 1, x: 120, y: 120
    });
    f.native({
        kind: 'turn_error', text: '可以再试一次'
    });
    assert.equal(f.plays.length, 2);
    assert.notEqual(f.plays[0].owner, f.plays[1].owner);
    assert.equal(f.chat.listening, true);
    assert.equal(f.input.value, '未发送草稿');
    assert.equal(f.calls.some(c => c.command.startsWith('dictation_')), false);
});
test('ASR never edits the draft; live text waits for matching acceptance and deduplicates sends', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({
        kind: 'listening'
    });
    f.input.value = '  手打目标  ';
    f.native({
        kind: 'partial', text: '语音片段'
    });
    f.native({
        kind: 'transcript', text: '语音目标'
    });
    f.enter();
    f.enter();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_live_text').length, 1);
    assert.equal(f.input.value, '  手打目标  ');
    f.native({
        kind: 'accepted', source: 'voice', text: '语音目标'
    });
    assert.equal(f.input.value, '  手打目标  ');
    f.native({
        kind: 'accepted', source: 'text', text: '手打目标'
    });
    assert.equal(f.input.value, '');
    f.input.value = '第二条';
    f.enter();
    await flush();
    f.input.value = '正在编辑下一条';
    f.native({
        kind: 'accepted', source: 'text', text: '第二条'
    });
    assert.equal(f.input.value, '正在编辑下一条');
});
test('failed live text retains its draft and may be retried; stale queued text cannot enter a new listen', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({
        kind: 'listening'
    });
    f.input.value = '保留文字';
    f.invoke(command => command === 'session_live_text' ? Promise.reject('原生拒绝文字') : undefined);
    f.enter();
    await flush();
    assert.equal(f.input.value, '保留文字');
    assert.match(f.reply.textContent, /原生拒绝/);
    let release;
    f.invoke(() => undefined);
    f.waitForFocus(new Promise(resolve => release = resolve));
    f.enter();
    f.chat.stop();
    release();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_live_text').length, 1);
});
test('speech start preserves the current animation and filler does not replay it', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({
        kind: 'listening'
    });
    f.native({
        kind: 'accepted', source: 'voice'
    });
    f.native({
        kind: 'animation', id: 1, token: 1, x: 100, y: 100
    });
    const owner = f.plays[0].owner;
    const beforeSpeech = f.cancelled;
    f.native({
        kind: 'speech_start'
    });
    assert.equal(f.cancelled, beforeSpeech);
    f.native({
        kind: 'animation', id: 1, token: 1, x: 100, y: 100
    });
    assert.equal(f.plays.length, 1);
    f.native({
        kind: 'speech_end', final: true, empty: true, task_active: true
    });
    f.native({
        kind: 'animation', id: 1, token: 2, x: 120, y: 120
    });
    assert.equal(f.plays.length, 2);
    assert.equal(f.plays[1].owner, owner);
    const cancelled = f.cancelled;
    f.native({
        kind: 'speech_start'
    });
    f.native({
        kind: 'speech_end', final: true, empty: true, task_active: true
    });
    assert.equal(f.cancelled, cancelled);
    assert.equal(f.chat.busy, true);
    f.native({
        kind: 'turn_done', empty: true
    });
    assert.equal(f.chat.busy, false);
    assert.equal(f.chat.listening, true);
});
test('voice stop waits for native close and ignores all late nonterminal events', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({
        kind: 'listening'
    });
    let closed;
    f.invoke(command => command === 'session_stop' ? new Promise(resolve => closed = resolve) : undefined);
    f.voice();
    await flush();
    assert.equal(f.microphone.dataset.state, 'stopping');
    f.native({
        kind: 'partial', text: '晚到识别'
    });
    f.native({
        kind: 'accepted', source: 'voice'
    });
    f.native({
        kind: 'animation', id: 1, token: 1, x: 100, y: 100
    });
    assert.equal(f.plays.length, 0);
    assert.notEqual(f.reply.textContent, '晚到识别');
    closed();
    await flush();
    assert.equal(f.chat.listening, false);
});
test('pause, protected content and close stop an idle listener without changing the draft', async () => {
    for (const reason of ['pause', 'protected', 'close']) {
        const f = fixture(); await flush(); f.calls.length = 0;
        f.input.value = '原草稿';
        f.voice();
        await flush();
        f.native({
            kind: 'listening'
        });
        if (reason === 'pause')
            f.chat.toggleAwareness();
        if (reason === 'protected')
            f.publish({
                reason: '当前屏幕含有需要保护的内容。'
            });
        if (reason === 'close')
            f.chat.close();
        await flush();
        assert.equal(f.calls.filter(c => c.command === 'session_stop').length, 1);
        assert.equal(f.input.value, '原草稿');
        assert.equal(f.chat.listening, false);
    }
});
test('cancel during focus handoff cannot start native capture; microphone denial recovers to idle', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    let release;
    f.waitForFocus(new Promise(resolve => release = resolve));
    f.voice();
    f.chat.close();
    release();
    await flush();
    assert.equal(f.calls.some(c => c.command === 'session_listen'), false);
    const denied = fixture(); await flush(); denied.calls.length = 0;
    denied.invoke(command => command === 'session_listen' ? Promise.reject('麦克风权限已禁用') : undefined);
    denied.voice();
    await flush();
    assert.equal(denied.microphone.dataset.state, 'idle');
    assert.match(denied.reply.textContent, /权限/);
    assert.equal(denied.chat.busy, false);
});
test('listening and empty turns preserve AI reply; ASR remains in the composer', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({
        kind: 'listening'
    });
    assert.match(f.microphone.title, /本机转成文字/);
    assert.match(f.microphone.title, /主屏画面/);
    f.native({
        kind: 'accepted', source: 'voice', task_id: '1'
    });
    f.native({kind: 'say', text: '已有答复', task_id: '1'});
    f.native({kind: 'speech_start'});
    f.native({kind: 'partial', text: '新的一句'});
    assert.equal(f.input.placeholder, '新的一句');
    assert.equal(f.input.value, '');
    assert.equal(f.reply.textContent, '已有答复');
    f.native({kind: 'speech_end'});
    f.native({
        kind: 'speech_end', empty: true, final: true
    });
    assert.equal(f.input.placeholder, '正在监听…');
    assert.equal(f.panel.hidden, false);
    f.native({
        kind: 'turn_done', text: '', task_id: '1'
    });
    assert.equal(f.reply.textContent, '已有答复');
    assert.equal(f.timers.size, 0);
    assert.equal(f.microphone.disabled, false);
    assert.equal(f.chat.busy, false);
});

test('ASR snapshots update only the composer and cannot be submitted again', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({kind: 'listening'});
    const before = f.fits;
    f.native({kind: 'partial', text: '先打开'});
    assert.equal(f.input.placeholder, '先打开');
    f.native({kind: 'transcript', text: '先打开设置，再进入账户', final: true});
    assert.equal(f.input.placeholder, '先打开设置，再进入账户');
    assert.equal(f.input.value, '');
    assert.equal(f.panel.hidden, true);
    assert.ok(f.fits > before);
    f.enter();
    await flush();
    assert.equal(f.calls.some(c => c.command === 'session_live_text' || c.command === 'session_send'), false);
    f.native({kind: 'accepted', source: 'voice', task_id: '1'});
    assert.equal(f.input.placeholder, '正在监听…');
    f.native({kind: 'partial', text: '下一句'});
    f.voice();
    assert.equal(f.input.dataset.voiceDraft, '');
    await flush();
});

test('stream snapshots remain visible, authoritative say is exact and old voice tasks are isolated', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({kind: 'listening'});
    f.native({kind: 'accepted', source: 'voice', task_id: '1'});
    f.native({kind: 'say_preview', text: '第一段', task_id: '1'});
    assert.equal(f.reply.textContent, '第一段');
    assert.equal(f.panel.hidden, false);
    const text = '第一段\n\n第二段。'.repeat(100);
    f.bubble.scrollHeight = 500;
    f.native({kind: 'say_preview', text, task_id: '1'});
    assert.equal(f.reply.textContent, text);
    f.bubble.scrollTop = 20;
    f.native({kind: 'say', text, task_id: '1'});
    assert.equal(f.bubble.scrollTop, 20); // Final snapshot must not reset the reader.
    f.native({kind: 'say', text: '  最终答复\n原样保留  ', task_id: '1'});
    assert.equal(f.reply.textContent, '  最终答复\n原样保留  ');
    f.native({kind: 'accepted', source: 'voice', task_id: '2'});
    f.native({kind: 'say_preview', text: '新任务', task_id: '2'});
    for (const event of [
        {kind: 'say_preview', text: '过期预览'}, {kind: 'say', text: '过期回复'},
        {kind: 'animation', token: 1, id: 1, x: 20, y: 20},
        {kind: 'turn_error', text: '过期错误'}, {kind: 'turn_done'},
        {kind: 'accepted', source: 'voice'},
    ]) f.native({...event, task_id: '1'});
    assert.equal(f.reply.textContent, '新任务');
    assert.equal(f.plays.length, 0);
    assert.equal(f.chat.busy, true);
    f.native({kind: 'speech_start'});
    f.native({kind: 'turn_done', text: '', task_id: '2'});
    assert.equal(f.reply.textContent, '新任务');
    assert.equal(f.timers.size, 0);
});

test('new text immediately replaces an unfinished text session on a new channel without stop', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.input.value = '第一句';
    f.enter();
    f.enter();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_send').length, 1);
    f.native({kind: 'accepted'});
    const first = f.channels[0];
    f.native({kind: 'say_preview', text: '旧回复'});
    f.input.value = '新的目标';
    f.input.emit('input');
    assert.equal(f.sendButton.dataset.action, 'send');
    assert.equal(f.sendButton.disabled, false);
    f.send();
    await flush();
    assert.equal(f.channels.length, 2);
    assert.equal(f.calls.filter(c => c.command === 'session_send').length, 2);
    assert.equal(f.calls.some(c => c.command === 'session_stop'), false);
    f.native({kind: 'accepted'});
    f.native({kind: 'say_preview', text: '新回复'});
    first.onmessage({kind: 'say', text: '过期'});
    first.onmessage({kind: 'done', text: ''});
    first.onmessage({kind: 'animation', token: 1, id: 1, x: 20, y: 20});
    assert.equal(f.reply.textContent, '新回复');
    assert.equal(f.plays.length, 0);
    assert.equal(f.chat.busy, true);
    assert.equal(f.sendButton.dataset.action, 'stop');
    f.send();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_stop').length, 1);
});

test('textarea Shift+Enter and IME do not submit, acceptance cannot erase an edited draft', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    assert.match(f.composer.innerHTML, /<textarea id="ai-input" rows="1"/);
    f.input.value = '中文';
    let prevented = false;
    f.input.emit('keydown', {key: 'Enter', shiftKey: true, preventDefault() { prevented = true; }});
    assert.equal(prevented, false);
    f.input.emit('compositionstart');
    f.enter();
    f.send();
    f.input.emit('keydown', {key: 'Enter', keyCode: 229, preventDefault() { throw Error('IME intercepted'); }});
    await flush();
    assert.equal(f.channels.length, 0);
    f.input.emit('compositionend');
    f.enter();
    await flush();
    f.input.emit('compositionstart');
    f.native({kind: 'accepted'});
    assert.equal(f.input.value, '中文');
    f.input.emit('compositionend');
    f.native({kind: 'done'});
    assert.equal(f.input.value, '中文');
});

test('failed replacement preserves the new draft and supports retry', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.input.value = '旧任务';
    f.enter();
    await flush();
    f.native({kind: 'accepted'});
    f.input.value = '替代目标';
    f.invoke(command => command === 'session_send' ? Promise.reject('提交失败') : undefined);
    f.enter();
    await flush();
    assert.equal(f.input.value, '替代目标');
    assert.match(f.reply.textContent, /提交失败/);
    f.invoke(() => undefined);
    f.enter();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_send').length, 3);
    f.native({kind: 'accepted'});
    assert.equal(f.input.value, '');
});

test('a new manual draft can replace pending live text while keeping the listening channel', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({kind: 'listening'});
    f.input.value = '第一个手打目标';
    f.enter();
    await flush();
    f.input.value = '改口后的目标';
    f.input.emit('input');
    assert.equal(f.sendButton.disabled, false);
    f.send();
    await flush();
    assert.equal(f.calls.filter(c => c.command === 'session_live_text').length, 2);
    assert.equal(f.channels.length, 1);
    assert.equal(f.calls.some(c => c.command === 'session_stop'), false);
    f.native({kind: 'accepted', source: 'text', text: '第一个手打目标', task_id: '1'});
    assert.equal(f.input.value, '改口后的目标');
    f.native({kind: 'accepted', source: 'text', text: '改口后的目标', task_id: '2'});
    assert.equal(f.input.value, '');
});

test('recoverable ASR failure clears its draft and reports beside the microphone without touching reply or task', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({kind: 'listening'});
    f.native({kind: 'accepted', source: 'voice', task_id: '1'});
    f.native({kind: 'say', text: '有效的答复', task_id: '1'});
    f.native({kind: 'animation', id: 1, token: 1, x: 10, y: 10});
    const cancelled = f.cancelled;
    f.input.value = '保留手稿';
    f.input.emit('compositionstart');
    f.native({kind: 'speech_start'});
    f.native({kind: 'partial', text: '失效片段'});
    f.native({kind: 'speech_end'});
    f.native({kind: 'speech_end', final: true, failed: true, task_active: true, text: '本地语音识别失败，请再说一次。'});
    assert.equal(f.input.dataset.voiceDraft, '');
    assert.match(f.input.placeholder, /识别失败/);
    assert.match(f.microphone.title, /识别失败/);
    assert.equal(f.input.value, '保留手稿');
    assert.equal(f.reply.textContent, '有效的答复');
    assert.equal(f.chat.busy, true);
    assert.equal(f.chat.listening, true);
    assert.equal(f.cancelled, cancelled);
    assert.equal(f.calls.some(c => c.command === 'session_stop'), false);
    f.native({kind: 'animation', id: 1, token: 2, x: 20, y: 20});
    assert.equal(f.plays.length, 2);
    f.input.emit('compositionend');
    f.native({kind: 'speech_start'});
    assert.doesNotMatch(f.microphone.title, /识别失败/);
});

test('late acceptance, task completion and empty ASR notices cannot clear the next spoken draft', async () => {
    const f = fixture(); await flush(); f.calls.length = 0;
    f.voice();
    await flush();
    f.native({kind: 'listening'});
    f.native({kind: 'speech_start'});
    f.native({kind: 'speech_end'});
    f.native({kind: 'transcript', text: '上一句'});
    f.native({kind: 'speech_start'});
    f.native({kind: 'partial', text: '正在识别下一句'});
    f.native({kind: 'speech_end', final: true, empty: true, task_active: true});
    assert.equal(f.input.placeholder, '正在识别下一句');
    f.native({kind: 'accepted', source: 'voice', task_id: '1'});
    assert.equal(f.input.placeholder, '正在识别下一句');
    f.native({kind: 'turn_done', task_id: '1'});
    assert.equal(f.input.placeholder, '正在识别下一句');
    f.native({kind: 'speech_end'});
    f.native({kind: 'transcript', text: '完整下一句'});
    f.native({kind: 'accepted', source: 'voice', task_id: '2'});
    assert.equal(f.input.placeholder, '正在监听…');
});

test('native: persistent channel, independent controls, transcription and draft preservation', async () => {
 const f = fixture(true, true); await flush();
 assert.equal(f.calls.filter(c => c.command === 'session_attach').length, 1);
 assert.equal(f.calls.some(c => c.command === 'session_native_input'), false);
 f.native({kind:'native_ready', id:7});
 f.input.value='打开设置'; f.send(); await flush();
 assert.equal(f.input.value,'打开设置');
 assert.equal(f.calls.at(-1).args.op,'send');
 f.native({kind:'accepted',task_id:'a',text:'打开设置'});
 assert.equal(f.input.value,'');
 f.voice(); await flush();
 assert.equal(f.calls.at(-1).args.op,'mic_on');
 f.native({kind:'live_state',on:true});
 f.native({kind:'partial',text:'正在说话'});
 assert.equal(f.input.dataset.voiceDraft,'正在说话');
 f.input.value='新草稿'; f.input.emit('input');
 f.native({kind:'transcript',text:'语音指令'});
 assert.equal(f.input.value,'新草稿');
 f.native({kind:'say_preview',text:'开始处理'});
 assert.equal(f.reply.textContent,'开始处理');
 f.voice(); await flush();
 assert.equal(f.calls.at(-1).args.op,'mic_off');
 f.chat.stop(); await flush();
 assert.equal(f.calls.at(-1).args.op,'stop');
 f.chat.interact(); f.chat.close(); await flush();
 assert.equal(f.calls.filter(c => c.command === 'session_native_input').length,4);
 assert.equal(f.calls.filter(c => c.command === 'session_attach').length,1);
 assert.equal(f.calls.some(c => ['session_send','session_listen','session_stop'].includes(c.command)),false);
});
test('native: actions do not require accepted; disconnect preserves draft and reconnects', async () => {
 const f=fixture(true,true); await flush(); f.native({kind:'native_ready',id:8});
 f.native({kind:'animation',id:8,token:1,x:10,y:20});
 assert.equal(f.plays.length,1);
 f.native({kind:'turn_done',task_id:'spontaneous'});
 f.native({kind:'animation',id:8,token:2,x:30,y:40});
 assert.equal(f.plays.length,2);
 f.input.value='保留我'; f.native({kind:'error',text:'进程退出'});
 assert.equal(f.input.value,'保留我'); assert.match(f.reply.textContent,/进程退出/);
 f.send(); await flush();
 assert.equal(f.calls.filter(c => c.command === 'session_attach').length,2);
 f.native({kind:'native_ready',id:9}); f.send(); await flush();
 assert.equal(f.calls.at(-1).args.op,'send');
 assert.equal(f.calls.filter(c => c.command === 'session_attach').length,2);
});


test('native: a failed mode probe never falls back to legacy capture', async () => {
 const f = fixture(true, 'reject'); await flush();
 assert.equal(f.calls.filter(c => c.command === 'session_attach').length, 1);
 f.native({kind:'native_ready', id:10});
 f.input.value='保持原生通道'; f.send(); await flush();
 assert.equal(f.calls.at(-1).command,'session_native_input');
 assert.equal(f.calls.some(c => ['session_send','session_listen','session_stop'].includes(c.command)), false);
});

test('native: Live hints disclose early actions and screen watch; accepted never takes editing focus', async () => {
 const f=fixture(true,true); await flush(); f.native({kind:'native_ready',id:11});
 assert.match(f.microphone.title,/说完前开始行动/);
 assert.match(f.microphone.attrs['aria-description'],/主动看屏并请求模型/);
 assert.doesNotMatch(f.microphone.title,/整句自动提交/);
 f.native({kind:'accepted',task_id:'proactive',text:'主动观察'});
 assert.equal(f.focusReleases,0);
 f.input.value='发送的指令'; f.send(); await flush();
 assert.equal(f.focusReleases,1);
 f.input.value='继续编辑的草稿'; f.input.emit('input');
 f.native({kind:'accepted',task_id:'manual',text:'发送的指令'});
 assert.equal(f.focusReleases,1);
 assert.equal(f.input.value,'继续编辑的草稿');
});
test('native: refusal and disconnect notices release pending receipts without replay or draft loss', async () => {
 const f=fixture(true,true); await flush(); f.native({kind:'native_ready',id:12});
 for (const text of ['原生会话暂未就绪，消息未接收','原生连接已断开']) {
  f.input.value='保留并手动重试'; f.send(); await flush();
  const sends=f.calls.filter(c=>c.command==='session_native_input').length;
  assert.equal(f.sendButton.disabled,true);
  f.native({kind:'notice',text}); await flush();
  assert.equal(f.input.value,'保留并手动重试');
  assert.equal(f.sendButton.disabled,false);
  assert.equal(f.calls.filter(c=>c.command==='session_native_input').length,sends);
 }
 const legacy=fixture(); await flush();
 assert.match(legacy.microphone.title,/整句自动提交/);
});

// CI regressions reproduce the original protocol's absence of task lifecycle /
// final-transcript events. Player mocks complete immediately after play().
test('native CI: early actions without task.updated become idle after animation; accepted waits for native outcome', async () => {
 const outcomes=[];
 for (const request of [
  {gesture:{kind:'type',text:'合成文字'}},
  {gesture:{kind:'open_app',app:'synthetic'}},
  {x:21,y:34,gesture:{kind:'click'}}
 ]) {
  const f=fixture(true,true); await flush(); f.native({kind:'native_ready',id:31});
  f.native({kind:'animation',id:31,token:1,...request}); await flush();
  assert.equal(f.plays.length,1);
  outcomes.push({busy:f.chat.busy,button:f.sendButton.dataset.action});
  assert.equal(f.calls.some(c=>c.command==='session_native_input'),false);
 }
 const ordinary=fixture(true,true); await flush(); ordinary.native({kind:'native_ready',id:32});
 ordinary.native({kind:'accepted',task_id:'normal',text:'普通任务'});
 ordinary.native({kind:'animation',id:32,token:1,x:21,y:34}); await flush();
 assert.equal(ordinary.chat.busy,true);
 ordinary.native({kind:'turn_done',task_id:'normal'});
 assert.equal(ordinary.chat.busy,false);
 assert.deepEqual(outcomes,[{busy:false,button:'send'},{busy:false,button:'send'},{busy:false,button:'send'}]);
});

test('native released routes into the actual player without ending the task or dispatching late contact', async () => {
 const f = fixture(true, true, true); await flush();
 f.native({kind:'native_ready', id:41});
 f.native({kind:'animation', id:41, token:1, x:10, y:20}); await flush();
 assert.equal(f.motions.length,1);
 f.native({kind:'released', id:40, token:1});
 assert.equal(f.motions[0].signal.aborted,false);
 f.native({kind:'released', id:41, token:1}); await flush();
 assert.equal(f.motions[0].signal.aborted,true);
 await f.motions[0].contact();
 assert.equal(f.calls.filter(c=>c.command==='session_contact').length,0);
 assert.equal(f.chat.busy,false);
 f.native({kind:'accepted', task_id:'next', text:'继续'});
 f.native({kind:'animation', id:41, token:2, x:30, y:40}); await flush();
 f.native({kind:'released', id:41, token:1, task_id:'old'});
 assert.equal(f.motions[1].signal.aborted,false);
 await f.motions[1].contact();
 f.native({kind:'released', id:41, token:2, task_id:'next'});
 assert.equal(f.motions[1].signal.aborted,false);
 f.motions[1].finish(); await flush();
 assert.equal(f.chat.busy,true);
 assert.equal(f.calls.filter(c=>c.command==='session_contact').length,1);
 assert.equal(f.calls.some(c=>c.command==='session_native_input'),false);
 f.native({kind:'turn_done', task_id:'next'});
 assert.equal(f.chat.busy,false);
});

test('native contact rejected after JS dispatch aborts the actual player without a second report', async () => {
 const f = fixture(true, true, true); await flush();
 f.invoke(command => { if(command==='session_contact') throw new Error('stale contact'); });
 f.native({kind:'native_ready', id:42});
 f.native({kind:'animation', id:42, token:1, x:10, y:20}); await flush();
 await assert.rejects(f.motions[0].contact(), /stale contact/); await flush();
 assert.equal(f.motions[0].signal.aborted,true);
 assert.equal(f.chat.busy,false);
 assert.match(f.reply.textContent,/stale contact/);
 assert.equal(f.calls.filter(c=>c.command==='session_contact').length,1);
 assert.equal(f.calls.find(c=>c.command==='session_contact').args.reached,true);
});

test('only the native stale-contact rejection silently cancels its dispatched animation', async () => {
 const f = fixture(true, true, true); await flush();
 f.invoke(command => { if(command==='session_contact') throw '触达信号已失效'; });
 f.native({kind:'native_ready', id:43});
 f.native({kind:'say', text:'原回复'});
 f.native({kind:'animation', id:43, token:1, x:10, y:20, gesture:{kind:'mouse_down'}}); await flush();
 await assert.rejects(f.motions[0].contact(), {name:'AbortError'}); await flush();
 assert.equal(f.motions[0].signal.aborted,true);
 assert.equal(f.chat.busy,false);
 assert.equal(f.reply.textContent,'原回复');
 assert.equal(f.calls.filter(c=>c.command==='session_contact').length,1);
 f.invoke(()=>undefined);
 f.native({kind:'animation', id:43, token:2, x:30, y:40}); await flush();
 await f.motions[1].contact(); f.motions[1].finish(); await flush();
 assert.equal(f.calls.filter(c=>c.command==='session_contact').length,2);
 assert.equal(f.chat.busy,false);
});
test('native CI: inactive speech followed by noise or audio error cannot retain a stale partial draft', async () => {
 const remaining=[];
 for (const ending of ['noise-with-Listening-label','audio-error-notice']) {
  const f=fixture(true,true); await flush(); f.native({kind:'native_ready',id:33});
  f.voice(); await flush(); f.native({kind:'live_state',on:true});
  f.native({kind:'accepted',task_id:'keep-running',text:'原任务'});
  f.input.value='我的手稿'; f.input.emit('input');
  const calls=f.calls.length;
  f.native({kind:'speech_start'}); f.native({kind:'partial',text:'噪声部分识别'});
  // Current bridge maps live.activity(active=False) to this event. Listening
  // label has no UI event and an audio error is currently a notice, not a final transcript.
  f.native({kind:'speech_end'});
  if(ending==='audio-error-notice') f.native({kind:'notice',text:'原生会话遇到问题，请稍后重试。'});
  await flush(); remaining.push(f.input.dataset.voiceDraft);
  assert.equal(f.input.value,'我的手稿');
  assert.equal(f.chat.busy,true);
  assert.equal(f.calls.length,calls);
  assert.equal(f.calls.some(c=>c.command==='session_native_input' && ['send','stop','mic_off'].includes(c.args.op)),false);
 }
 assert.deepEqual(remaining,['','']);
});
