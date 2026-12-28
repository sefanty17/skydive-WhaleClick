"""Offline model fixture for the smoke-test's real private session transport.

The runtime, native session, decorator and native wire executor remain production
implementations. Observers record values unchanged; safety guards reject desktop
capture, external network and a real Windows executor.
"""
import asyncio
from contextlib import ExitStack
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
AIR_CHAIN = os.environ.get("PERCH_AIR_CHAIN") == "1"
AIR_TARGETS = ((200, 300), (615, 335), (320, 285))
for directory in (ROOT / "scripts", ROOT / ".work/miniskydive-source-review/src"):
    sys.path.insert(0, str(directory))


class FakeLLM:
    last_usage = {}
    last_ttft_ms = 1

    def __init__(self):
        self.dispatched = asyncio.Queue()
        self.stream_calls = 0

    async def stream_fast_action(self, messages):
        if AIR_CHAIN:
            self.stream_calls += 1
            assert self.stream_calls <= 2, "unexpected extra model round"
            if self.stream_calls == 2:
                # Native Runtime observes the result of the GUI burst before
                # asking the fast model to finish. `done` requires text in the
                # upstream parser, so a bare done line is silently ignored.
                command = 'done "Offline simulated chain complete"'
                record("model", command=command, index=4, round=2)
                yield command + "\n"
                return
            for index, (x, y) in enumerate(AIR_TARGETS):
                if index:
                    previous, dispatched_at = await asyncio.wait_for(
                        self.dispatched.get(), timeout=30.0)
                    assert previous == index, "unexpected native dispatch order"
                    delay = 1.45 if index == 1 else 0.12
                    await asyncio.sleep(max(0.0, dispatched_at + delay - time.perf_counter()))
                command = f"click {x} {y}"
                record("model", command=command, index=index + 1)
                yield command + "\n"
            return
        record("model", command="click 256 314")
        yield "click 256 314\n"

    async def reflect_low_thinking(self, messages):
        from skydive_agent.llm.client import LLMCallResult
        if AIR_CHAIN:
            record("model_reflection", task_completed=True, should_continue=False)
        return LLMCallResult(content=json.dumps({
            "task_completed": True, "should_continue": False,
            "next_action_plan": "",
        }))

    async def aclose(self):
        pass


def record(kind, **data):
    with evidence.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"time": time.perf_counter(), "kind": kind, **data},
                                ensure_ascii=False, default=str) + "\n")


def deny(*args, **kwargs):
    record("forbidden", operation="desktop capture or native input")
    raise AssertionError("desktop capture and real input forbidden")


