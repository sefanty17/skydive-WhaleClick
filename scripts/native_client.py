"""Small UI adapter for the unmodified MiniSkydive Windows protocol client.

The host supplies project-local LOCALAPPDATA before constructing this adapter.
Screen capture, microphone streaming, commands, receipts, and reconnects all
remain in MiniSkydiveWindowsClient._network_main.
"""
from __future__ import annotations

import asyncio
import importlib
import importlib.util
from pathlib import Path
import queue
import sys
from typing import Callable

ROOT = Path(__file__).resolve().parents[1]


def _upstream():
    official = ROOT / '.work/miniskydive-source-review'
    for path in (official / 'src', official / 'windows'):
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(ROOT):
            raise RuntimeError('MiniSkydive dependency escaped the project directory')
        if str(resolved) in sys.path:
            sys.path.remove(str(resolved))
        sys.path.insert(0, str(resolved))
    windows_modules = ('miniskydive_win', 'ui_components', 'ui_glass', 'ui_i18n', 'ui_theme')
    expected = {name: (official / 'windows' / f'{name}.py').resolve(strict=True)
                for name in windows_modules}
    # sys.path does not override a previously imported namesake. Check those
    # and import origins before allowing the upstream module to use them.
    for name, path in expected.items():
        loaded = sys.modules.get(name)
        origin = (getattr(loaded, '__file__', None) if loaded is not None
                  else getattr(importlib.util.find_spec(name), 'origin', None))
        if origin is None or Path(origin).resolve() != path:
            raise RuntimeError(f'A different {name} shadows the official project dependency')
    source = (official / 'src').resolve()
    for name, loaded in tuple(sys.modules.items()):
        if name == 'skydive_agent' or name.startswith('skydive_agent.'):
            origin = getattr(loaded, '__file__', None)
            if origin is None or not Path(origin).resolve().is_relative_to(source):
                raise RuntimeError(f'A different {name} shadows the official project dependency')
    module = importlib.import_module('miniskydive_win')
    for name, path in expected.items():
        if Path(sys.modules[name].__file__).resolve() != path:
            raise RuntimeError(f'A different {name} shadows the official project dependency')
    return module


class _UIEvents(queue.Queue):
    """Consume headless UI events immediately; never retain upstream UI history."""

    def __init__(self, owner):
        super().__init__(maxsize=1)
        self.owner = owner

    def put(self, item, block=True, timeout=None):
        self.owner._ui_event(*item)


class NativeClient:
    def __init__(self, ws_url: str, on_notice: Callable[[str], None]):
        upstream = _upstream()

        class PetWindowsClient(upstream.MiniSkydiveWindowsClient):
            def _build_overlay_window(self):
                pass

        self.ready = asyncio.Event()
        self._on_notice = on_notice
        self._upstream = upstream
        self._closed = False
        self._task: asyncio.Task | None = None
        self.client = PetWindowsClient(ws_url, tk_module=upstream._HeadlessTkStub,
                                       owns_backend=False, virtual_cursor=False)
        self.client.live_on = False
        self.client.ui_queue = _UIEvents(self)

    def _notice(self, text):
        # Presentation failures must not break native transport or execution.
        try:
            self._on_notice(text)
        except Exception:
            pass

    def _ui_event(self, kind, data):
        if kind == 'session_started':
            self.ready.set()
        elif kind == 'status' and data in ('Reconnecting', 'Offline'):
            self.ready.clear()
            if not self._closed:
                self._notice('原生连接已断开，正在重新连接。')
        elif kind == 'uipi_warn':
            self._notice(str(data))
        elif kind == 'say':
            # Replies, transcripts, and backend errors are delivered once by
            # the host's session.emit listener. Only this client-local error
            # has no equivalent backend event.
            lang = self._upstream.resolve_language(self.client.ui_language_pref)
            if data == self._upstream.tr(lang, 'msg_mic_unavailable'):
                self._notice(str(data))

    def send(self, kind: str, data: dict) -> bool:
        """Accept input only on a ready connection; the caller retains failures.

        Await ready before the first input. Never replay an input from an old
        connection, whose operation might already have taken effect.
        """
        if kind not in ('input.text.append', 'live.start', 'live.stop',
                        'computer.input.nack'):
            raise ValueError(f'Unsupported native input: {kind}')
        if self._closed or not self.ready.is_set():
            return False
        accepted = self.client._post_net('json', {'type': kind, 'data': data})
        if accepted and kind in ('live.start', 'live.stop'):
            on = kind == 'live.start'
            self.client._apply_live_state(on, status_hint='Listening' if on else 'Paused')
        return accepted

    async def run(self):
        if self._closed:
            return
        if self._task is not None:
            raise RuntimeError('NativeClient is already running')
        self._task = asyncio.create_task(self.client._network_main())
        try:
            await self._task
        finally:
            self.ready.clear()

    async def close(self):
        self._closed = True
        self.ready.clear()
        self.client.live_on = False
        self.client.stop_flag.set()
        self.client._wake_live_event()
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
        self.client.root.destroy()
