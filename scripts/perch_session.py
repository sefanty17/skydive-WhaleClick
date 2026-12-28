"""Native session transport: Windows app entry drives; injected tests default offline."""
from __future__ import annotations

import asyncio
import io
import json
import os
from pathlib import Path
import sys
import time
from contextlib import redirect_stdout
from contextvars import ContextVar

try:
    from .project_key import _load_api_key
    from .animation_executor import AnimationExecutor
    from .animation_registry import contact_gesture, create_animation_registry, follow_endpoints
    from .voice_session import LiveVoiceSession, VoiceTaskSessionMixin
    from .say_preview import SayPreview
except ImportError:  # Direct Python entry point used by the private transport.
    from project_key import _load_api_key
    from animation_executor import AnimationExecutor
    from animation_registry import contact_gesture, create_animation_registry, follow_endpoints
    from voice_session import LiveVoiceSession, VoiceTaskSessionMixin
    from say_preview import SayPreview


ROOT = Path(__file__).resolve().parents[1]
_UNAVAILABLE = "电脑操作尚未开放，本次没有执行真实操作。"
_ERROR = "处理请求时出现问题，请稍后重试。"
_CAPTURE_REQUEST = ContextVar("perch_capture_request", default=None)


class _QuietOutput(io.TextIOBase):
    """Discard upstream diagnostic prints, which can contain raw API errors."""

    def write(self, value):
        return len(value)

    def flush(self):
        pass


class _MeasuredLLM:
    """Observe call duration without changing model messages or returned content."""

    def __init__(self, inner, scope, pipe=None):
        self.inner = inner
        self.scope = scope
        self.pipe = pipe

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def for_session(self, session_id):
        child = self.inner.for_session(session_id) if hasattr(self.inner, "for_session") else self.inner
        return _MeasuredLLM(child, self.scope, self.pipe)

    def _check_capture(self):
        if self.pipe is not None and self.pipe.capture_error:
            raise RuntimeError(self.pipe.capture_error)

    async def detect_max_model_len(self):
        # The configured official model does not need a discovery request.
        return None

    def _finished(self, mode, started, completed):
        if self.scope is None:
            return
        usage = getattr(self.inner, "last_usage", {}) or {}
        usage = {key: value for key, value in usage.items()
                 if key in ("prompt_tokens", "completion_tokens", "total_tokens",
                            "prompt_cache_hit_tokens", "prompt_cache_miss_tokens")
                 and type(value) in (int, float)}
        self.scope.record("model.finished", mode=mode, completed=completed, usage=usage,
                          elapsed_ms=round((time.perf_counter() - started) * 1000, 3))

    async def stream_fast_action(self, messages):
        started, completed = time.perf_counter(), False
        preview = SayPreview()
        pipe = self.pipe
        # Freeze ownership before awaiting the provider. A cancelled provider
        # may still yield; never relabel its output as the replacement task.
        tid = pipe._current_task if pipe is not None else None
        uid = pipe._tasks.get(tid) if pipe is not None else None
        try:
            self._check_capture()
            async for delta in self.inner.stream_fast_action(messages):
                self._check_capture()
                # UnifiedDualModeLLM yields SSE delta.content strings only;
                # reasoning_content never enters this observer.
                text = preview.feed(delta)
                if (text is not None and uid is not None
                        and pipe._current_task == tid and pipe._tasks.get(tid) == uid
                        and pipe._requests.get(uid, {}).get("accepted")
                        and pipe._pending_id in (None, uid)
                        and not pipe.session.runtime._cancel_event.is_set()):
                    pipe._emit(uid, "say_preview", text, task_id=tid)
                yield delta
            completed = True
        finally:
            self._finished("fast", started, completed)

    async def reflect_low_thinking(self, messages):
        started, completed = time.perf_counter(), False
        try:
            self._check_capture()
            result = await self.inner.reflect_low_thinking(messages)
            self._check_capture()
            completed = True
            return result
        finally:
            self._finished("review", started, completed)


