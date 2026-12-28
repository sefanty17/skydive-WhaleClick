"""Session-local native history adapter: no screenshot or conversation writes."""
from collections import deque
from datetime import datetime
from pathlib import Path
import uuid

from skydive_agent.context.history_store import HistoryStore


class MemoryHistory(HistoryStore):
    """Keep native text-history methods usable without creating an archive."""

    def __init__(self, session_id=None):
        self.session_id = session_id or uuid.uuid4().hex
        self.include_legacy_sessions = False
        self.runs_root = Path(__file__).resolve().parents[1] / ".work" / "volatile-history"
        self.session_dir = self.runs_root / self.session_id
        self.frames_dir = self.session_dir / "frames"
        self.history_path = self.session_dir / "history.txt"
        self.events_path = self.session_dir / "events.jsonl"
        self.last_frame_seq = 0
        self._lines = deque(maxlen=2000)

    def _append_line(self, line):
        self._lines.append(line)

    def _append_event(self, kind, **fields):
        pass

    def save_frame(self, frame, *, label="frame"):
        self.last_frame_seq = max(self.last_frame_seq, frame.seq)
        return frame

    def read_tail(self, max_lines=40):
        return "\n".join(list(self._lines)[-max_lines:])

    def _all_entries(self, *, max_legacy_sessions=30):
        entries = []
        for line in self._lines:
            try:
                if not line.startswith("["):
                    raise ValueError
                stamp = datetime.strptime(line[1:24], "%Y-%m-%d %H:%M:%S.%f")
            except ValueError:
                if entries:
                    entries[-1][1].append(line)
                continue
            entries.append((stamp, [line], self.session_dir))
        return entries
