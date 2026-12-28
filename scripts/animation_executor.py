"""Presentation-only wrapper around the native action executor."""
from __future__ import annotations


class AnimationExecutor:
    def __init__(self, inner, before_execute, after_execute=None):
        self.inner = inner
        self.before_execute = before_execute
        self.after_execute = after_execute

    async def execute(self, cmd, frame):
        try:
            await self.before_execute(cmd, frame)
            return await self.inner.execute(cmd, frame)
        finally:
            if self.after_execute is not None:
                try:
                    await self.after_execute(cmd, frame)
                except Exception:
                    # Settling is presentation only. Preserve the native
                    # receipt, error or cancellation even if its UI is gone.
                    pass
