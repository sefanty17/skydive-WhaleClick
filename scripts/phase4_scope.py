"""Opt-in phase-4 fixture and desktop verification boundaries; no input code.

The harness creates a fresh output directory and writes its spawned page PID to
harness.json. PageScope only reads the page's WM_APP+1 PrintWindow export;
DesktopCheck verifies an upstream native desktop frame before authorizing use.
This boundary belongs to the isolated acceptance test, not the product executor.
"""
from __future__ import annotations

from io import BytesIO
from dataclasses import replace
import ctypes
from ctypes import wintypes
import hashlib
import json
import math
from pathlib import Path
import re
import threading
import time

import win32api
import win32con
import win32gui
import win32process
from PIL import Image, ImageChops
from skydive_agent.actions.windows_executor import enable_windows_dpi_awareness, map_windows_coords
from skydive_agent.types import ScreenFrame


class ScopeError(RuntimeError):
    pass


MOUSE_STEPS = {
    "mousing": (("move", "star", None), ("double_click", "moon", None), ("right_click", "circle", None)),
    "buttons": (("click", "star", "middle"), ("scroll", "moon", None), ("click", "circle", "left")),
    "hold": (("mouse_down", "star", None), ("move", "moon", None), ("mouse_up", "moon", None)),
}

# The keyboard fixture accepts one native command per page state. The click
# point comes from the model and is checked against the live text field.
KEYBOARD_STEPS = (
    ("click", None, "", 0),
    ("type", {"text": "PERCH42"}, "", 0),
    ("press", {"keys": ["left"]}, "PERCH42", 7),
    ("hotkey", {"keys": ["ctrl", "a"]}, "PERCH42", 6),
)


def _foreground_info():
    # GetCapture/GetFocus only see the caller's thread. The page is a separate process.
    class GUIThreadInfo(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("flags", wintypes.DWORD),
                    ("hwndActive", wintypes.HWND), ("hwndFocus", wintypes.HWND),
                    ("hwndCapture", wintypes.HWND), ("hwndMenuOwner", wintypes.HWND),
                    ("hwndMoveSize", wintypes.HWND), ("hwndCaret", wintypes.HWND),
                    ("rcCaret", wintypes.RECT)]

    info = GUIThreadInfo(cbSize=ctypes.sizeof(GUIThreadInfo))
    if not ctypes.windll.user32.GetGUIThreadInfo(0, ctypes.byref(info)):
        raise ScopeError("cannot check foreground GUI thread")
    return info


def _foreground_capture():
    return _foreground_info().hwndCapture


def _scrub(value):
    if isinstance(value, dict):
        return {str(k): _scrub(v) for k, v in value.items()
                if not re.search(r"api.?key|api.?token|access.?token|authorization|secret|credential|header|reasoning|thinking|body|messages|^request$|error", str(k), re.I)}
    if isinstance(value, (tuple, list)):
        return [_scrub(v) for v in value]
    if isinstance(value, str):
        return re.sub(r"(?i)(?:sk-[a-z0-9_-]+|bearer\s+\S+)", "[redacted]", value)[:2048]
    if value is None or type(value) in (bool, int, float):
        return value
    return type(value).__name__