class Pipe:
    """Only the WebSocket-shaped interface; no listening socket or GUI."""

    def __init__(self, reader=None, writer=None, contact_timeout=30.0, scope=None, desktop=False,
                 *, audio_factory=None, voice_prepare=None):
        self.reader = reader if reader is not None else sys.stdin
        self.writer = writer if writer is not None else sys.stdout
        self.session = None
        self.problem = None
        self._created = False
        self._pending_id = None
        self._current_task = None
        # Rust's session transport and native task serials both increase. Keep
        # scalar watermarks instead of retaining every finished request/task.
        self._last_request_id = None
        self._last_task_serial = 0
        self._tasks = {}
        self._requests = {}
        self._cancel_jobs = set()
        self.contact_timeout = contact_timeout
        self._animation_token = 0
        self._contact = None
        self.scope = scope
        self.desktop = desktop
        self.capture_error = None
        self._capture_recovering = None
        self._capture_recovery_job = None
        self._executing_contact = None
        self._execute_started = None
        self._live_text = None
        self.voice = LiveVoiceSession(self, audio_factory=audio_factory, prepare=voice_prepare)
        self._audio_fatal = None
        self._audio_fatal_error = False
        self.animation_registry = create_animation_registry(
            self._play_contact, self._play_follow, self._play_stationary, self._play_expression,
        )

    def _emit(self, uid, kind, text="", **data):
        self.writer.write(json.dumps(
            {"id": uid, "kind": kind, "text": text, **data}, ensure_ascii=False,
        ) + "\n")
        self.writer.flush()

    def cancel_contact(self, uid=None):
        pending = self._contact
        if pending is not None and (uid is None or pending[0] == uid):
            self._contact = None
            pending[2].cancel()

    def _fatal_audio_close(self):
        self._audio_fatal_error = True
        if self._audio_fatal is not None:
            self._audio_fatal()

    async def before_execute(self, cmd, frame):
        await self.animation_registry.before_execute(cmd, frame)
        if self.capture_error:
            raise RuntimeError(self.capture_error)
        if self.scope is not None:
            self.scope.guard(cmd, frame)
            self._execute_started = time.perf_counter()
            self.scope.record("execute", raw=cmd.raw, verb=cmd.verb,
                              args=cmd.args, frame_seq=getattr(frame, "seq", None))

    async def after_execute(self, cmd, frame):
        pending, self._executing_contact = self._executing_contact, None
        try:
            if self.scope is not None and self._execute_started is not None:
                started, self._execute_started = self._execute_started, None
                self.scope.record("execute.finished", verb=cmd.verb,
                                  elapsed_ms=round((time.perf_counter() - started) * 1000, 3))
        finally:
            if pending is not None:
                self._emit(pending[0], "released", token=pending[1])

    async def _play_expression(self, cmd, frame):
        self._emit_expression(cmd.verb.lower())

    def _emit_expression(self, verb):
        uid = self._active_id()
        if uid in self._requests:
            self._emit(uid, "expression", gesture={"kind": verb})

    async def _play_stationary(self, cmd, frame):
        await self._wait_for_contact(gesture=contact_gesture(cmd))

    async def _play_follow(self, cmd, frame):
        await self._play_contact(cmd, frame, follow=True)

    async def _play_contact(self, cmd, frame, *, follow=False):
        from skydive_agent.actions.windows_executor import (
            get_windows_primary_bounds, map_windows_coords,
        )

        if follow and cmd.verb.lower() != "drag":
            # The native wire executor uses the latest client frame for drawing.
            frame = getattr(self.session, "latest_app_frame", None) or frame
        bounds = get_windows_primary_bounds()
        coord_space = self.session.runtime.cfg.agent.coord_space

        def point(x, y):
            return map_windows_coords(
                x, y, frame=frame, primary_bounds=bounds, coord_space=coord_space,
            )

        animation = {}
        if follow:
            (x, y), (end_x, end_y) = follow_endpoints(cmd, point)
            animation["drag"] = {"x": end_x, "y": end_y}
        else:
            x, y = point(cmd.args["x"], cmd.args["y"])
        if gesture := contact_gesture(cmd):
            animation["gesture"] = gesture
        await self._wait_for_contact(x=x, y=y, **animation)

    async def _wait_for_contact(self, **animation):
        uid = self._active_id()
        task_id = self._current_task
        if uid not in self._requests or self._contact is not None:
            raise RuntimeError("No available animation request")
        self._animation_token += 1
        token = self._animation_token
        contact = asyncio.get_running_loop().create_future()
        pending = (uid, token, contact)
        self._contact = pending
        if self.scope is not None or self.desktop:
            self._executing_contact = (uid, token)
        try:
            extra = {"wait_release": True} if self.scope is not None or self.desktop else {}
            self._emit(uid, "animation", token=token, **animation, **extra)
            reached = await asyncio.wait_for(contact, timeout=self.contact_timeout)
            if reached and self.voice.uid == uid:
                # Speech can start after the native worker's pause check, while
                # the character is travelling. Rejoin the same native gate here.
                runtime = self.session.runtime
                while not runtime._resume_event.is_set():
                    await runtime._resume_event.wait()
                # stop_current also opens the gate to drain cancelled workers.
                if runtime._cancel_event.is_set() or task_id != self._current_task:
                    raise asyncio.CancelledError
            if self._contact is not pending:
                raise asyncio.CancelledError
            if not reached:
                raise RuntimeError("Animation did not reach the target")
        finally:
            if self._contact is pending:
                self._contact = None
            if not contact.done():
                contact.cancel()

    def _finish(self, uid, kind, text="", *, listening_terminal=False):
        if not listening_terminal and uid is not None and uid == self._capture_recovering:
            # Do not invite a retry until native cancellation/finally has ended.
            return
        rec = self._requests.get(uid)
        live_turn = rec is not None and rec.get("live") and not listening_terminal
        if not live_turn:
            rec = self._requests.pop(uid, None)
            if self._live_text is not None and self._live_text[0] == uid:
                self._live_text = None
        if rec is not None:
            self.cancel_contact(uid)
            for tid in [tid for tid, request in self._tasks.items() if request == uid]:
                del self._tasks[tid]
            if self._pending_id == uid:
                self._pending_id = None
            rec["accepted"] = False
            self._emit(uid, "turn_" + kind if live_turn else kind, text)
            if self.scope is not None:
                self.scope.record("task.finished", request_id=uid, state=kind)

    def _active_id(self):
        # During supersession native task.updated closes the old task before
        # opening the new one. Never attribute the old terminal to pending input.
        tid = getattr(self.session, "_active_task_id", None) or self._current_task
        return self._tasks.get(tid)

    @staticmethod
    def _wire(kind, **data):
        return {"type": "websocket.receive", "text": json.dumps({"type": kind, "data": data})}

    async def accept(self):
        pass

    async def receive(self):
        if not self._created:
            self._created = True
            return self._wire("session.create", mode="drive" if self.scope is not None or self.desktop else "dry-run", live=False)
        while True:
            line = await asyncio.to_thread(self.reader.readline)
            if not line:
                self.cancel_contact()
                await self.voice.close()
                return {"type": "websocket.disconnect"}
            try:
                msg = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(msg, dict) or type(msg.get("id")) is not int:
                continue
            uid = msg["id"]
            # Contacts reuse the accepted request id, so consume them before
            # the send watermark; a token can resolve only its own live wait.
            if msg.get("op") == "contact":
                pending = self._contact
                if (pending is not None and uid == pending[0]
                        and type(msg.get("token")) is int and msg["token"] == pending[1]
                        and type(msg.get("reached")) is bool and not pending[2].done()):
                    pending[2].set_result(msg["reached"])
                    if self.scope is not None:
                        self.scope.record("contact", request_id=uid, token=msg["token"],
                                          reached=msg["reached"])
                continue
            if msg.get("op") == "stop":
                if uid == self.voice.uid:
                    await self.voice.stop(uid)
                    continue
                if uid == self._active_id() and uid in self._requests:
                    self.cancel_contact(uid)
                    return self._wire("computer.input.nack", scope="user")
                continue
            if msg.get("op") == "live_text":
                if uid != self.voice.uid or not self.voice.ready:
                    continue
                text = msg.get("text")
                if not isinstance(text, str) or not text.strip():
                    continue
                self._live_text = (uid, text)
                self._pending_id = uid
                return self._wire("input.text.append", text=text)
            if self._last_request_id is not None and uid <= self._last_request_id:
                continue
            self._last_request_id = uid
            # A new transport input supersedes the previous listening owner.
            # Its native cancellation must finish before binding a new owner.
            await self.voice.stop()
            self._requests[uid] = {"accepted": False}
            if msg.get("op") == "listen":
                if self.problem:
                    self._finish(uid, "error", self.problem)
                    continue
                if self._active_id() is not None:
                    self.cancel_contact()
                    await self.session.handle_json(json.dumps({
                        "type": "computer.input.nack", "data": {"scope": "user"},
                    }))
                self._requests[uid]["live"] = True
                try:
                    self.voice.begin(uid)
                except RuntimeError:
                    self._finish(uid, "error", "麦克风尚未安全释放，请重启语音会话。", listening_terminal=True)
                continue
            text = msg.get("text")
            if msg.get("op") != "send" or not isinstance(text, str) or not text.strip():
                self._finish(uid, "error", "请输入有效的文字请求。")
                continue
            if self.problem:
                self._finish(uid, "error", self.problem)
                continue
            self._pending_id = uid
            return self._wire("input.text.append", text=text)

    def _cancel_disabled_task(self):
        tid = self._current_task

        async def cancel():
            if getattr(self.session, "_active_task_id", None) == tid:
                await self.session.handle_json(json.dumps({
                    "type": "computer.input.nack", "data": {"scope": "user"},
                }))

        job = asyncio.create_task(cancel())
        self._cancel_jobs.add(job)
        job.add_done_callback(self._cancel_jobs.discard)

    async def observe_result(self, event):
        # Normal wait commands are handled inside the native scheduler, bypassing
        # the executor entirely. Observe their start, never sleep or dispatch here.
        if event.type == "action.emit" and event.data.get("verb") == "wait":
            self._emit_expression("wait")
        # Native dry-run may finish locally without computer.commands. Keep its
        # ActionResult intact, but never present simulated OS work as completion.
        if self.scope is not None and event.type in ("action.emit", "action.result"):
            # Commands are project-scoped; do not copy arbitrary model replies,
            # provider error bodies or request headers into acceptance evidence.
            allowed = ("step", "raw", "verb", "args", "ok", "elapsed_ms", "simulated")
            data = {key: event.data[key] for key in allowed if key in event.data}
            self.scope.record(event.type, **data)
        if event.type != "action.result":
            return
        data = event.data
        if data.get("simulated") is True and data.get("verb") not in ("noop", "done"):
            uid = self._active_id()
            if uid not in self._requests:
                return
            self._finish(uid, "error", _UNAVAILABLE)
            self._cancel_disabled_task()

    async def send_text(self, payload):
        msg = json.loads(payload)
        kind, data = msg.get("type"), msg.get("data") or {}
        if await self.voice.on_event(kind, data):
            return
        if kind == "task.updated":
            tid, state = data.get("task_id"), data.get("state")
            if state == "active":
                # task_id is the upstream decimal _task_serial. Old active
                # notifications cannot attach themselves to a newer input.
                if not isinstance(tid, str) or not tid.isdecimal():
                    return
                serial = int(tid)
                if serial < self._last_task_serial:
                    return
                new_task = tid not in self._tasks
                if new_task:
                    owner = self._pending_id
                    if owner is None and self.voice.uid is not None and self.voice.native_on:
                        owner = self.voice.uid
                    if serial <= self._last_task_serial or owner is None:
                        return
                    self._last_task_serial = serial
                    self._tasks[tid] = owner
                    self._pending_id = None
                self._current_task = tid
                uid = self._tasks.get(tid)
                rec = self._requests.get(uid)
                if rec is not None and ((rec.get("live") and new_task) or not rec["accepted"]):
                    rec["accepted"] = True
                    if rec.get("live"):
                        manual = self._live_text
                        if manual is not None and manual[0] == uid and data.get("title") == manual[1].strip():
                            self._live_text = None
                            self._emit(uid, "accepted", manual[1], source="text", task_id=tid)
                        else:
                            self._emit(uid, "accepted", source="voice", task_id=tid)
                    else:
                        self._emit(uid, "accepted")
            elif state in ("done", "stopped"):
                if tid != self._current_task:
                    self._tasks.pop(tid, None)
                    return
                uid = self._tasks.get(tid)
                if data.get("outcome") == "error":
                    self._finish(uid, "error", self.capture_error or _ERROR)
                else:
                    self._finish(uid, state)
                if tid == self._current_task:
                    self._current_task = None
        elif kind == "ink.draw":
            tid = data.get("task_id")
            if tid and tid != self._current_task:
                return
            uid = self._tasks.get(tid) if tid else self._active_id()
            # Native auto-clear precedes task.updated for the incoming request.
            if uid is None and not tid and self._current_task is None and data.get("shape") == "clear":
                uid = self._pending_id
                data = {**data, "auto": True}
            if uid in self._requests:
                self._emit(uid, "ink", ink=data)
        elif kind == "say":
            if data.get("task_id") and data["task_id"] != self._current_task:
                return
            uid = self._tasks.get(data.get("task_id")) if data.get("task_id") else self._active_id()
            rec = self._requests.get(uid)
            if rec and isinstance(data.get("text"), str):
                self._emit(uid, "say", data["text"])
        elif kind == "error":
            if data.get("task_id") and data["task_id"] != self._current_task:
                return
            uid = self._tasks.get(data.get("task_id")) if data.get("task_id") else self._active_id()
            # A closed task may still be emitting shutdown events while the
            # next input awaits acceptance; do not fail that newer request.
            if uid is None and self._current_task is None and not data.get("task_id"):
                uid = self._pending_id
            self._finish(uid, "error", self.capture_error or _ERROR)
        elif kind == "computer.commands":
            results = [
                {"cmd_id": cmd["cmd_id"], "ok": False, "error": _UNAVAILABLE}
                for cmd in data.get("cmds", [])
                if isinstance(cmd, dict) and isinstance(cmd.get("cmd_id"), str)
            ]
            await self.session.handle_json(json.dumps({
                "type": "computer.command.results", "data": {"results": results},
            }))
            self._finish(self._active_id(), "error", _UNAVAILABLE)
            self._cancel_disabled_task()


