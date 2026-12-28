"""User-enabled local microphone -> native MiniSkydive binary audio packets.

Importing this module never prepares a model or opens a device. The owner must
authorize listening and finish native live.start before calling start(), and
close this source before native live.stop. No audio is written to disk.
"""
from __future__ import annotations

import asyncio
import importlib
import inspect
import queue
import threading
import time
import sys
from dataclasses import replace
from pathlib import Path
from typing import Callable


class LiveAudioError(RuntimeError):
    """A local capture or native-audio-delivery failure, without remote fallback."""


class LiveAudioSource:
    def __init__(self, *, backend_factory=None, resample=None, media_header=None,
                 device=None, open_timeout=5.0, read_timeout=3.0,
                 send_timeout=5.0, clock: Callable[[], float] = time.time):
        # Dependency injection is internal to Python tests; no file/URL/external
        # audio source is exposed by the product protocol.
        self._backend_factory = backend_factory
        self._resample = resample
        self._header = media_header
        self._device = device
        self._open_timeout = open_timeout
        self._read_timeout = read_timeout
        self._send_timeout = send_timeout
        self._clock = clock
        self._lock = threading.Lock()
        self._generation = 0
        self._stream = None
        self._opening = None
        self._pump = None
        self._starting = False
        self._closing = False
        self._close_lock = asyncio.Lock()
        self._stopped = None
        self._pending = None
        self.sample_rate = 0

    @staticmethod
    def _close_stream(stream):
        try:
            stream.abort()
        except Exception:
            pass
        try:
            stream.close()
        except Exception as error:
            raise LiveAudioError("无法确认麦克风已关闭，请检查系统设备后重试。") from error

    def _open_stream(self, backend, callback, generation):
        rates = [24000]
        try:
            rate = round(backend.query_devices(self._device, "input")["default_samplerate"])
            if 8000 <= rate <= 192000:
                rates.append(rate)
        except Exception:
            pass
        rates.extend([48000, 44100, 16000])
        for rate in dict.fromkeys(rates):
            if generation != self._generation:
                return None
            stream = None
            try:
                if hasattr(backend, "check_input_settings"):
                    backend.check_input_settings(device=self._device, channels=1,
                                                 dtype="int16", samplerate=rate)
                stream = backend.RawInputStream(
                    samplerate=rate, blocksize=round(rate * 0.04),
                    device=self._device, channels=1, dtype="int16", callback=callback)
                if generation != self._generation:
                    self._dispose_open_stream(stream)
                    return None
                stream.start()
                with self._lock:
                    if generation == self._generation:
                        self._stream = stream
                        self.sample_rate = rate
                        return stream
                self._dispose_open_stream(stream)
                return None
            except Exception:
                if stream is not None and self._stream is stream:
                    raise
                if stream is not None:
                    self._dispose_open_stream(stream)
        raise LiveAudioError("无法开启本地麦克风，请检查设备和系统麦克风权限。")

    def _dispose_open_stream(self, stream):
        try:
            self._close_stream(stream)
        except LiveAudioError:
            with self._lock:
                if self._stream is None:
                    self._stream = stream
            raise

    async def start(self, on_binary, on_error):
        """Open only after explicit authorization; feed one native session.

        Startup errors raise here. Later capture/delivery errors close the
        device first and call on_error once. close() invalidates startup too.
        """
        if self._opening is not None and not self._opening.done():
            raise LiveAudioError("上一轮麦克风仍在准备或关闭，请稍后重试。")
        if self._starting or self._closing or self._stream is not None or self._pump is not None:
            raise LiveAudioError("本地麦克风已经开启或正在准备。")
        self._starting = True
        with self._lock:
            self._generation += 1
            generation = self._generation
        stopped = asyncio.Event()
        self._stopped = stopped
        loop = asyncio.get_running_loop()
        pending = queue.Queue(maxsize=8)  # at most ~320 ms, never old speech replay
        self._pending = pending
        wake = asyncio.Event()
        failure = [None]
        overflow_at = []

        def callback(indata, frames, _time_info, status):
            if generation != self._generation or failure[0] is not None:
                return
            try:
                if status:
                    isolated_overflow = getattr(status, "input_overflow", False) and not any(
                        getattr(status, name, False) for name in (
                            "input_underflow", "output_underflow", "output_overflow", "priming_output"))
                    if not isolated_overflow:
                        raise LiveAudioError("本地麦克风输入中断，请重新开启语音。")
                    now = time.monotonic()
                    overflow_at[:] = [stamp for stamp in overflow_at if now - stamp < 1]
                    overflow_at.append(now)
                    if len(overflow_at) >= 3:
                        raise LiveAudioError("麦克风连续丢失音频，已停止监听，请稍后重试。")
                pcm = bytes(indata)
                if not pcm or len(pcm) != frames * 2:
                    raise LiveAudioError("本地麦克风返回了无效的单声道音频。")
                pending.put_nowait(pcm)
            except queue.Full:
                failure[0] = LiveAudioError("本地语音处理跟不上麦克风，已停止监听。")
            except Exception as error:
                failure[0] = error
            try:
                loop.call_soon_threadsafe(wake.set)
            except RuntimeError:
                pass  # event loop already closed; late callbacks are discarded

        wait_stop = None
        try:
            if self._header is None or self._resample is None:
                native = importlib.import_module("skydive_agent.api.skydive_session")
                self._header = native.MEDIA_HEADER
                self._resample = native.resample_pcm16
            backend = (self._backend_factory() if self._backend_factory else
                       importlib.import_module("sounddevice"))
            opening = asyncio.create_task(asyncio.to_thread(
                self._open_stream, backend, callback, generation))
            self._opening = opening
            # Observe even an abandoned worker's exception. The worker checks
            # generation before/after opening and closes any late device itself.
            def observe_open(task):
                error = None if task.cancelled() else task.exception()
                if error is not None and generation != self._generation and self._stream is not None:
                    async def report_late_close():
                        try:
                            result = on_error(error)
                            if inspect.isawaitable(result):
                                await result
                        except Exception:
                            pass
                    loop.create_task(report_late_close())
            opening.add_done_callback(observe_open)
            wait_stop = asyncio.create_task(stopped.wait())
            done, _ = await asyncio.wait({opening, wait_stop}, timeout=self._open_timeout,
                                         return_when=asyncio.FIRST_COMPLETED)
            if generation != self._generation or wait_stop in done:
                raise asyncio.CancelledError
            if opening not in done:
                raise LiveAudioError("开启本地麦克风超时，已取消本次监听。")
            if opening.result() is None:
                raise asyncio.CancelledError
            self._pump = asyncio.create_task(self._run(
                generation, pending, wake, failure, on_binary, on_error))
        except asyncio.CancelledError:
            await self.close()
            raise
        except Exception as error:
            await self.close()
            if isinstance(error, LiveAudioError):
                raise
            raise LiveAudioError("本地麦克风依赖不可用，语音未开启。") from error
        finally:
            self._starting = False
            if wait_stop is not None:
                wait_stop.cancel()
                await asyncio.gather(wait_stop, return_exceptions=True)

    async def _run(self, generation, pending, wake, failure, on_binary, on_error):
        buffered = bytearray()
        sequence = 0
        try:
            while generation == self._generation:
                if failure[0] is not None:
                    raise failure[0]
                wake.clear()
                try:
                    pcm = pending.get_nowait()
                except queue.Empty:
                    try:
                        await asyncio.wait_for(wake.wait(), self._read_timeout)
                    except TimeoutError as error:
                        raise LiveAudioError("麦克风长时间没有返回音频，已停止监听。") from error
                    continue
                converted = self._resample(pcm, self.sample_rate, 24000)
                if not converted or len(converted) % 2:
                    raise LiveAudioError("本地麦克风音频转换失败。")
                buffered.extend(converted)
                while len(buffered) >= 1920 and generation == self._generation:
                    payload = bytes(buffered[:1920])  # 960 PCM16 samples = 40 ms
                    del buffered[:1920]
                    sequence = (sequence + 1) & 0xffffffff
                    packet = self._header.pack(2, self._clock(), sequence) + payload
                    try:
                        await asyncio.wait_for(on_binary(packet), self._send_timeout)
                    except TimeoutError as error:
                        raise LiveAudioError("本地语音会话处理超时，已停止监听。") from error
        except asyncio.CancelledError:
            raise
        except Exception as error:
            if generation == self._generation:
                error_generation = generation + 1
                try:
                    await self.close()
                except LiveAudioError as closing_error:
                    error = closing_error
                report = error if isinstance(error, LiveAudioError) else LiveAudioError("本地语音输入失败，已停止监听。")
                if self._generation != error_generation:
                    return
                try:
                    result = on_error(report)
                    if inspect.isawaitable(result):
                        await result
                except Exception:
                    pass  # an error-reporting failure must not revive the source
        finally:
            buffered.clear()
            while not pending.empty():
                try:
                    pending.get_nowait()
                except queue.Empty:
                    break

    async def close(self):
        """Idempotently revoke callbacks, discard queued PCM and close the mic."""
        async with self._close_lock:
            self._closing = True
            with self._lock:
                self._generation += 1
                stream = self._stream
            if self._stopped is not None:
                self._stopped.set()
            pending, self._pending = self._pending, None
            if pending is not None:
                while not pending.empty():
                    try:
                        pending.get_nowait()
                    except queue.Empty:
                        break
            pump, self._pump = self._pump, None
            if pump is not None and pump is not asyncio.current_task():
                pump.cancel()
            try:
                # Revoke hardware before waiting for a slow native consumer.
                if stream is not None:
                    await asyncio.to_thread(self._close_stream, stream)
                    with self._lock:
                        if self._stream is stream:
                            self._stream = None
            finally:
                self._closing = False
            if pump is not None and pump is not asyncio.current_task():
                await asyncio.wait({pump}, timeout=self._send_timeout)