class PageScope:
    max_requests = 12
    max_output_tokens = 1024
    max_steps = 8
    request_timeout = 30

    def __init__(self, out: Path):
        self.out = Path(out).resolve()
        if self.out.drive.upper() != "D:" or not self.out.is_dir():
            raise ScopeError("fresh harness output on D: required")
        enable_windows_dpi_awareness()
        self._lock = threading.RLock()
        self._identity = None
        self._pid = None
        self._capture_number = 0
        self._frames = set()
        self._issued = {"single": [], "cancel": [], "chain": [], "drag": []}
        self._pinned_case = None

    def record(self, kind, **data):
        with self._lock:
            row = _scrub(data)
            row.update(time=time.time(), kind=_scrub(str(kind)))
            with (self.out / "session.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n")

    def _json(self, name):
        try:
            value = json.loads((self.out / name).read_text(encoding="utf-8"))
            if not isinstance(value, dict):
                raise ValueError()
            return value
        except (OSError, ValueError):
            raise ScopeError("missing or invalid fixture metadata") from None

    def _case(self):
        try:
            case = (self.out / "case.txt").read_text(encoding="utf-8").strip()
        except OSError:
            raise ScopeError("missing test case") from None
        if case not in self._issued:
            raise ScopeError("invalid test case")
        if self._pinned_case is not None and self._pinned_case != case:
            raise ScopeError("test case identity changed")
        self._pinned_case = case
        return case

    def _check(self):
        page = self._json("page.json")
        harness = self._json("harness.json")
        pid = harness.get("page_pid")
        if type(pid) is not int or pid <= 0 or (self._pid is not None and pid != self._pid):
            raise ScopeError("harness process identity")
        hwnd, bounds, buttons = page.get("hwnd"), page.get("bounds"), page.get("buttons")
        if (page.get("pid") != pid or type(hwnd) is not int or hwnd <= 0
                or not isinstance(bounds, list) or len(bounds) != 4
                or any(type(x) is not int for x in bounds)
                or not isinstance(buttons, dict) or set(buttons) != {"star", "moon", "circle"}
                or any(type(x) is not int or x <= 0 for x in buttons.values())
                or len(set(buttons.values())) != 3):
            raise ScopeError("fixture identity")
        identity = (hwnd, tuple(bounds), tuple(sorted(buttons.items())))
        if self._identity is not None and identity != self._identity:
            raise ScopeError("fixture identity changed")
        monitors = win32api.EnumDisplayMonitors()
        l, t, w, h = bounds
        if (len(monitors) != 1 or bounds[:2] != [0, 0] or w <= 0 or h <= 0
                or tuple(monitors[0][2]) != (l, t, l + w, t + h)):
            raise ScopeError("single primary monitor required")
        if (not win32gui.IsWindow(hwnd)
                or win32process.GetWindowThreadProcessId(hwnd)[1] != pid
                or not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd)
                or win32gui.GetForegroundWindow() != hwnd
                or win32gui.GetClassName(hwnd) != f"PerchPhase4Page_{pid}"
                or win32gui.GetWindowText(hwnd) != "小栖 · 隔离点击测试页"
                or tuple(win32gui.GetWindowRect(hwnd)) != (l, t, l + w, t + h)):
            raise ScopeError("fixture must be foreground fullscreen")
        self._pid, self._identity = pid, identity
        return page

    @staticmethod
    def _frame_key(frame):
        return (frame.seq, frame.width, frame.height,
                hashlib.sha256(frame.jpeg_bytes).hexdigest())

    def capture(self, *, seq, max_edge=1280, jpeg_quality=90):
        with self._lock:
            if (type(seq) is not int or type(max_edge) is not int or not 1 <= max_edge <= 1280
                    or type(jpeg_quality) is not int or not 1 <= jpeg_quality <= 95):
                raise ScopeError("invalid capture options")
            page, case, number, raw, image = self._reference()
            image.thumbnail((max_edge, max_edge))
            output = BytesIO()
            image.save(output, "JPEG", quality=jpeg_quality)
            frame = ScreenFrame(jpeg_bytes=output.getvalue(), width=image.width,
                                height=image.height, seq=seq)
            stem = f"frame-{number:04d}-seq-{seq}"
            (self.out / (stem + ".png")).write_bytes(raw)
            (self.out / (stem + ".jpg")).write_bytes(frame.jpeg_bytes)
            self._frames.add((case, self._frame_key(frame)))
            self.record("scope.frame", case=case, seq=seq, capture=number,
                        source="fixture.PrintWindow", png=stem + ".png", jpeg=stem + ".jpg",
                        width=frame.width, height=frame.height,
                        sha256=hashlib.sha256(frame.jpeg_bytes).hexdigest())
            return frame

    def _reference(self):
        """Read the page's own export; caller holds _lock. Never reads desktop."""
        page = self._check()
        case = self._case()
        current = self.out / "page-current.png"
        # Remove stale exports: successful SendMessage alone cannot authorize an old frame.
        current.unlink(missing_ok=True)
        self._capture_number += 1
        number = self._capture_number
        try:
            result = win32gui.SendMessageTimeout(page["hwnd"], 0x8001, number, 0,
                                                 win32con.SMTO_ABORTIFHUNG, 3000)
        except Exception:
            raise ScopeError("fixture PrintWindow request failed") from None
        if isinstance(result, tuple):
            result = result[0] if result else 0
        if not result:
            raise ScopeError("fixture PrintWindow request failed")
        refreshed = self._check()
        if refreshed.get("capture_seq") != number:
            raise ScopeError("stale fixture PrintWindow export")
        if self._case() != case:
            raise ScopeError("case changed during capture")
        try:
            raw = current.read_bytes()
            with Image.open(BytesIO(raw)) as source:
                source.load()
                if source.format != "PNG" or source.size != tuple(page["bounds"][2:]):
                    raise ScopeError("invalid PrintWindow dimensions")
                image = source.convert("RGB")
        except (OSError, ValueError):
            raise ScopeError("invalid fixture PrintWindow export") from None
        return page, case, number, raw, image

    def guard(self, cmd, frame):
        """Call synchronously after contact, immediately before native dispatch.

        A permitted operation consumes its allowance before dispatch, even if input
        later fails; uncertain operations must never be retried by this test.
        """
        with self._lock:
            try:
                return self._guard(cmd, frame)
            except Exception as exc:
                self.record("scope.denied", exception_type=type(exc).__name__)
                raise

    def _guard(self, cmd, frame):
        page = self._check()
        case = self._case()
        verb = getattr(cmd, "verb", None)
        if verb in ("done", "say", "wait"):
            return
        if isinstance(self, DesktopCheck) and case == "keyboard":
            return self._guard_keyboard(cmd, frame, page, case)
        if isinstance(self, DesktopCheck) and case in MOUSE_STEPS:
            return self._guard_mouse(cmd, frame, page, case)
        if case == "drag":
            return self._guard_drag(cmd, frame, page, case)
        if verb != "click" or case == "cancel":
            raise ScopeError("operation outside test authorization")
        order = ["star"] if case == "single" else ["star", "moon", "circle"]
        issued = self._issued[case]
        if len(issued) >= len(order):
            raise ScopeError("click allowance exhausted")
        args = getattr(cmd, "args", {})
        if (not isinstance(args, dict) or set(args) - {"x", "y", "button"}
                or args.get("button", "left") != "left"):
            raise ScopeError("only unmodified left single click allowed")
        if frame is None or (case, self._frame_key(frame)) not in self._frames:
            raise ScopeError("frame not captured from fixture")
        for axis, extent in (("x", frame.width), ("y", frame.height)):
            value = args.get(axis)
            if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value < extent:
                raise ScopeError("coordinates outside frame")
        x, y = map_windows_coords(args["x"], args["y"], frame=frame,
                                  primary_bounds=tuple(page["bounds"]), coord_space="pixel")
        name = order[len(issued)]
        target = page["buttons"][name]
        clicked = page.get("clicked")
        if clicked != issued:
            raise ScopeError("page click receipt mismatch")
        if (win32gui.WindowFromPoint((x, y)) != target
                or not win32gui.IsWindow(target) or win32gui.GetParent(target) != page["hwnd"]
                or win32process.GetWindowThreadProcessId(target)[1] != self._pid
                or not win32gui.IsWindowVisible(target) or not win32gui.IsWindowEnabled(target)
                or win32gui.GetClassName(target) != "Button"):
            raise ScopeError("target is not expected live fixture button")
        l, t, r, b = win32gui.GetWindowRect(target)
        if not (l <= x < r and t <= y < b):
            raise ScopeError("target coordinate mismatch")
        self._check()
        if self._case() != case:
            raise ScopeError("case changed before dispatch")
        issued.append(name)
        self.record("scope.permit", case=case, name=name, hwnd=target,
                    x=x, y=y, frame_seq=frame.seq, dispatch_number=len(issued))

    def _live_button(self, page, name):
        target = page["buttons"][name]
        if (not win32gui.IsWindow(target) or win32gui.GetParent(target) != page["hwnd"]
                or win32process.GetWindowThreadProcessId(target)[1] != self._pid
                or not win32gui.IsWindowVisible(target) or not win32gui.IsWindowEnabled(target)
                or win32gui.GetClassName(target) != "Button"):
            raise ScopeError("target is not expected live fixture button")
        return target

    def _inner_button(self, page, name, x, y):
        target = self._live_button(page, name)
        if win32gui.WindowFromPoint((x, y)) != target:
            raise ScopeError("target is not expected live fixture button")
        l, t, r, b = win32gui.GetWindowRect(target)
        pl, pt, width, height = page["bounds"]
        if not (pl <= l < r <= pl + width and pt <= t < b <= pt + height
                and l < x < r - 1 and t < y < b - 1):
            raise ScopeError("target must be inside fixture button")
        return target

    def _guard_drag(self, cmd, frame, page, case):
        """Authorize one original native drag; never repair model coordinates."""
        if getattr(cmd, "verb", None) != "drag":
            raise ScopeError("operation outside test authorization")
        issued = self._issued[case]
        if issued:
            raise ScopeError("drag allowance exhausted")
        if page.get("clicked") != [] or page.get("drag_success") is not False:
            raise ScopeError("page drag receipt mismatch")
        args = getattr(cmd, "args", None)
        if not isinstance(args, dict) or set(args) != {"x1", "y1", "x2", "y2"}:
            raise ScopeError("only unmodified native drag allowed")
        if frame is None or (case, self._frame_key(frame)) not in self._frames:
            raise ScopeError("frame not captured from fixture")
        points = []
        for index, name in ((1, "star"), (2, "circle")):
            for axis, extent in (("x", frame.width), ("y", frame.height)):
                value = args[axis + str(index)]
                if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value < extent:
                    raise ScopeError("coordinates outside frame")
            x, y = map_windows_coords(args["x" + str(index)], args["y" + str(index)],
                                      frame=frame, primary_bounds=tuple(page["bounds"]),
                                      coord_space="pixel")
            self._inner_button(page, name, x, y)
            points.append((x, y))
        # Both live endpoints are within the convex fullscreen page, so every
        # native straight-line movement sample stays inside its bounds. The page
        # captures the pointer at press; the trusted pet can move along the path.
        (x1, y1), (x2, y2) = points
        latest = self._check()
        if self._case() != case or latest.get("clicked") != [] or latest.get("drag_success") is not False:
            raise ScopeError("fixture changed before drag dispatch")
        if isinstance(self, DesktopCheck):
            self._unobstructed(latest)
        issued.append("star-to-circle")
        self.record("scope.permit", case=case, name="star-to-circle",
                    source_hwnd=page["buttons"]["star"], target_hwnd=page["buttons"]["circle"],
                    x1=x1, y1=y1, x2=x2, y2=y2, frame_seq=frame.seq, dispatch_number=1)