async def main():
    import perch_session
    import skydive_agent.agent.runtime as runtime
    import skydive_agent.api.skydive_session as native
    import skydive_agent.actions.windows_executor as windows

    def audit(event, args):
        if event in ("socket.connect", "socket.sendto", "socket.getaddrinfo"):
            address = args[0] if event == "socket.getaddrinfo" else args[1]
            host = address[0] if isinstance(address, tuple) else address
            if host not in ("127.0.0.1", "localhost", "::1"):
                record("forbidden", operation="external network")
                raise AssertionError("external network forbidden")

    sys.addaudithook(audit)
    original_emit = perch_session.Pipe._emit
    original_result = perch_session.Pipe.observe_result
    original_execute = native._SkydiveWireExecutor.execute
    original_send = perch_session.Pipe.send_text
    llm = FakeLLM()
    wire_clicks = []
    returned_clicks = []
    command_clicks = []
    terminal_events = []

    def emit(self, uid, kind, text="", **data):
        if AIR_CHAIN and kind in ("done", "error", "stopped"):
            terminal_events.append(kind)
        record("pipe_output", id=uid, event=kind, text=text, **data)
        return original_emit(self, uid, kind, text, **data)

    async def result(self, event):
        if event.type == "action.result":
            record("native_result_event", data=event.data)
            # This fixture acknowledges simulated commands only. The product's
            # dry-run termination remains unchanged outside this opt-in test.
            if AIR_CHAIN and event.data.get("simulated") is True:
                return
        return await original_result(self, event)

    async def execute(self, cmd, frame):
        assert self._session.mode == "dry-run"
        if AIR_CHAIN:
            assert frame is not None and (frame.width, frame.height) == (896, 560)
            assert self._session.runtime.cfg.agent.coord_space == "pixel"
            if cmd.verb == "click":
                target = (cmd.args["x"], cmd.args["y"])
                assert len(wire_clicks) < 3 and target == AIR_TARGETS[len(wire_clicks)]
                assert 0 <= target[0] < frame.width and 0 <= target[1] < frame.height
                wire_clicks.append(target)
            else:
                assert cmd.verb == "done" and len(returned_clicks) == 3
            # Reuse the upstream synthetic empty frame, never capture a screen.
            # With a client frame even `done` uses native wire dispatch rather
            # than selecting the local Windows executor in this dry-run test.
            self._session.latest_app_frame = frame
            self._session.latest_app_seq = frame.seq
        record("native_wire_call", verb=cmd.verb, args=cmd.args, mode=self._session.mode,
               frame={"width": frame.width, "height": frame.height, "seq": frame.seq}
               if frame is not None else None)
        value = await original_execute(self, cmd, frame)
        if AIR_CHAIN:
            assert value.ok and value.simulated
            if cmd.verb == "click":
                returned_clicks.append((cmd.args["x"], cmd.args["y"]))
        record("native_wire_result", verb=cmd.verb, ok=value.ok,
               simulated=value.simulated)
        return value

    async def send(self, payload):
        msg = json.loads(payload)
        if msg.get("type") == "computer.commands":
            record("computer_commands", data=msg["data"])
            if AIR_CHAIN:
                commands = msg["data"]["cmds"]
                assert len(commands) == 1
                command = commands[0]
                assert command["mode"] == "dry-run"
                if command["line"].startswith("click "):
                    index = len(command_clicks)
                    assert index < 3
                    x, y = AIR_TARGETS[index]
                    assert command["line"] == f"click {x} {y}"
                    assert command["target"]["x"] == x and command["target"]["y"] == y
                    command_clicks.append((x, y))
                    llm.dispatched.put_nowait((index + 1, time.perf_counter()))
                else:
                    assert command["line"].startswith("done ") and len(returned_clicks) == 3
                ack = {"type": "computer.command.results", "data": {"results": [
                    {"cmd_id": command["cmd_id"], "ok": True, "exec_ms": 0.0},
                ]}}
                record("client_ack", data=ack)
                await self.session.handle_json(json.dumps(ack))
                record("client_ack_returned", cmd_id=command["cmd_id"])
                return
        return await original_send(self, payload)

    class Reader:
        def readline(self):
            line = original_stdin.readline()
            if line:
                record("pipe_input", data=json.loads(line))
            return line

    original_stdin = sys.stdin
    with ExitStack() as stack:
        for obj, name, replacement in (
            (native.SkydiveAppSession, "_capture_local_target", deny),
            (runtime, "capture_platform_screen", deny),
            (runtime, "capture_macos_screen", deny),
            (windows, "capture_windows_screen", deny),
            (windows.WindowsExecutor, "execute", deny),
            (perch_session.Pipe, "_emit", emit),
            (perch_session.Pipe, "observe_result", result),
            (native._SkydiveWireExecutor, "execute", execute),
            (perch_session.Pipe, "send_text", send),
            (sys, "stdin", Reader()),
        ):
            stack.enter_context(patch.object(obj, name, replacement))
        record("fixture_started", model="FakeLLM", desktop_capture=False,
               real_input=False, external_network=False, air_chain=AIR_CHAIN)
        await perch_session.run(llm=llm)
        if AIR_CHAIN:
            record("air_chain_summary", model_streams=llm.stream_calls,
                   wire_clicks=wire_clicks, commands=command_clicks, returned=returned_clicks,
                   terminal_events=terminal_events,
                   complete=(wire_clicks == command_clicks == returned_clicks == list(AIR_TARGETS)
                             and llm.stream_calls == 2 and terminal_events == ["done"]))


if __name__ == "__main__":
    if os.environ.get("PERCH_TEST_ANIMATION") != "1":
        raise SystemExit("This fixture requires the explicit offline smoke-test flag")
    if os.environ.get("PERCH_TEST_STAY") == "1":
        run = os.environ["PERCH_STAY_RUN"]
        assert run and all(c in "0123456789-" for c in run), "invalid stay evidence run"
        evidence = ROOT / ".work/stay-regression" / run / "session.jsonl"
    else:
        evidence = (ROOT / (".work/air-e2e/session.jsonl" if AIR_CHAIN
                            else ".work/clip-e2e/session.jsonl")).resolve()
    evidence.parent.mkdir(parents=True, exist_ok=True)
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    asyncio.run(main())
