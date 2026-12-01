"""Configuration loaded from environment variables (optionally from a .env file).

Secrets are never given defaults. Missing required values raise ConfigError with a
message that names the variable, never its value.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path


class ConfigError(ValueError):
    """Raised when configuration is missing or invalid."""


def load_dotenv(path: str | os.PathLike[str] = ".env") -> None:
    """Minimal .env loader. Existing environment variables always win."""
    p = Path(path)
    if not p.is_file():
        return
    for raw in p.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key.startswith("export "):
            key = key[len("export ") :].strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        os.environ.setdefault(key, value)


def _bool(env: dict[str, str], key: str, default: bool) -> bool:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    val = raw.strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    raise ConfigError(f"{key} must be true or false")


def _int(env: dict[str, str], key: str, default: int, minimum: int = 1) -> int:
    raw = env.get(key)
    if raw is None or raw.strip() == "":
        return default
    try:
        val = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{key} must be an integer") from exc
    if val < minimum:
        raise ConfigError(f"{key} must be >= {minimum}")
    return val


def _list(env: dict[str, str], key: str) -> list[str]:
    raw = env.get(key, "")
    return [item.strip() for item in raw.split(",") if item.strip()]


def _regex(env: dict[str, str], key: str) -> re.Pattern[str] | None:
    raw = env.get(key, "").strip()
    if not raw:
        return None
    try:
        return re.compile(raw, re.IGNORECASE)
    except re.error as exc:
        raise ConfigError(f"{key} is not a valid regular expression: {exc}") from exc


@dataclass
class GmailConfig:
    enabled: bool = True
    label_ids: list[str] = field(default_factory=lambda: ["INBOX"])
    sender_pattern: re.Pattern[str] | None = None
    subject_pattern: re.Pattern[str] | None = None
    include_snippet: bool = True


@dataclass
class DriveConfig:
    enabled: bool = True
    folder_ids: list[str] = field(default_factory=list)
    mime_types: list[str] = field(default_factory=list)
    name_pattern: re.Pattern[str] | None = None
    include_removed: bool = True
    ignore_own_changes: bool = False


@dataclass
class Config:
    telegram_bot_token: str
    telegram_chat_ids: list[str]
    google_client_secret_file: Path
    google_token_file: Path
    state_file: Path
    poll_interval_seconds: int = 60
    gmail: GmailConfig = field(default_factory=GmailConfig)
    drive: DriveConfig = field(default_factory=DriveConfig)
    log_level: str = "INFO"
    timezone: str = "UTC"

    @property
    def scopes(self) -> list[str]:
        from .google_auth import scopes_for

        return scopes_for(self.gmail.enabled, self.drive.enabled)


_TOKEN_RE = re.compile(r"^\d+:[A-Za-z0-9_-]{20,}$")
_CHAT_RE = re.compile(r"^(-?\d+|@[A-Za-z][A-Za-z0-9_]{3,})$")


def load_config(env: dict[str, str] | None = None, *, require_telegram: bool = True) -> Config:
    env = dict(os.environ if env is None else env)

    token = env.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_ids = _list(env, "TELEGRAM_CHAT_IDS")
    if require_telegram:
        if not token:
            raise ConfigError("TELEGRAM_BOT_TOKEN is required")
        if not _TOKEN_RE.match(token):
            raise ConfigError("TELEGRAM_BOT_TOKEN does not look like a Telegram bot token")
        if not chat_ids:
            raise ConfigError("TELEGRAM_CHAT_IDS is required (comma-separated)")
    for cid in chat_ids:
        if not _CHAT_RE.match(cid):
            raise ConfigError("TELEGRAM_CHAT_IDS contains an invalid chat id")

    data_dir = Path(env.get("ASWAN_DATA_DIR", "./data"))
    gmail = GmailConfig(
        enabled=_bool(env, "GMAIL_ENABLED", True),
        label_ids=_list(env, "GMAIL_LABEL_IDS") or ["INBOX"],
        sender_pattern=_regex(env, "GMAIL_SENDER_REGEX"),
        subject_pattern=_regex(env, "GMAIL_SUBJECT_REGEX"),
        include_snippet=_bool(env, "GMAIL_INCLUDE_SNIPPET", True),
    )
    drive = DriveConfig(
        enabled=_bool(env, "DRIVE_ENABLED", True),
        folder_ids=_list(env, "DRIVE_FOLDER_IDS"),
        mime_types=_list(env, "DRIVE_MIME_TYPES"),
        name_pattern=_regex(env, "DRIVE_NAME_REGEX"),
        include_removed=_bool(env, "DRIVE_INCLUDE_REMOVED", True),
        ignore_own_changes=_bool(env, "DRIVE_IGNORE_OWN_CHANGES", False),
    )
    if not gmail.enabled and not drive.enabled:
        raise ConfigError("At least one of GMAIL_ENABLED or DRIVE_ENABLED must be true")

    log_level = env.get("LOG_LEVEL", "INFO").upper()
    if log_level not in ("DEBUG", "INFO", "WARNING", "ERROR"):
        raise ConfigError("LOG_LEVEL must be DEBUG, INFO, WARNING or ERROR")

    tz = env.get("ASWAN_TIMEZONE", "UTC").strip() or "UTC"
    try:
        from zoneinfo import ZoneInfo

        ZoneInfo(tz)
    except Exception as exc:
        raise ConfigError("ASWAN_TIMEZONE is not a valid IANA timezone") from exc

    return Config(
        telegram_bot_token=token,
        telegram_chat_ids=chat_ids,
        google_client_secret_file=Path(
            env.get("GOOGLE_CLIENT_SECRET_FILE", str(data_dir / "client_secret.json"))
        ),
        google_token_file=Path(env.get("GOOGLE_TOKEN_FILE", str(data_dir / "token.json"))),
        state_file=Path(env.get("STATE_FILE", str(data_dir / "state.json"))),
        poll_interval_seconds=_int(env, "POLL_INTERVAL_SECONDS", 60, minimum=15),
        gmail=gmail,
        drive=drive,
        log_level=log_level,
        timezone=tz,
    )
