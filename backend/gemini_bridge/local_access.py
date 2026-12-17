"""Mint a long-lived loopback bearer token for local MCP clients.

The token is an ordinary OAuth access grant: the running server validates it
against state/owner.sqlite3 and applies the same project permissions and
approval flow as any owner-approved link. No authentication is bypassed.
"""

import json
import os
import secrets
import sqlite3
import time
from pathlib import Path

from mcp.server.auth.provider import AccessToken, RefreshToken

from .owner_auth import OwnerAuth, SCOPE, digest
from .settings import read_json, write_json

LOCAL_CLIENT_ID = "local-cc-haha"
TOKEN_FILE = "local_mcp.json"
DEFAULT_DAYS = 365
DEFAULT_POLICY = {
    "read": "allow",
    "write": "ask",
    "delete": "ask",
    "push": "ask",
    "power": "ask",
    "command": "ask",
    "commandAllowPrefixes": [],
    "tasks": {},
    "plugins": {},
}


def resolve_origin(directory, override=None):
    """Use the origin of the running service so the token resource matches."""
    if override:
        return str(override).rstrip("/")
    runtime = read_json(Path(directory) / "runtime.json", {})
    if isinstance(runtime, dict) and runtime.get("origin"):
        return str(runtime["origin"]).rstrip("/")
    prefs = read_json(Path(directory) / "desktop_prefs.json", {})
    if isinstance(prefs, dict) and prefs.get("origin"):
        return str(prefs["origin"]).rstrip("/")
    port = (runtime if isinstance(runtime, dict) else {}).get("port") or (
        prefs if isinstance(prefs, dict) else {}
    ).get("port") or 47645
    return f"http://127.0.0.1:{port}"


def local_url(directory):
    runtime = read_json(Path(directory) / "runtime.json", {})
    port = (runtime if isinstance(runtime, dict) else {}).get("port") or 47645
    return f"http://127.0.0.1:{port}/mcp"


def _valid(auth, token):
    if not token or not isinstance(token, str):
        return False
    with auth.tx() as db:
        return auth.get(db, "access", digest(token)) is not None


def ensure_local_token(directory, *, origin=None, days=DEFAULT_DAYS, rotate=False):
    """Return {"token", "connectionId", ...}, reusing a still-valid stored token."""
    directory = Path(directory)
    origin = resolve_origin(directory, origin)
    path = directory / TOKEN_FILE
    saved = read_json(path, {})
    auth = OwnerAuth(directory / "owner.sqlite3", origin, "registered project permissions")
    now = int(time.time())
    ttl = max(1, int(days)) * 86400

    reusable = (
        not rotate
        and isinstance(saved, dict)
        and saved.get("origin") == origin
        and isinstance(saved.get("token"), str)
        and isinstance(saved.get("refresh"), str)
        and _valid(auth, saved.get("token"))
    )
    if reusable:
        access_plain, refresh_plain = saved["token"], saved["refresh"]
    else:
        access_plain = secrets.token_urlsafe(36)
        refresh_plain = secrets.token_urlsafe(36)

    cid = auth.connection_id(digest(refresh_plain))
    refresh = RefreshToken(
        token=digest(refresh_plain), client_id=LOCAL_CLIENT_ID, scopes=[SCOPE],
        expires_at=now + ttl, resource=auth.resource, subject=cid,
    )
    access = AccessToken(
        token=digest(access_plain), client_id=LOCAL_CLIENT_ID, scopes=[SCOPE],
        expires_at=now + ttl, resource=auth.resource, subject=cid,
    )
    with auth.tx() as db:
        db.execute("BEGIN IMMEDIATE")
        if not reusable:
            db.execute(
                "DELETE FROM records WHERE client=? AND kind IN ('access','refresh')",
                (LOCAL_CLIENT_ID,),
            )
        auth.put(db, "refresh", refresh.token, LOCAL_CLIENT_ID, ttl, refresh.model_dump_json())
        auth.put(db, "access", access.token, LOCAL_CLIENT_ID, ttl, access.model_dump_json())

    info = {
        "clientId": LOCAL_CLIENT_ID,
        "token": access_plain,
        "refresh": refresh_plain,
        "connectionId": cid,
        "connectionLabel": "Gemini · " + cid[-8:],
        "origin": origin,
        "localUrl": local_url(directory),
        "createdAt": (saved.get("createdAt") if reusable and isinstance(saved.get("createdAt"), int) else now),
        "expiresAt": now + ttl,
    }
    write_json(path, info)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass
    return info


def seed_local_policies(directory, cid):
    """Give the local client the same per-project modes as the existing links.

    Only inserts missing (cid, project) rows; never overwrites owner choices.
    """
    directory = Path(directory)
    projects = read_json(directory / "projects.json", {})
    names = list((projects.get("projects") if isinstance(projects, dict) else {}) or {})
    if not names:
        return []
    db_path = directory / "control.sqlite3"
    if not db_path.is_file():
        return []
    granted = []
    with sqlite3.connect(db_path, timeout=10) as db:
        template = db.execute("SELECT data FROM policies ORDER BY revision DESC LIMIT 1").fetchone()
        base = json.loads(template[0]) if template else {}
        for project in names:
            if db.execute("SELECT 1 FROM policies WHERE cid=? AND project=?", (cid, project)).fetchone():
                continue
            policy = dict(DEFAULT_POLICY)
            for key in DEFAULT_POLICY:
                if key in base:
                    policy[key] = base[key]
            policy["connectionId"] = cid
            db.execute(
                "INSERT INTO policies(cid,project,revision,data) VALUES (?,?,?,?)",
                (cid, project, 1, json.dumps(policy, ensure_ascii=False)),
            )
            granted.append(project)
        db.commit()
    return granted
