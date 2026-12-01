"""Telegram Bot API client (send-only) with retry, rate-limit handling and chunking."""

from __future__ import annotations

import html
import logging
import time
from collections.abc import Callable

import requests

log = logging.getLogger(__name__)

API_BASE = "https://api.telegram.org"
MAX_MESSAGE_LEN = 4096


class TelegramError(RuntimeError):
    pass


def escape(text: str | None) -> str:
    return html.escape(text or "", quote=False)


def chunk(text: str, limit: int = MAX_MESSAGE_LEN) -> list[str]:
    """Split text on line boundaries so each part fits Telegram's limit."""
    if len(text) <= limit:
        return [text]
    parts: list[str] = []
    current = ""
    for line in text.splitlines(keepends=True):
        while len(line) > limit:
            if current:
                parts.append(current)
                current = ""
            parts.append(line[:limit])
            line = line[limit:]
        if len(current) + len(line) > limit:
            parts.append(current)
            current = ""
        current += line
    if current:
        parts.append(current)
    return parts


class TelegramClient:
    def __init__(
        self,
        token: str,
        chat_ids: list[str],
        *,
        session: requests.Session | None = None,
        max_retries: int = 4,
        sleep: Callable[[float], None] = time.sleep,
        timeout: float = 20.0,
    ):
        self._token = token
        self.chat_ids = list(chat_ids)
        self._session = session or requests.Session()
        self._max_retries = max_retries
        self._sleep = sleep
        self._timeout = timeout

    def _url(self, method: str) -> str:
        return f"{API_BASE}/bot{self._token}/{method}"

    def _call(self, method: str, payload: dict) -> dict:
        last_err = "unknown error"
        for attempt in range(self._max_retries + 1):
            try:
                resp = self._session.post(self._url(method), json=payload, timeout=self._timeout)
            except requests.RequestException as exc:
                # Never include the URL (it contains the token) in logs.
                last_err = type(exc).__name__
                self._sleep(min(2**attempt, 30))
                continue
            try:
                body = resp.json()
            except ValueError:
                body = {}
            if resp.status_code == 200 and body.get("ok"):
                return body.get("result", {})
            if resp.status_code == 429:
                retry_after = body.get("parameters", {}).get("retry_after", 2**attempt)
                log.warning("Telegram rate limited; retrying in %ss", retry_after)
                self._sleep(float(retry_after))
                last_err = "rate limited"
                continue
            if resp.status_code >= 500:
                last_err = f"HTTP {resp.status_code}"
                self._sleep(min(2**attempt, 30))
                continue
            desc = body.get("description", f"HTTP {resp.status_code}")
            raise TelegramError(f"Telegram {method} failed: {desc}")
        raise TelegramError(f"Telegram {method} failed after retries: {last_err}")

    def get_me(self) -> dict:
        return self._call("getMe", {})

    def send_html(self, text: str) -> None:
        """Send an HTML-formatted message to every configured chat."""
        errors: list[str] = []
        for chat_id in self.chat_ids:
            for part in chunk(text):
                try:
                    self._call(
                        "sendMessage",
                        {
                            "chat_id": chat_id,
                            "text": part,
                            "parse_mode": "HTML",
                            "disable_web_page_preview": True,
                        },
                    )
                except TelegramError as exc:
                    errors.append(str(exc))
                    break
        if errors and len(errors) == len(self.chat_ids):
            raise TelegramError("; ".join(errors))
        for err in errors:
            log.error("Delivery to one chat failed: %s", err)
