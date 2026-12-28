"""Per-session animation callbacks for native action verbs."""
from __future__ import annotations

import math


class AnimationRegistry:
    def __init__(self):
        self._handlers = {}

    def register(self, verb, handler):
        verb = verb.lower()
        if verb in self._handlers:
            raise ValueError(f"Animation already registered for verb: {verb!r}")
        self._handlers[verb] = handler

    async def before_execute(self, cmd, frame):
        handler = self._handlers.get(cmd.verb.lower())
        if handler is not None:
            await handler(cmd, frame)


def contact_gesture(cmd):
    """Describe a pose without changing the native command or its coordinates."""
    kind = cmd.verb.lower()
    if kind == "click":
        button = str(cmd.args.get("button", "left")).lower()
        if button not in ("right", "middle"):
            return None
        kind = f"{button}_click"
    if kind == "drag":
        return None
    if kind == "scroll":
        return {"kind": kind, "dx": int(cmd.args.get("dx", 0)), "dy": int(cmd.args.get("dy", 0))}
    if kind == "type":
        return {"kind": kind, "length": len(str(cmd.args.get("text", "")))}
    return {"kind": kind}


def follow_endpoints(cmd, point):
    """Match WindowsExecutor's first and last pixels, never synthesize its path."""
    args, verb = cmd.args, cmd.verb.lower()
    if verb == "drag":
        return point(args["x1"], args["y1"]), point(args["x2"], args["y2"])
    if verb == "stroke":
        # Native smoothing interpolates both original endpoints.
        points = args["points"]
        return point(*points[0]), point(*points[-1])

    # The initial angle is zero. Windows maps the centre and radius endpoint
    # separately, then rotates in desktop pixels. Both shapes close here.
    cx, cy = point(args["cx"], args["cy"])
    radius = args["r"] if verb == "circle" else args["rx"]
    edge, _ = point(float(args["cx"]) + float(radius), args["cy"])
    rx = max(2, abs(edge - cx))
    angle = math.radians(float(args.get("angle", 0))) if verb == "ellipse" else 0
    start = round(cx + rx * math.cos(angle)), round(cy + rx * math.sin(angle))
    return start, start


def create_animation_registry(play_contact, play_follow, play_stationary, play_expression):
    registry = AnimationRegistry()
    for verb in ("move", "click", "double_click", "right_click", "mouse_down", "mouse_up", "scroll"):
        registry.register(verb, play_contact)
    for verb in ("drag", "stroke", "circle", "ellipse"):
        registry.register(verb, play_follow)
    for verb in ("type", "press", "hotkey", "open_app", "open_url"):
        registry.register(verb, play_stationary)
    for verb in ("say", "done", "wait", "escalate", "noop"):
        registry.register(verb, play_expression)
    for verb in ("pen", "marker", "label", "caption", "clear"):
        # The native dispatcher emits ink.draw with the final shape and style.
        registry.register(verb, None)
    return registry
