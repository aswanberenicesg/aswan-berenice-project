"""Google OAuth: one-time interactive authorization and credential loading/refresh."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

log = logging.getLogger(__name__)

GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly"


class AuthError(RuntimeError):
    pass


def scopes_for(gmail: bool, drive: bool) -> list[str]:
    scopes = []
    if gmail:
        scopes.append(GMAIL_SCOPE)
    if drive:
        scopes.append(DRIVE_SCOPE)
    return scopes


def _write_private(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(content)
    os.chmod(path, 0o600)


def authorize(client_secret_file: Path, token_file: Path, scopes: list[str], *,
              headless: bool = False) -> None:
    """Run the OAuth consent flow and store a refreshable token."""
    from google_auth_oauthlib.flow import InstalledAppFlow

    if not client_secret_file.is_file():
        raise AuthError(f"OAuth client file not found: {client_secret_file}")
    flow = InstalledAppFlow.from_client_secrets_file(str(client_secret_file), scopes)
    if headless:
        creds = flow.run_local_server(port=8765, open_browser=False, bind_addr="127.0.0.1")
    else:
        creds = flow.run_local_server(port=0)
    _write_private(token_file, creds.to_json())
    log.info("Saved Google token to %s", token_file)


def load_credentials(token_file: Path, scopes: list[str]):
    from google.auth.exceptions import RefreshError
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials

    if not token_file.is_file():
        raise AuthError(
            f"Google token not found at {token_file}. Run `aswan-monitor authorize` first."
        )
    try:
        info = json.loads(token_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise AuthError("Google token file is unreadable or corrupt") from exc
    granted = set(info.get("scopes") or [])
    missing = [s for s in scopes if granted and s not in granted]
    if missing:
        raise AuthError(
            "Google token lacks required scopes; re-run `aswan-monitor authorize`: "
            + ", ".join(missing)
        )
    creds = Credentials.from_authorized_user_info(info, scopes)
    if not creds.valid:
        if creds.expired and creds.refresh_token:
            try:
                creds.refresh(Request())
            except RefreshError as exc:
                raise AuthError(
                    "Google token refresh failed (revoked or expired). "
                    "Re-run `aswan-monitor authorize`."
                ) from exc
            _write_private(token_file, creds.to_json())
        else:
            raise AuthError("Google token is invalid. Re-run `aswan-monitor authorize`.")
    return creds
