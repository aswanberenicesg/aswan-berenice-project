"""Persistent cursor state (Gmail historyId, Drive page token, dedupe ids).

Writes are atomic (temp file + rename) so a crash never leaves a corrupt state file.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

_MAX_SEEN = 500


class StateStore:
    def __init__(self, path: Path):
        self.path = Path(path)
        self._data: dict[str, Any] = {}
        self.load()

    def load(self) -> None:
        if self.path.is_file():
            try:
                self._data = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                # A corrupt file is treated as fresh state; watchers re-baseline
                # without replaying history, so nothing is spammed.
                self._data = {}
        else:
            self._data = {}

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value

    def seen(self, bucket: str, item_id: str) -> bool:
        return item_id in self._data.get(f"seen:{bucket}", [])

    def mark_seen(self, bucket: str, item_id: str) -> None:
        key = f"seen:{bucket}"
        items: list[str] = self._data.setdefault(key, [])
        if item_id not in items:
            items.append(item_id)
            if len(items) > _MAX_SEEN:
                del items[: len(items) - _MAX_SEEN]

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=".state-", suffix=".json")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(self._data, fh, indent=2, sort_keys=True)
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.path)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise
