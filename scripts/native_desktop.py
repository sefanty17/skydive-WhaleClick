"""JSON-lines presentation bridge to the original MiniSkydive Windows session."""
from __future__ import annotations

import asyncio
from contextlib import redirect_stdout, redirect_stderr
import json
import os
from pathlib import Path
import sys
import threading

ROOT = Path(__file__).resolve().parents[1]
for _path in (ROOT / '.work/miniskydive-source-review/src',
              ROOT / '.work/voice-deps/site-packages'):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

try:
    from .animation_executor import AnimationExecutor
    from .animation_registry import create_animation_registry, contact_gesture, follow_endpoints
    from .say_preview import SayPreview
except ImportError:
    from animation_executor import AnimationExecutor
    from animation_registry import create_animation_registry, contact_gesture, follow_endpoints
    from say_preview import SayPreview


class _ObservedSocket:
    def __init__(self, inner, bridge):
        self.inner, self.bridge = inner, bridge

    def __getattr__(self, name):
        return getattr(self.inner, name)

    async def send_text(self, payload):
        # Always deliver the exact native message first, including probes and
        # commands that have no corresponding pet UI event.
        await self.inner.send_text(payload)
        try:
            self.bridge.observe_message(payload)
        except Exception:
            pass  # A UI observer must never interrupt native transport.


class _PreviewLLM:
    def __init__(self, inner, bridge, session):
        self.inner, self.bridge, self.session = inner, bridge, session

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def for_session(self, session_id):
        return _PreviewLLM(self.inner.for_session(session_id), self.bridge, self.session)

    async def stream_fast_action(self, messages):
        preview = SayPreview()
        task_id = str(self.session._active_task_id or '')
        async for delta in self.inner.stream_fast_action(messages):
            try:
                text = preview.feed(delta)
                if text is not None:
                    self.bridge.emit('say_preview', text, task_id=task_id)
            except Exception:
                pass  # Observation must preserve every original provider delta.
            yield delta


class DesktopBridge:
    CONTACT_TIMEOUT = 30.0

    def __init__(self, writer, ui_id):
        self.writer, self.ui_id = writer, ui_id
        self.client = None
        self.session = None
        self._token = 0
        self._contacts = {}
        self._presentations = {}
        self._executing = {}
        self.registry = create_animation_registry(
            self._contact, self._follow, self._stationary, self._expression,
        )

    def emit(self, kind, text='', **data):
        self.writer.write(json.dumps(
            {'id': self.ui_id, 'kind': kind, 'text': text, **data}, ensure_ascii=False,
        ) + '\n')
        self.writer.flush()

    def attach_session(self, session):
        self.session = session
        session.ws = _ObservedSocket(session.ws, self)
        decorated = AnimationExecutor(session.runtime.executor, self.registry.before_execute, self._after)
        session.runtime.executor = session._wire_executor = decorated
        session.runtime.llm = _PreviewLLM(session.runtime.llm, self, session)
        session.runtime.on_event(self._runtime_event)

    def observe_message(self, payload):
        event = json.loads(payload)
        kind, data = event.get('type'), event.get('data', {})
        text = str(data.get('text') or '')
        params = {k: v for k, v in data.items() if k not in ('id', 'kind', 'text')}
        if kind == 'task.updated' and data.get('state') == 'active':
            params['task_id'] = str(data.get('task_id') or '')
            self.emit('accepted', str(data.get('title') or ''), **params)
        elif kind == 'task.outcome':
            outcome = data.get('outcome')
            ending = 'error' if outcome == 'error' else ('done' if data.get('state') == 'done' else 'stopped')
            # Native reasons can contain provider diagnostics; keep them on the
            # native channel, never put them in the user-facing JSON stream.
            self.emit('turn_' + ending, task_id=str(data.get('task_id') or ''))
        elif kind == 'live.state':
            self.emit('live_state', text, **params)
        elif kind == 'live.activity' and data.get('who') == 'user':
            self.emit('speech_start' if data.get('active') else 'speech_end', text, **params)
        elif kind == 'live.transcript':
            self.emit('transcript' if data.get('final') else 'partial', text, **params)
        elif kind == 'say':
            params.setdefault('task_id', str(self.session._active_task_id or ''))
            self.emit('say', text, **params)
        elif kind == 'ink.draw':
            self.emit('ink', ink=data)
        elif kind == 'error':
            self.emit('notice', '原生会话遇到问题，请稍后重试。')

    async def _runtime_event(self, event):
        if event.type == 'action.emit' and str(event.data.get('verb', '')).lower() == 'wait':
            try:
                self.emit('expression', gesture={'kind': 'wait'},
                          task_id=str(self.session._active_task_id or ''))
            except Exception:
                pass

    async def _expression(self, cmd, frame):
        if cmd.verb.lower() != 'wait':
            try:
                self.emit('expression', gesture={'kind': cmd.verb.lower()},
                          task_id=str(self.session._active_task_id or ''))
            except Exception:
                # An unavailable pet window must not suppress native say/done.
                pass

    async def _stationary(self, cmd, frame):
        await self._wait(cmd, gesture=contact_gesture(cmd))

    async def _follow(self, cmd, frame):
        await self._contact(cmd, frame, follow=True)

    async def _contact(self, cmd, frame, *, follow=False):
        from skydive_agent.actions.windows_executor import get_windows_primary_bounds, map_windows_coords
        if follow and cmd.verb.lower() != 'drag':
            frame = self.session.latest_app_frame or frame
        bounds = get_windows_primary_bounds()
        def point(x, y):
            return map_windows_coords(x, y, frame=frame, primary_bounds=bounds,
                                     coord_space=self.session.runtime.cfg.agent.coord_space)
        data = {}
        if follow:
            (x, y), (end_x, end_y) = follow_endpoints(cmd, point)
            data['drag'] = {'x': end_x, 'y': end_y}
        else:
            x, y = point(cmd.args['x'], cmd.args['y'])
        if gesture := contact_gesture(cmd):
            data['gesture'] = gesture
        await self._wait(cmd, x=x, y=y, **data)

    async def _wait(self, cmd, **data):
        self._token += 1
        token = self._token
        future = asyncio.get_running_loop().create_future()
        self._contacts[token] = future
        self._presentations[token] = data
        task_id = str(self.session._active_task_id or '')
        self._executing[id(cmd)] = (token, task_id)
        try:
            self.emit('animation', token=token, wait_release=True, task_id=task_id, **data)
            if not await asyncio.wait_for(future, timeout=self.CONTACT_TIMEOUT):
                raise RuntimeError('Animation did not reach the target')
            # Do not add another pause policy; retain native cancellation.
            if self.session.runtime._cancel_event.is_set():
                raise asyncio.CancelledError
        finally:
            self._contacts.pop(token, None)
            self._presentations.pop(token, None)

    async def _after(self, cmd, frame):
        pending = self._executing.pop(id(cmd), None)
        if pending:
            token, task_id = pending
            self.emit('released', token=token, task_id=task_id)

    async def handle(self, message):
        op = message.get('op')
        if op == 'contact':
            if message.get('id') == self.ui_id:
                future = self._contacts.get(message.get('token'))
                if future is not None and not future.done():
                    future.set_result(message.get('reached') is True)
            return
        if op == 'attach':
            if type(message.get('id')) is int:
                self.ui_id = message['id']
                if self.client.ready.is_set():
                    self.emit('native_ready')
                for token, future in list(self._contacts.items()):
                    if not future.done():
                        self.emit('animation', token=token, wait_release=True,
                                  task_id=str(self.session._active_task_id or ''),
                                  **self._presentations[token])
            return
        kinds = {'send': 'input.text.append', 'mic_on': 'live.start',
                 'mic_off': 'live.stop', 'stop': 'computer.input.nack'}
        kind = kinds.get(op)
        if kind is None:
            self.emit('notice', '无法识别这条界面消息。')
            return
        data = {'text': message.get('text', '')} if op == 'send' else ({'scope': 'user'} if op == 'stop' else {})
        if not self.client.send(kind, data):
            self.emit('notice', '原生连接尚未就绪，请稍后重试。')


def _stdin_queue(reader):
    loop = asyncio.get_running_loop()
    queue = asyncio.Queue()
    def read():
        try:
            while (line := reader.readline()):
                loop.call_soon_threadsafe(queue.put_nowait, line)
        finally:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, None)
            except RuntimeError:
                pass
    threading.Thread(target=read, daemon=True, name='pet-stdin').start()
    return queue


async def run(reader=None, writer=None):
    reader = reader if reader is not None else sys.stdin
    writer = writer if writer is not None else sys.stdout
    lines = _stdin_queue(reader)
    first = await lines.get()
    if first is None:
        return
    attach = json.loads(first)
    if attach.get('op') != 'attach' or type(attach.get('id')) is not int:
        raise ValueError('First message must attach the UI')
    bridge = DesktopBridge(writer, attach['id'])
    try:
        await _serve(bridge, lines)
    except Exception:
        bridge.emit('error', '原生桌面会话未能运行，请检查本机配置。')


async def _serve(bridge, lines):
    try:
        from .native_host import load_desktop_config, serve_desktop
        from .native_client import NativeClient
    except ImportError:
        from native_host import load_desktop_config, serve_desktop
        from native_client import NativeClient
    cfg = load_desktop_config()
    async with serve_desktop(cfg, bridge.attach_session) as ws_url:
        client = bridge.client = NativeClient(ws_url, lambda text: bridge.emit('notice', text))
        network = asyncio.create_task(client.run())
        ready = asyncio.create_task(client.ready.wait())
        try:
            done, _ = await asyncio.wait((network, ready), return_when=asyncio.FIRST_COMPLETED)
            if network in done:
                await network
                raise RuntimeError('Native client exited before readiness')
            bridge.emit('native_ready')
            async def consume():
                while (line := await lines.get()) is not None:
                    try:
                        message = json.loads(line)
                    except (ValueError, TypeError):
                        bridge.emit('notice', '界面消息格式有误。')
                        continue
                    if not isinstance(message, dict):
                        bridge.emit('notice', '界面消息格式有误。')
                        continue
                    await bridge.handle(message)
            incoming = asyncio.create_task(consume())
            try:
                done, _ = await asyncio.wait((network, incoming), return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    await task
                if network in done:
                    raise RuntimeError('Native client exited')
            finally:
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)
        finally:
            ready.cancel()
            await client.close()
            network.cancel()
            await asyncio.gather(network, ready, return_exceptions=True)


def main():
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8')
    reader, writer = sys.stdin, sys.stdout
    # Native prints may include provider errors and credentials. They have a
    # separate discard stream; only the explicit JSON writer reaches Rust.
    with open(os.devnull, 'w', encoding='utf-8') as diagnostics:
        with redirect_stdout(diagnostics), redirect_stderr(diagnostics):
            try:
                asyncio.run(run(reader, writer))
            except Exception:
                writer.write(json.dumps({'id': 0, 'kind': 'error',
                                         'text': '原生桌面会话未能运行，请检查本机配置。'}, ensure_ascii=False) + '\n')
                writer.flush()


if __name__ == '__main__':
    main()
