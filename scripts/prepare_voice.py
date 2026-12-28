"""Prepare MiniSkydive's local CPU voice assets without changing global packages.

Run with D:/Python313/python.exe scripts/prepare_voice.py --verify.
Downloads are official model/package artifacts only; verification synthesizes
Chinese speech locally to WAV and never opens a microphone or uploads audio.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import urllib.request
import wave
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / ".work" / "voice-assets"
DEPS = ROOT / ".work" / "voice-deps"
SITE = DEPS / "site-packages"
UPSTREAM = ROOT / ".work" / "miniskydive-source-review" / "src"
MODEL = ASSETS / "sensevoice"
REVISION = "2365baeacb507f821a0c8120fcee3d484dba7a07"
HF = f"https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/{REVISION}"
SHERPA_VERSION = "2.0.4"
SILERO_VERSION = "6.3"
PHRASES = {
    "first-round": "请说第一轮完成。",
    "second-round": "请说第二轮完成。",
    "interrupt": "停止。",
}


def digest(path: Path, algorithm: str = "sha256") -> str:
    with path.open("rb") as source:
        if algorithm == "git-blob":
            value = hashlib.sha1(f"blob {path.stat().st_size}\0".encode())
        else:
            value = hashlib.new(algorithm)
        for block in iter(lambda: source.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def download(url: str, target: Path, expected: str, *, algorithm: str = "sha256") -> None:
    if target.exists():
        if digest(target, algorithm) != expected:
            raise RuntimeError(f"Existing file has a different checksum; kept untouched: {target}")
        print(f"Verified cached {target.name}", flush=True)
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "MiniSkydive-local-voice-preparation"})
    print(f"Downloading {target.name}", flush=True)
    total = 0
    reported = 0
    with urllib.request.urlopen(request, timeout=90) as response, partial.open("wb") as output:
        for block in iter(lambda: response.read(1024 * 1024), b""):
            output.write(block)
            total += len(block)
            if total - reported >= 16 * 1024 * 1024:
                print(f"  {target.name}: {total // (1024 * 1024)} MiB", flush=True)
                reported = total
    if digest(partial, algorithm) != expected:
        raise RuntimeError(f"Checksum mismatch; final file was not replaced: {partial}")
    partial.replace(target)


def wheel(package: str, version: str, filename: str) -> Path:
    directory = DEPS / "wheels"
    directory.mkdir(parents=True, exist_ok=True)
    metadata_path = directory / f"{package}-{version}.json"
    if metadata_path.exists():
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    else:
        with urllib.request.urlopen(f"https://pypi.org/pypi/{package}/{version}/json", timeout=30) as response:
            metadata = json.load(response)
        metadata_path.write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    entry = next(item for item in metadata["urls"] if item["filename"] == filename)
    target = directory / filename
    download(entry["url"], target, entry["digests"]["sha256"])
    return target


def prepare() -> dict:
    if sys.platform != "win32" or sys.version_info[:2] != (3, 13):
        raise RuntimeError("This local preparation is pinned to Windows x64 Python 3.13.")
    for path in (ASSETS, DEPS / "tmp", SITE):
        path.mkdir(parents=True, exist_ok=True)
    os.environ["TMP"] = os.environ["TEMP"] = str(DEPS / "tmp")
    sys.dont_write_bytecode = True
    download(f"{HF}/tokens.txt", MODEL / "tokens.txt", "2cfc92fc2ff26aaa690b7c01fd96b41109413881", algorithm="git-blob")
    download(f"{HF}/model.int8.onnx", MODEL / "model.int8.onnx",
             "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51")
    download(f"{HF}/LICENSE", MODEL / "LICENSE", "b5aafcccf5cfd5f7293c710bd6588dc6544eef2b", algorithm="git-blob")
    sherpa = wheel("sherpa-onnx", SHERPA_VERSION, f"sherpa_onnx-{SHERPA_VERSION}-cp313-cp313-win_amd64.whl")
    core = wheel("sherpa-onnx-core", SHERPA_VERSION, f"sherpa_onnx_core-{SHERPA_VERSION}-py3-none-win_amd64.whl")
    installed = {dist.metadata["Name"]: dist.version for dist in importlib.metadata.distributions(path=[str(SITE)])}
    required = {"sherpa-onnx": SHERPA_VERSION, "sherpa-onnx-core": SHERPA_VERSION}
    if not all(installed.get(name) == version for name, version in required.items()):
        if installed or any(SITE.iterdir()):
            raise RuntimeError(f"Dependency target is not empty; no existing packages were overwritten: {SITE}")
        subprocess.run([sys.executable, "-m", "pip", "install", "--no-index", "--no-deps", "--no-compile", "--no-cache-dir",
                        "--disable-pip-version-check", "--target", str(SITE), str(sherpa), str(core)], check=True)
    # Only extract the neural ONNX asset. Importing the Silero Python wrapper
    # would unnecessarily load PyTorch; upstream uses onnxruntime directly.
    silero = wheel("silero-vad", SILERO_VERSION, f"silero_vad-{SILERO_VERSION}-py3-none-any.whl")
    with zipfile.ZipFile(silero) as archive:
        member = next(name for name in archive.namelist() if name.endswith("/data/silero_vad.onnx"))
        payload = archive.read(member)
        destination = ASSETS / "silero_vad.onnx"
        if destination.exists() and destination.read_bytes() != payload:
            raise RuntimeError(f"Existing VAD model differs; kept untouched: {destination}")
        if not destination.exists():
            destination.write_bytes(payload)
        licenses = [name for name in archive.namelist() if name.endswith("/LICENSE") or name.endswith("/LICENSE.txt")]
        for name in licenses:
            (ASSETS / "silero-LICENSE.txt").write_bytes(archive.read(name))
    activate()
    import sherpa_onnx
    import onnxruntime
    import numpy
    import sounddevice
    if not Path(sherpa_onnx.__file__).resolve().is_relative_to(SITE.resolve()):
        raise RuntimeError("A different sherpa_onnx shadows the prepared local package; global dependencies were not changed.")

    report = {
        "upstream_commit": "3979e60fe35ad90b97a7f3c2ac1d9ec3cab85453",
        "sensevoice_revision": REVISION,
        "asr_model_dir": str(MODEL), "vad_model_path": str(ASSETS / "silero_vad.onnx"),
        "dependency_path": str(SITE), "upstream_path": str(UPSTREAM),
        "versions": {"sherpa-onnx": SHERPA_VERSION, "sherpa-onnx-core": SHERPA_VERSION,
                     "silero-model": SILERO_VERSION, "onnxruntime": onnxruntime.__version__,
                     "numpy": numpy.__version__, "sounddevice": sounddevice.__version__},
        "imports": {name: str(module.__file__) for name, module in
                    [("sherpa_onnx", sherpa_onnx), ("onnxruntime", onnxruntime), ("numpy", numpy), ("sounddevice", sounddevice)]},
        "model_sha256": {p.name: digest(p) for p in [MODEL / "model.int8.onnx", MODEL / "tokens.txt", ASSETS / "silero_vad.onnx"]},
    }
    (ASSETS / "manifest.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return report


def activate() -> None:
    """Append only the fixed local paths; never replace stdlib/global packages."""
    sys.dont_write_bytecode = True
    for path in (SITE, UPSTREAM):
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(ROOT):
            raise RuntimeError(f"Dependency path escaped the workspace: {resolved}")
        if str(resolved) not in sys.path:
            sys.path.append(str(resolved))


def synthesize() -> None:
    jobs = [(str(ASSETS / (name + ".wav")), phrase) for name, phrase in PHRASES.items()]
    literals = ",".join("@('" + path.replace("'", "''") + "','" + phrase + "')" for path, phrase in jobs)
    command = """
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$voice = New-Object -ComObject SAPI.SpVoice
$chinese = $voice.GetVoices('Language=804')
if ($chinese.Count -lt 1) { throw 'No local Simplified Chinese SAPI voice installed.' }
$voice.Voice = $chinese.Item(0)
$voice.Rate = 0
foreach ($job in @(__JOBS__)) {
  $stream = New-Object -ComObject SAPI.SpFileStream
  $stream.Format.Type = 18
  try {
    $stream.Open($job[0], 3, $false)
    $voice.AudioOutputStream = $stream
    [void]$voice.Speak($job[1], 0)
  } finally { $stream.Close() }
}
""".replace("__JOBS__", literals)
    encoded = base64.b64encode(command.encode("utf-16-le")).decode("ascii")
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], check=True)
    (ASSETS / "test-phrases.json").write_text(json.dumps(PHRASES, ensure_ascii=False, indent=2), encoding="utf-8")


async def verify() -> dict:
    activate()
    synthesize()
    # Model preparation is complete. Deny Python network connects for decoding.
    def offline(*args, **kwargs):
        raise RuntimeError("Network access is disabled during local voice verification")
    socket.socket.connect = offline
    from skydive_agent.config import ASRConfig, VADConfig
    from skydive_agent.audio import asr as native_asr
    from skydive_agent.audio.asr import LocalSenseVoiceASR
    from skydive_agent.audio.vad import SileroVAD
    if not Path(native_asr.__file__).resolve().is_relative_to(UPSTREAM.resolve()):
        raise RuntimeError("A different skydive_agent shadows the locked upstream source.")

    vad = SileroVAD(VADConfig(backend="silero", sample_rate=16000, silero_model_path=str(ASSETS / "silero_vad.onnx")))
    asr = LocalSenseVoiceASR(ASRConfig(mode="local", language="zh", local_model_dir=str(MODEL)), auto_download=False)
    started = time.perf_counter()
    await asr.prewarm()
    results = []
    for name, phrase in PHRASES.items():
        with wave.open(str(ASSETS / (name + ".wav")), "rb") as source:
            assert (source.getframerate(), source.getnchannels(), source.getsampwidth()) == (16000, 1, 2)
            pcm = source.readframes(source.getnframes())
        vad.reset()
        audio = b"\0" * 9600 + pcm + b"\0" * 32000
        events = []
        for offset in range(0, len(audio), 960):
            events.extend(vad.feed(audio[offset:offset + 960]))
        events.extend(vad.flush())
        utterances = [event for event in events if event.kind == "speech_end"]
        if not utterances:
            raise RuntimeError(f"Real Silero did not detect synthesized speech: {name}")
        transcripts = []
        for utterance in utterances:
            result = await asr.transcribe(utterance.pcm, 16000)
            transcripts.append({"text": result.text, "elapsed_ms": round(result.elapsed_ms, 2)})
        text = "".join(item["text"] for item in transcripts)
        expected = phrase.rstrip("。")
        if expected not in text.replace("，", "").replace("。", ""):
            raise RuntimeError(f"Unexpected recognition for {name}: {text!r}; expected {expected!r}")
        results.append({"name": name, "expected": phrase, "transcripts": transcripts,
                        "vad_events": sorted({event.kind for event in events}),
                        "max_speech_probability": max(event.speech_prob or 0 for event in events)})
        print(f"Offline neural VAD + ASR: {name} -> {text}", flush=True)
    report = {"offline": True, "microphone_opened": False, "synthesis": "Microsoft Huihui Desktop / SAPI file output",
              "vad_backend": vad.backend_name, "asr_backend": asr.name, "results": results,
              "total_seconds": round(time.perf_counter() - started, 2)}
    (ASSETS / "verification.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    await asr.aclose()
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="Synthesize local Chinese WAVs and decode using real neural VAD/ASR")
    parser.add_argument("--verify-only", action="store_true", help="Use prepared files; do not download or install")
    args = parser.parse_args()
    if not args.verify_only:
        report = prepare()
        print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if args.verify or args.verify_only:
        print(json.dumps(asyncio.run(verify()), ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