async def prepare_voice(session):
    """Lazily install strictly local engines after the user's listen request.

    A canceled preparation can finish a CPU worker, but it cannot attach engines
    or enable native listening. Model preparation itself never opens a mic.
    """
    runtime = session.runtime
    ready = getattr(runtime, "_perch_voice_bundle", None)
    if ready is not None and runtime.asr is ready[0] and runtime.vad is ready[1]:
        runtime.vad.reset()
        return
    task = getattr(runtime, "_perch_voice_preparing", None)
    if task is None or task.done():
        task = asyncio.create_task(_prepare_voice(runtime))
        runtime._perch_voice_preparing = task
    try:
        await asyncio.wait_for(task, timeout=45)
    except asyncio.CancelledError:
        raise
    except Exception as error:
        raise LiveAudioError("本地语音模型或依赖不可用，文字输入仍可使用。") from error
    finally:
        if task.done() and getattr(runtime, "_perch_voice_preparing", None) is task:
            runtime._perch_voice_preparing = None


async def _prepare_voice(runtime):
    root = Path(__file__).resolve().parents[1]
    assets = root / ".work" / "voice-assets"
    model_dir = assets / "sensevoice"
    for path in (model_dir / "model.int8.onnx", model_dir / "tokens.txt", assets / "silero_vad.onnx"):
        if not path.is_file() or path.stat().st_size == 0:
            raise LiveAudioError("本地语音模型尚未准备完成，文字输入仍可使用。")
    def construct():
        local_deps = str(root / ".work" / "voice-deps" / "site-packages")
        if local_deps not in sys.path:
            sys.path.append(local_deps)  # preserve existing numpy/ORT/sounddevice
        asr_module = importlib.import_module("skydive_agent.audio.asr")
        vad_module = importlib.import_module("skydive_agent.audio.vad")
        asr_cfg = replace(runtime.cfg.asr, mode="local", local_model_dir=str(model_dir), language="zh")
        # 中文多步指令的逗号停顿需保留整句，避免拆成互相打断的任务。
        vad_cfg = replace(runtime.cfg.vad, backend="silero", sample_rate=16000, hangover_ms=650,
                          silero_model_path=str(assets / "silero_vad.onnx"))
        return (asr_module.LocalSenseVoiceASR(asr_cfg, auto_download=False),
                vad_module.SileroVAD(vad_cfg), asr_cfg, vad_cfg)
    # Silero constructs its ONNX session synchronously. ASR's public prewarm
    # already uses a worker; do not call its private loader a second time.
    asr, vad, asr_cfg, vad_cfg = await asyncio.to_thread(construct)
    await asr.prewarm()
    runtime.cfg.asr, runtime.cfg.vad = asr_cfg, vad_cfg
    runtime.asr, runtime.vad = asr, vad
    runtime._owns_asr = True
    runtime._perch_voice_bundle = (asr, vad)
