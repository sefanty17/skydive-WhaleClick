"""Official MiniSkydive server, with an additional character-decorated app route."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import socket
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = ROOT / ".work" / "miniskydive-source-review"


def _prepare_imports():
    # Prepared once at deployment; importing does not install or download anything.
    for path in (UPSTREAM / "src", ROOT / ".work" / "voice-deps" / "site-packages"):
        if str(path) not in sys.path:
            sys.path.insert(0, str(path))


def _prepare_process_paths():
    """Redirect only this private process's writable OS paths to the project drive."""
    local = ROOT / "本地运行"
    temporary = ROOT / ".work" / "tmp"
    local.mkdir(parents=True, exist_ok=True)
    temporary.mkdir(parents=True, exist_ok=True)
    os.environ["LOCALAPPDATA"] = str(local)
    os.environ["TEMP"] = os.environ["TMP"] = str(temporary)
    tempfile.tempdir = str(temporary)


def load_desktop_config(*, runs_dir=None):
    """Load upstream TOML and apply only the project's deployment choices."""
    _prepare_process_paths()
    _prepare_imports()
    from skydive_agent.config import load_config
    try:
        from .project_key import _load_api_key
    except ImportError:
        from project_key import _load_api_key

    cfg = load_config(UPSTREAM / "config.toml")
    key = _load_api_key()
    if not key:
        raise RuntimeError("项目 DeepSeek 凭据不可用，请检查本机项目配置。")
    cfg.llm.base_url = "https://api.deepseek.com"
    cfg.llm.model = "deepseek-flash"
    cfg.llm.dialect = "deepseek"
    cfg.llm.api_key_value = key
    cfg.llm.api_key_cleared = False
    # A provider fallback from an unrelated shell must not bill another account.
    cfg.llm.fallback_base_url = ""
    cfg.llm.fallback_model = ""
    cfg.llm.fallback_api_key_value = ""
    cfg.agent.device_target = "windows"
    cfg.agent.dry_run = False  # Official CLI --target windows --live.
    history = Path(runs_dir) if runs_dir is not None else ROOT / "本地运行" / "MiniSkydive历史"
    history = history.resolve()
    if history.drive.lower() != "d:":
        raise ValueError("MiniSkydive 历史目录必须位于 D 盘。")
    cfg.context.runs_dir = str(history)
    cfg.asr.mode = "local"
    cfg.asr.local_model_dir = str(ROOT / ".work" / "voice-assets" / "sensevoice")
    cfg.vad.backend = "silero"
    cfg.vad.silero_model_path = str(ROOT / ".work" / "voice-assets" / "silero_vad.onnx")
    return cfg


@asynccontextmanager
async def serve_desktop(cfg, on_session):
    """Run the unchanged native API on loopback; decorate only our app sessions.

    ``on_session`` is synchronous and is called once before ``session.run``.
    It can attach animation and event observers, without replacing history or
    changing native task, capture, voice, or execution policy.
    """
    _prepare_process_paths()
    _prepare_imports()
    import uvicorn
    from starlette.routing import WebSocketRoute
    from skydive_agent.api.server import create_app
    from skydive_agent.api.skydive_session import SkydiveAppSession

    # Fail on an unavailable project drive before HistoryStore's platform fallback.
    history = Path(cfg.context.runs_dir).resolve()
    if history.drive.lower() != "d:":
        raise ValueError("MiniSkydive 历史目录必须位于 D 盘。")
    (history / cfg.context.desktop_memory_id / "frames").mkdir(parents=True, exist_ok=True)
    app = create_app(cfg)

    async def perch_session(ws):
        session = SkydiveAppSession(ws, app.state.runtime)
        sessions = app.state.sessions
        sessions.register_app_session(session)
        try:
            try:
                on_session(session)
            except BaseException:
                # run() owns native cleanup once entered; a failed decorator
                # must also release the newly allocated session runtime.
                await session.runtime.aclose()
                raise
            await session.run()
        finally:
            sessions.unregister_app_session(session.session_id)

    app.router.routes.append(WebSocketRoute("/v1/perch/session", perch_session))
    # Pre-bind once; avoid the reserve-port / close / rebind race.
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    task = None
    try:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(
            app, host="127.0.0.1", port=port, access_log=False, log_config=None,
        ))
        app.state.shutdown_hook = lambda: setattr(server, "should_exit", True)
        task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            if task.done():
                await task
                raise RuntimeError("MiniSkydive 本地服务未能启动。")
            await asyncio.sleep(0.01)
        yield f"ws://127.0.0.1:{port}/v1/perch/session"
    finally:
        if task is not None:
            server.should_exit = True
            await task
        sock.close()