class DesktopCheck(PageScope):
    """Acceptance-only privacy gate around an upstream primary-screen capture.

    Call before_capture, upstream capture, then verify_frame on one worker.
    Until verification succeeds no desktop bytes may be saved, logged or sent.
    Exact JPEG equality wins. Only the authorized 1280x800 case may redact a
    32px border after exact decoded interior equality; reference pixels are
    never copied into the returned native frame.
    """

    def __init__(self, out: Path):
        super().__init__(out)
        self._issued.update({case: [] for case in MOUSE_STEPS})
        self._issued["keyboard"] = []
        self._pending = None
        self._app_pid = None

    @staticmethod
    def _desktop_point(args, frame, page):
        for axis, extent in (("x", frame.width), ("y", frame.height)):
            value = args[axis]
            if type(value) not in (int, float) or not 0 <= value < extent:
                raise ScopeError("coordinates outside frame")
        return map_windows_coords(args["x"], args["y"], frame=frame,
                                  primary_bounds=tuple(page["bounds"]), coord_space="pixel")

    def _guard_keyboard(self, cmd, frame, page, case):
        verb = getattr(cmd, "verb", None)
        if verb == "noop":
            return
        issued = self._issued[case]
        step = len(issued)
        if step >= len(KEYBOARD_STEPS):
            raise ScopeError("keyboard allowance exhausted")
        expected, expected_args, text, caret = KEYBOARD_STEPS[step]
        if verb != expected:
            raise ScopeError("unexpected keyboard operation")
        if frame is None or (case, self._frame_key(frame)) not in self._frames:
            raise ScopeError("frame not verified on desktop")
        args = getattr(cmd, "args", None)
        point = {}
        if verb == "click":
            if (not isinstance(args, dict) or set(args) not in ({"x", "y"}, {"x", "y", "button"})
                    or args.get("button", "left") != "left"):
                raise ScopeError("only one left click in text field allowed")
            x, y = self._desktop_point(args, frame, page)
            point = dict(x=x, y=y)
        elif args != expected_args:
            raise ScopeError("unexpected keyboard arguments")

        # SendInput may return while the fixture is still processing the prior
        # key-up. Wait for that receipt only, never retry or synthesize input.
        deadline = time.monotonic() + 0.15
        while (step and page.get("case") == case and not page.get("error") and not page.get("rejected")
               and (page.get("step") == step - 1 or page.get("keys_down"))
               and time.monotonic() < deadline):
            time.sleep(0.005)
            page = self._check()
        if (page.get("case") != case or page.get("error") or page.get("rejected") is not False
                or page.get("keyboard_success") is not False or page.get("ctrl") is not False
                or type(page.get("step")) is not int or page["step"] != step or page.get("clicked") != issued
                or page.get("focused") is not bool(step) or page.get("keys_down") != []
                or page.get("text") != text or type(page.get("caret")) is not int
                or page.get("caret") != caret or page.get("selection") != [caret, caret]):
            raise ScopeError("page keyboard receipt mismatch")
        self._unobstructed(page)
        target = self._inner_button(page, "star", **point) if point else self._live_button(page, "star")
        if self._case() != case or self._check() != page:
            raise ScopeError("fixture changed before keyboard dispatch")
        if any(win32api.GetAsyncKeyState(vk) & 0x8000 for vk in range(1, 255)):
            raise ScopeError("input still held")
        info = _foreground_info()
        allowed_focus = (target,) if step else (None, page["hwnd"])
        if (info.hwndActive != page["hwnd"] or info.hwndCapture or info.hwndMenuOwner or info.hwndMoveSize
                or info.hwndFocus not in allowed_focus):
            raise ScopeError("unexpected keyboard focus or capture")
        issued.append("star")
        self.record("scope.permit", case=case, name="star", verb=verb, hwnd=target,
                    frame_seq=frame.seq, dispatch_number=len(issued), **point)

    def _guard_mouse(self, cmd, frame, page, case):
        verb = getattr(cmd, "verb", None)
        if verb == "noop":
            return
        issued = self._issued[case]
        steps = MOUSE_STEPS[case]
        if len(issued) >= len(steps):
            raise ScopeError("mouse allowance exhausted")
        expected, name, button = steps[len(issued)]
        if expected == "right_click" and verb == "click":
            expected, button = "click", "right"
        if verb != expected:
            raise ScopeError("unexpected mouse operation")
        args = getattr(cmd, "args", None)
        if not isinstance(args, dict):
            raise ScopeError("invalid mouse arguments")
        keys = {"x", "y"}
        if verb == "click":
            if "button" in args:
                keys.add("button")
            if args.get("button", "left") != button:
                raise ScopeError("unexpected mouse button")
        elif verb == "scroll":
            keys.update(("dx", "dy"))
            if (type(args.get("dx")) is not int or args["dx"] != 0
                    or type(args.get("dy")) is not int or not 1 <= args["dy"] <= 800):
                raise ScopeError("only bounded downward scroll allowed")
        if set(args) != keys:
            raise ScopeError("only unmodified native mouse command allowed")
        if frame is None or (case, self._frame_key(frame)) not in self._frames:
            raise ScopeError("frame not verified on desktop")
        x, y = self._desktop_point(args, frame, page)

        # SendInput returns before the page necessarily receives the message.
        # Only wait for the preceding receipt, never repeat a native command.
        deadline = time.monotonic() + 0.15
        while (issued and page.get("case") == case and page.get("clicked") == issued[:-1]
               and page.get("step") == len(issued) - 1 and time.monotonic() < deadline):
            time.sleep(0.005)
            page = self._check()
        held = case == "hold" and bool(issued)
        if (page.get("error") or page.get("case") != case or page.get("clicked") != issued
                or type(page.get("step")) is not int or page["step"] != len(issued)
                or page.get("left_held") is not held or page.get("mouse_success") is not False):
            raise ScopeError("page mouse receipt mismatch")
        self._unobstructed(page)
        target = self._inner_button(page, name, x, y)
        if _foreground_capture() != (page["hwnd"] if held else None):
            raise ScopeError("unexpected mouse capture owner")
        latest = self._check()
        if self._case() != case or latest != page:
            raise ScopeError("fixture changed before mouse dispatch")
        issued.append(name)
        self.record("scope.permit", case=case, name=name, verb=verb, hwnd=target,
                    x=x, y=y, frame_seq=frame.seq, dispatch_number=len(issued))

    def capture(self, **kwargs):
        raise ScopeError("desktop check requires upstream native capture")

    @staticmethod
    def _window_state(hwnd):
        """Only visibility/capture flags; never window text or process names.

        GetWindowDisplayAffinity can fail on non-layered DWM windows, including
        the transparent Tauri main window. Failure is unknown, not exclusion.
        """
        state = dict(cloaked=None, layered=None, empty_region=None,
                     zero_alpha=False, affinity_read=False, affinity=None)
        user32 = ctypes.windll.user32
        try:
            value = wintypes.DWORD()
            fn = ctypes.windll.dwmapi.DwmGetWindowAttribute
            fn.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
            fn.restype = ctypes.c_long
            if fn(hwnd, 14, ctypes.byref(value), ctypes.sizeof(value)) >= 0:
                state["cloaked"] = bool(value.value)
        except (AttributeError, OSError):
            pass
        try:
            state["layered"] = bool(win32gui.GetWindowLong(hwnd, -20) & 0x80000)
            if state["layered"]:
                color, alpha, flags = win32gui.GetLayeredWindowAttributes(hwnd)
                state["zero_alpha"] = bool(flags & 2) and alpha == 0
        except Exception:
            pass
        try:
            # NULLREGION=1 proves an empty shape; ERROR=0 is unknown/default.
            fn = user32.GetWindowRgnBox
            fn.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            fn.restype = ctypes.c_int
            rect = wintypes.RECT()
            result = fn(hwnd, ctypes.byref(rect))
            state["empty_region"] = True if result == 1 else (False if result in (2, 3) else None)
        except (AttributeError, OSError):
            pass
        affinity = wintypes.DWORD()
        try:
            fn = user32.GetWindowDisplayAffinity
            fn.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
            fn.restype = wintypes.BOOL
            state["affinity_read"] = bool(fn(hwnd, ctypes.byref(affinity)))
            if state["affinity_read"]:
                state["affinity"] = affinity.value
        except (AttributeError, OSError):
            pass
        return state

    def _unobstructed(self, page):
        """Reject windows above the page except the capture-excluded trusted pet."""
        app_pid = self._json("harness.json").get("app_pid")
        if type(app_pid) is not int or app_pid <= 0:
            raise ScopeError("trusted application PID required")
        if self._app_pid is not None and self._app_pid != app_pid:
            raise ScopeError("trusted application identity changed")
        self._app_pid = app_pid
        windows = []
        win32gui.EnumWindows(lambda hwnd, _: windows.append(hwnd) or True, None)
        if page["hwnd"] not in windows:
            raise ScopeError("fixture absent from desktop window order")
        l, t, w, h = page["bounds"]
        for hwnd in windows[:windows.index(page["hwnd"])]:
            if not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
                continue
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            if left >= right or top >= bottom or right <= l or bottom <= t or left >= l + w or top >= t + h:
                continue
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            state = self._window_state(hwnd)
            classification = "perch" if pid == app_pid else (
                "taskbar" if win32gui.GetClassName(hwnd) in ("Shell_TrayWnd", "Shell_SecondaryTrayWnd") else "unknown")
            invisible = (state["cloaked"] is True or state["empty_region"] is True or state["zero_alpha"])
            excluded = pid == app_pid and state["affinity_read"] and state["affinity"] == 0x11
            reason = ("dwm_cloaked" if state["cloaked"] is True else
                      "empty_region" if state["empty_region"] is True else
                      "zero_alpha" if state["zero_alpha"] else
                      "trusted_capture_excluded" if excluded else "possibly_visible_overlap")
            self.record("desktop.window", classification=classification, **state,
                        decision="skip" if invisible or excluded else "block", reason=reason)
            if invisible or excluded:
                continue
            # Diagnostic only. Neither a tooltip nor a WebView child gets an
            # exemption. Keep all class names and process identities private.
            tooltip = descendant = None
            try:
                tooltip = win32gui.GetClassName(hwnd).casefold() == "tooltips_class32"
            except Exception:
                pass
            if pid in (app_pid, self._pid):
                descendant = False
            else:
                try:
                    import psutil
                    descendant = any(parent.pid == app_pid for parent in psutil.Process(pid).parents())
                except Exception:
                    pass
            self.record("desktop.block", system_tooltip=tooltip, perch_descendant=descendant,
                        width=right - left, height=bottom - top)
            raise ScopeError("unexpected window overlaps fixture")

    def before_capture(self):
        with self._lock:
            stage = "capture_slot"
            try:
                if self._pending is not None:
                    raise ScopeError("desktop capture already pending")
                stage = "fixture_identity"
                page = self._check()
                stage = "case_identity"
                case = self._case()
                stage = "window_occlusion"
                self._unobstructed(page)
                self._pending = (threading.get_ident(), case, self._identity)
            except Exception:
                self.record("desktop.denied", stage=stage, reason="pre_capture_conditions")
                raise

    def abort_capture(self):
        """Clear only this worker's unfinished native capture; safe to repeat."""
        with self._lock:
            if self._pending is not None and self._pending[0] == threading.get_ident():
                self._pending = None
                self.record("desktop.denied", stage="native_capture", reason="capture_aborted")

    def _mask_matching_interior(self, frame, expected, page, *, jpeg_quality):
        """Acceptance-only: redact a 32px border from the real capture itself."""
        if (frame.width, frame.height) != (1280, 800):
            raise ScopeError("border redaction requires 1280x800 capture")
        left, top, width, height = page["bounds"]
        for hwnd in page["buttons"].values():
            if (not win32gui.IsWindow(hwnd) or win32gui.GetParent(hwnd) != page["hwnd"]
                    or win32process.GetWindowThreadProcessId(hwnd)[1] != self._pid):
                raise ScopeError("invalid fixture button for border redaction")
            l, t, r, b = win32gui.GetWindowRect(hwnd)
            x0 = (l - left) * (frame.width - 1) / (width - 1)
            y0 = (t - top) * (frame.height - 1) / (height - 1)
            x1 = (r - left) * (frame.width - 1) / (width - 1)
            y1 = (b - top) * (frame.height - 1) / (height - 1)
            if not (32 <= x0 < x1 <= 1248 and 32 <= y0 < y1 <= 768):
                raise ScopeError("fixture button intersects redacted border")
        with Image.open(BytesIO(frame.jpeg_bytes)) as original, Image.open(BytesIO(expected)) as reference:
            original.load()
            reference.load()
            if original.size != (1280, 800) or reference.size != original.size:
                raise ScopeError("decoded dimensions do not match border policy")
            real = original.convert("RGB")
            box = (32, 32, 1248, 768)
            difference = ImageChops.difference(real.crop(box), reference.convert("RGB").crop(box))
            if difference.getbbox() is not None:
                raise ScopeError("native desktop differs inside authorized border")
        # Only real screen pixels are retained; no reference pixel is copied.
        for box in ((0, 0, 1280, 32), (0, 768, 1280, 800),
                    (0, 32, 32, 768), (1248, 32, 1280, 768)):
            real.paste((255, 255, 255), box)
        output = BytesIO()
        real.save(output, format="JPEG", quality=jpeg_quality, optimize=True)
        return replace(frame, jpeg_bytes=output.getvalue())

    def verify_frame(self, frame, *, jpeg_quality):
        with self._lock:
            pending = self._pending
            stage = "capture_slot"
            try:
                if pending is None or pending[0] != threading.get_ident():
                    raise ScopeError("desktop capture must be verified on its original worker")
                self._pending = None
                stage = "frame_metadata"
                if (type(jpeg_quality) is not int or not 20 <= jpeg_quality <= 95
                        or not isinstance(frame, ScreenFrame) or type(frame.seq) is not int
                        or type(frame.width) is not int or type(frame.height) is not int
                        or not isinstance(frame.jpeg_bytes, bytes)
                        or frame.saved_path is not None):
                    raise ScopeError("invalid unsaved native screen frame")
                stage = "fixture_identity"
                page = self._check()
                if self._case() != pending[1] or self._identity != pending[2]:
                    raise ScopeError("desktop capture identity changed")
                stage = "window_occlusion"
                self._unobstructed(page)
                stage = "reference_export"
                _, case, number, _, reference = self._reference()
                stage = "frame_encoding"
                pw, ph = reference.size
                edge = max(frame.width, frame.height)
                if not 2 <= edge <= 1280 or edge > max(pw, ph):
                    raise ScopeError("invalid native screen dimensions")
                if edge < max(pw, ph):
                    scale = edge / float(max(pw, ph))
                    size = (max(2, int(round(pw * scale))), max(2, int(round(ph * scale))))
                    reference = reference.resize(size, Image.Resampling.BILINEAR)
                if reference.size != (frame.width, frame.height):
                    raise ScopeError("native screen aspect differs from fixture")
                expected = BytesIO()
                reference.save(expected, format="JPEG", quality=jpeg_quality, optimize=True)
                match = "jpeg.exact"
                mask_info = {}
                if frame.jpeg_bytes != expected.getvalue():
                    stage = "interior_comparison"
                    try:
                        frame = self._mask_matching_interior(frame, expected.getvalue(), page,
                                                             jpeg_quality=jpeg_quality)
                    except ScopeError:
                        self.record("desktop.denied", stage=stage, reason="reference_mismatch",
                                    width=frame.width, height=frame.height, seq=frame.seq)
                        raise
                    match = "rgb.exact.inset32"
                    mask_info = {"masked_border_px": 32}
                stage = "post_comparison_conditions"
                self._unobstructed(self._check())
                stem = f"desktop-{number:04d}-seq-{frame.seq}.jpg"
                (self.out / stem).write_bytes(frame.jpeg_bytes)
                self._frames.add((case, self._frame_key(frame)))
                self.record("scope.frame", case=case, seq=frame.seq, capture=number,
                            source="desktop.primary", matched_fixture=True, match=match, **mask_info,
                            jpeg=stem, width=frame.width, height=frame.height,
                            sha256=hashlib.sha256(frame.jpeg_bytes).hexdigest())
                return frame
            except ScopeError:
                # No frame bytes, frame hash, arbitrary exception text or image
                # differences are recorded on rejection.
                self.record("desktop.denied", stage=stage, reason="verification_conditions")
                raise
            except Exception:
                self.record("desktop.denied", stage=stage, reason="verification_conditions")
                raise ScopeError("desktop verification failed") from None