async def run(llm=None, *, scope=None, desktop=False, audio_factory=None, voice_prepare=None,
              audio_fatal=None):
    """Run one reusable native session; llm injection is for offline tests."""
    source = str(ROOT / ".work" / "miniskydive-source-review" / "src")
    if source not in sys.path:
        sys.path.insert(0, source)
    if os.environ.get("PERCH_NO_DESKTOP") == "1":
        desktop = False
        if scope is not None:
            raise ValueError("PERCH_NO_DESKTOP forbids an execution scope")
    elif scope is None and os.environ.get("PERCH_TEST_PAGE_DIR"):
        from phase4_scope import PageScope
        page_dir = Path(os.environ["PERCH_TEST_PAGE_DIR"])
        if not page_dir.is_absolute():
            raise ValueError("PERCH_TEST_PAGE_DIR must be absolute")
        scope = PageScope(page_dir)
        desktop = False
    elif scope is None and os.environ.get("PERCH_VERIFY_DESKTOP_DIR"):
        from phase4_scope import DesktopCheck
        check_dir = Path(os.environ["PERCH_VERIFY_DESKTOP_DIR"])
        if not check_dir.is_absolute():
            raise ValueError("PERCH_VERIFY_DESKTOP_DIR must be absolute")
        scope = DesktopCheck(check_dir)
        desktop = True
    ws = Pipe(scope=scope, desktop=desktop, audio_factory=audio_factory, voice_prepare=voice_prepare)
    # A device whose close failed must not survive into a second recording in
    # this private process. Offline tests may inject a non-exiting observer.
    ws._audio_fatal = audio_fatal if audio_fatal is not None else lambda: os._exit(2)
    base = None
    http_client = None
    # Do not redirect stdout at import time. Keep this private process's native
    # diagnostics away from both the protocol and error messages sent to the UI.
    with redirect_stdout(_QuietOutput()):
        try:
            from skydive_agent.agent.runtime import SkyDiveRuntime
            from skydive_agent.api.skydive_session import SkydiveAppSession
            from skydive_agent.config import AppConfig

            cfg = AppConfig()
            cfg.llm.base_url = "https://api.deepseek.com"
            cfg.llm.model = "deepseek-flash"
            if llm is None:
                key = _load_api_key()
                if key:
                    cfg.llm.api_key_value = key
                else:
                    ws.problem = "未配置 DeepSeek 官方 API 密钥。"
            cfg.agent.dry_run = scope is None and not desktop
            cfg.agent.device_target = "windows"
            cfg.agent.auto_capture_screen = False
            cfg.agent.allow_slow_bash = False
            cfg.agent.proactive_screen_watch = False
            # Partials remain visible, but native early prep has no task.updated
            # authorization yet. Let the complete utterance create its task.
            cfg.agent.early_action_on_partial = False
            cfg.asr.mode = "mock"
            cfg.vad.backend = "energy"
            cfg.context.runs_dir = str(ROOT / ".work" / "session2" / "history")
            cfg.context.persistent_desktop_memory = False
            cfg.context.restore_recent_memory = False
            cfg.context.prefill_on_rollover = False
            if scope is not None or desktop:
                cfg.agent.watch_max_edge = 1280
                cfg.agent.jpeg_quality = 90
                cfg.agent.coord_space = "pixel"
                cfg.agent.virtual_cursor = False
            if scope is not None:
                cfg.agent.max_steps_per_task = scope.max_steps
                cfg.llm.timeout_s = scope.request_timeout
                cfg.llm.action_max_tokens = scope.max_output_tokens
                cfg.llm.reflect_max_tokens = scope.max_output_tokens
                cfg.context.runs_dir = str(scope.out / "history")
                if llm is None:
                    import httpx
                    from skydive_agent.llm.client import UnifiedDualModeLLM
                    requests = 0

                    async def limit_request(request):
                        nonlocal requests
                        if (request.method != "POST" or request.url.scheme != "https"
                                or request.url.host != "api.deepseek.com"
                                or request.url.path not in ("/chat/completions", "/v1/chat/completions")):
                            raise RuntimeError("Unexpected model endpoint")
                        if requests >= scope.max_requests or len(request.content) > 2_000_000:
                            raise RuntimeError("Isolated test model budget exhausted")
                        payload = json.loads(request.content)
                        images = 0

                        def text_only(value):
                            nonlocal images
                            if isinstance(value, list):
                                return [text_only(item) for item in value]
                            if isinstance(value, dict):
                                if value.get("type") == "image_url":
                                    images += 1
                                    return {"type": "image_url"}
                                return {key: text_only(item) for key, item in value.items()}
                            return value

                        text_bytes = len(json.dumps(text_only(payload), ensure_ascii=False).encode("utf-8"))
                        if (images > 12 or text_bytes > 64_000
                                or payload.get("model") != "deepseek-flash"
                                or type(payload.get("max_tokens")) is not int
                                or not 0 < payload["max_tokens"] <= 2048):
                            raise RuntimeError("Isolated test model payload limit exceeded")
                        requests += 1
                        scope.record("model.request", number=requests,
                                     bytes=len(request.content), text_bytes=text_bytes,
                                     images=images, model=cfg.llm.model)

                    http_client = httpx.AsyncClient(
                        timeout=httpx.Timeout(scope.request_timeout, connect=10.0),
                        follow_redirects=False, event_hooks={"request": [limit_request]},
                    )
                    llm = UnifiedDualModeLLM(cfg.llm, http_client=http_client)
                    # Official DeepSeek does not support the local image dedup probe.
                    llm._dedup_checked = True
                llm = _MeasuredLLM(llm, scope, ws)
            elif desktop:
                if llm is None:
                    import httpx
                    from skydive_agent.llm.client import UnifiedDualModeLLM
                    http_client = httpx.AsyncClient(
                        timeout=httpx.Timeout(cfg.llm.timeout_s, connect=10.0),
                        follow_redirects=False,
                    )
                    llm = UnifiedDualModeLLM(cfg.llm, http_client=http_client)
                    llm._dedup_checked = True
                llm = _MeasuredLLM(llm, None, ws)
            if scope is not None and desktop:
                llm.pipe = ws
            if desktop:
                try:
                    from .desktop_session import MemoryHistory
                except ImportError:
                    from desktop_session import MemoryHistory
                base = SkyDiveRuntime(cfg, llm=llm, history=MemoryHistory())
            else:
                base = SkyDiveRuntime(cfg, llm=llm)
            class NativeInputSession(VoiceTaskSessionMixin, SkydiveAppSession):
                pass
            if scope is not None or desktop:
                loop = asyncio.get_running_loop()

                class PageSession(NativeInputSession):
                    async def _start_task(self, text, *, source):
                        if source == "voice" and not ws.voice.accepts_origin():
                            return
                        recovery = ws._capture_recovery_job
                        if recovery is not None and not recovery.done():
                            await asyncio.shield(recovery)
                        if source == "voice" and not ws.voice.accepts_origin():
                            return
                        ws.capture_error = None
                        generation = object()
                        self._capture_generation = generation
                        context = _CAPTURE_REQUEST.set(generation)
                        try:
                            await super()._start_task(text, source=source)
                        finally:
                            _CAPTURE_REQUEST.reset(context)
                        task = self.runtime._active_task
                        tid = self._active_task_id
                        if task is None:
                            return

                        async def failed_task():
                            if (self.runtime._active_task is task and self._active_task_id == tid
                                    and ws._capture_recovering is None):
                                # Native initial capture precedes its own try/finally.
                                # Report that uncaught failure through native events,
                                # then use native stop to restore the reusable session.
                                if scope is not None:
                                    scope.record("task.failure", failure="initialization")
                                await self.runtime._emit("error", stage="capture", message=ws.capture_error or _ERROR, goal=True)
                                await self.runtime.stop_current(reason="scope_failure")

                        def observe_failure(done):
                            if (not done.cancelled() and done.exception() is not None
                                    and ws._capture_recovering is None):
                                job = asyncio.create_task(failed_task())
                                ws._cancel_jobs.add(job)
                                job.add_done_callback(ws._cancel_jobs.discard)

                        task.add_done_callback(observe_failure)

                    def _capture_local_target(self, *, max_edge, jpeg_quality, seq):
                        if not desktop:
                            return scope.capture(seq=seq, max_edge=max_edge, jpeg_quality=jpeg_quality)
                        # Both product and acceptance use this exact native entry.
                        # Validation surrounds capture in the same synchronous worker.
                        if self._active_task_id is None:
                            raise RuntimeError("No active user request for capture")
                        generation = _CAPTURE_REQUEST.get()
                        if generation is None or generation is not self._capture_generation:
                            raise RuntimeError("Capture belongs to a previous request")
                        if ws.capture_error:
                            raise RuntimeError(ws.capture_error)
                        tid = self._active_task_id
                        try:
                            from skydive_agent.actions.windows_executor import capture_windows_screen
                            if scope is not None:
                                scope.before_capture()
                            frame = capture_windows_screen(
                                seq=seq, max_edge=max_edge, jpeg_quality=jpeg_quality,
                            )
                            if scope is not None:
                                frame = scope.verify_frame(frame, jpeg_quality=jpeg_quality)
                            return frame
                        except Exception as exc:
                            if scope is not None and hasattr(scope, "abort_capture"):
                                scope.abort_capture()
                            if scope is not None:
                                scope.record("capture.failed", failure="capture_or_boundary")
                            message = (
                                "主屏画面采集或验收边界检查失败，请检查桌面状态后重试。"
                                if scope is not None else
                                f"无法采集 Windows 主屏画面（{type(exc).__name__}），请检查屏幕权限和桌面状态后重试。"
                            )

                            async def report_capture_failure():
                                uid = ws._capture_recovering
                                try:
                                    await self.runtime.stop_current(reason="capture_failure")
                                finally:
                                    ws._capture_recovering = None
                                    ws._finish(uid, "error", message)

                            def schedule_failure():
                                if (self._active_task_id != tid
                                        or generation is not self._capture_generation
                                        or ws._capture_recovering is not None):
                                    return
                                ws.capture_error = message
                                ws._capture_recovering = ws._active_id()
                                job = asyncio.create_task(report_capture_failure())
                                ws._capture_recovery_job = job
                                ws._cancel_jobs.add(job)
                                job.add_done_callback(ws._cancel_jobs.discard)

                            loop.call_soon_threadsafe(schedule_failure)
                            raise RuntimeError(message) from None

                    def _provide_latest_frame(self, seq):
                        return self._capture_local_target(
                            seq=seq, max_edge=max(640, self.runtime.cfg.agent.watch_max_edge),
                            jpeg_quality=self.runtime.cfg.agent.jpeg_quality,
                        )

                    async def _capture_fresh_frame(self, seq):
                        return await asyncio.to_thread(self._provide_latest_frame, seq)

                session = PageSession(ws, base)
                # Cover explicit runtime capture entry points as well as normal,
                # fresh-post-action and slow-review providers. There is no desktop fallback.
                base._capture_native_screen = session._capture_local_target
                session.runtime._capture_native_screen = session._capture_local_target
                if desktop:
                    session.runtime.history = MemoryHistory(session.session_id)
                # HistoryStore otherwise persists a preview of provider reasoning.
                # Keep native decisions/results while omitting that private field.
                log_reflection = session.runtime.history.log_reflection

                def log_public_reflection(*args, **kwargs):
                    kwargs.pop("reasoning_preview", None)
                    return log_reflection(*args, **kwargs)

                session.runtime.history.log_reflection = log_public_reflection
            else:
                session = NativeInputSession(ws, base)
            ws.session = session
            # Wrap this session's native dispatcher once. The realtime bridge
            # is created later and obtains the same decorated reference.
            decorated = AnimationExecutor(session.runtime.executor, ws.before_execute, ws.after_execute)
            session.runtime.executor = decorated
            session._wire_executor = decorated
            session.runtime.on_event(ws.observe_result)
            await session.run()
        except Exception:
            if ws.voice.uid is not None:
                await ws.voice.stop(kind="error", text=_ERROR)
            uid = ws._active_id()
            ws._finish(uid if uid is not None else ws._pending_id, "error", _ERROR)
        finally:
            await ws.voice.close()
            ws.cancel_contact()
            if ws._cancel_jobs:
                await asyncio.gather(*ws._cancel_jobs, return_exceptions=True)
            if base is not None:
                await base.aclose()
            if http_client is not None:
                await http_client.aclose()


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    asyncio.run(run(desktop=sys.platform == "win32" and os.environ.get("PERCH_NO_DESKTOP") != "1"))
