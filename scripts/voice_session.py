"""Lifecycle of one native continuous-live input, without an action scheduler.

Microphone and local voice assets are imported only after an explicit listen.
The native session still owns VAD, partial ASR, task creation and cancellation.
"""
from __future__ import annotations

import asyncio
import json
from contextvars import ContextVar


_VOICE_ORIGIN = ContextVar('perch_voice_origin', default=None)


class VoiceTaskSessionMixin:
    """Discard an old ASR coroutine at the input boundary, never replay it."""
    async def _start_task(self, text, *, source):
        if source == 'voice' and not self.ws.voice.accepts_origin():
            return
        await super()._start_task(text, source=source)


class LiveVoiceSession:
    def __init__(self, pipe, *, audio_factory=None, prepare=None):
        self.pipe = pipe
        self.audio_factory = audio_factory
        self.prepare = prepare
        self.uid = None
        self.ready = False
        self.native_on = False
        self._generation = 0
        self._source = None
        self._opening = None
        self._ending = False
        self._close_lock = asyncio.Lock()
        self._jobs = set()
        self._utterance = 0
        self._awaiting_asr = False
        self._hardware_failed = False

    def accepts_origin(self):
        # Only closing/reopening the mic invalidates its source. A new VAD
        # onset must not discard an earlier final result still being decoded.
        return self.uid is not None and not self._ending and _VOICE_ORIGIN.get() == (
            self.uid, self._generation)

    def _spawn(self, coroutine):
        job = asyncio.create_task(coroutine)
        self._jobs.add(job)
        job.add_done_callback(self._jobs.discard)
        return job

    async def _native(self, kind, **data):
        await self.pipe.session.handle_json(json.dumps({'type': kind, 'data': data}))

    def begin(self, uid):
        if self._hardware_failed:
            raise RuntimeError('Microphone close failed; private process must restart')
        if self.uid is not None:
            raise RuntimeError('Previous listening input is still open')
        self._generation += 1
        generation = self._generation
        self.uid, self.ready, self.native_on = uid, False, False
        self._utterance, self._awaiting_asr = 0, False
        self._opening = self._spawn(self._open(uid, generation))

    def _current(self, uid, generation):
        return self.uid == uid and self._generation == generation and not self._ending

    async def _open(self, uid, generation):
        try:
            prepare, factory = self.prepare, self.audio_factory
            if prepare is None or factory is None:
                try:
                    from .live_audio import prepare_voice, LiveAudioSource
                except ImportError:
                    from live_audio import prepare_voice, LiveAudioSource
                prepare = prepare or prepare_voice
                factory = factory or LiveAudioSource
            await prepare(self.pipe.session)
            if not self._current(uid, generation):
                return
            await self._native('live.start')
            if not self._current(uid, generation) or not self.native_on:
                return
            source = factory()
            self._source = source

            async def binary(raw):
                if self._current(uid, generation) and self.native_on:
                    origin = _VOICE_ORIGIN.set((uid, generation))
                    try:
                        await self.pipe.session.handle_binary(raw)
                    finally:
                        _VOICE_ORIGIN.reset(origin)

            def failed(error):
                if self._current(uid, generation):
                    self._spawn(self.stop(uid, kind='error', text=(
                        f'麦克风采集已停止（{type(error).__name__}），请检查设备后重试。')))

            await source.start(binary, failed)
            if not self._current(uid, generation):
                await source.close()
                return
            self.ready = True
            self.pipe._emit(uid, 'listening')
        except asyncio.CancelledError:
            raise
        except Exception as error:
            if self._current(uid, generation):
                await self.stop(uid, kind='error', text=(
                    f'本地语音输入启动失败（{type(error).__name__}），请检查语音模型和麦克风。'))

    async def stop(self, uid=None, *, kind='stopped', text='', native=True):
        async with self._close_lock:
            owner = self.uid
            if owner is None or (uid is not None and uid != owner):
                return
            self._ending = True
            self._generation += 1
            self.ready = False
            self.pipe.cancel_contact(owner)
            opening, self._opening = self._opening, None
            if opening is not None and opening is not asyncio.current_task() and not opening.done():
                opening.cancel()
            source, self._source = self._source, None
            cleanup_failed = False
            try:
                if source is not None:
                    try:
                        await source.close()
                    except asyncio.CancelledError:
                        cleanup_failed = self._hardware_failed = True
                        self._source = source
                        raise
                    except Exception:
                        cleanup_failed = True
                        self._hardware_failed = True
                        self._source = source  # Never lose an unconfirmed device.
                if opening is not None and opening is not asyncio.current_task():
                    await asyncio.gather(opening, return_exceptions=True)
                if native and self.pipe.session is not None:
                    # live.stop alone does not interrupt an executing user task.
                    for command, data in [('computer.input.nack', {'scope': 'escape'}), ('live.stop', {})]:
                        try:
                            await self._native(command, **data)
                        except Exception:
                            cleanup_failed = True
            finally:
                self.uid, self.native_on = None, False
                self._awaiting_asr = False
                self._ending = False
                try:
                    self.pipe._finish(owner, 'error' if cleanup_failed else kind,
                                      '语音输入关闭时出现问题，请检查麦克风状态。' if cleanup_failed else text,
                                      listening_terminal=True)
                finally:
                    if self._hardware_failed:
                        self.pipe._fatal_audio_close()

    async def on_event(self, kind, data):
        uid = self.uid
        if uid is None:
            return False
        if kind == 'live.state':
            self.native_on = data.get('on') is True
            if not self.native_on and not self._ending:
                # Do not close a source from inside its own binary callback.
                self._spawn(self.stop(uid, native=False))
            return True
        if self._ending:
            return kind in ('live.activity', 'live.transcript')
        if kind == 'live.activity' and data.get('who') == 'user':
            active = data.get('active') is True
            if active:
                self._utterance += 1
                self._awaiting_asr = False
                self.pipe._emit(uid, 'speech_start')
            else:
                self._awaiting_asr = True
                self.pipe._emit(uid, 'speech_end')
                self._spawn(self._utterance_finished(uid, self._generation, self._utterance))
            return True
        if kind == 'live.transcript' and data.get('role') == 'user':
            if not self.accepts_origin():
                return True
            text = data.get('text')
            if isinstance(text, str):
                final = data.get('final') is True
                if final:
                    self._awaiting_asr = False
                    self.pipe._pending_id = uid
                self.pipe._emit(uid, 'transcript' if final else 'partial', text)
            return True
        if kind == 'error' and data.get('code') == 'audio':
            if not self.accepts_origin():
                return True
            # A failed utterance is recoverable, including before the first task.
            if self.pipe._pending_id == uid:
                self.pipe._pending_id = None
            self._awaiting_asr = False
            if self.pipe._active_id() == uid:
                self.pipe._emit(uid, 'speech_end', '本地语音识别失败，请再说一次。',
                                final=True, failed=True, task_active=True)
            else:
                self.pipe._emit(uid, 'turn_error', '本地语音识别失败，请再说一次。')
            return True
        return False

    async def _utterance_finished(self, uid, generation, utterance):
        # The native ASR job is spawned immediately after speech_end is emitted.
        # Observe its completion rather than interpreting unrelated label events
        # as empty speech. No task or operation is created here.
        await asyncio.sleep(0)
        jobs = tuple(getattr(self.pipe.session, '_asr_tasks', ()))
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        if (not self._current(uid, generation) or utterance != self._utterance
                or not self._awaiting_asr):
            return
        self._awaiting_asr = False
        if self.pipe._active_id() == uid:
            self.pipe._emit(uid, 'speech_end', final=True, empty=True, task_active=True)
        else:
            self.pipe._emit(uid, 'turn_done', empty=True)

    async def close(self):
        await self.stop()
        current = asyncio.current_task()
        jobs = [job for job in self._jobs if job is not current]
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
