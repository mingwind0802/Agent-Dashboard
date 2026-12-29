"""Read AGY's published transcript logs. No CLI invocation or session mutation.

https://antigravity.google/docs/hooks/?tab=cli documents the transcript location.
Use the complete companion when available. Only explicit user turns and visible
assistant text are exported. Tool traffic, model thinking, hidden prompts and
editor context are not part of the cross-provider conversation.
"""

import datetime as agy_dt
import json as agy_json
import os as agy_os
import pathlib as agy_paths
import re as agy_re
import sqlite3 as agy_sql
import urllib.parse as agy_url


_agy_uuid = agy_re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", agy_re.I)


def _agy_iso(ts):
    return agy_dt.datetime.fromtimestamp(ts, agy_dt.timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")


def _agy_cwd(uri):
    if not isinstance(uri, str) or not uri or "\0" in uri:
        return ""
    if uri.startswith("file:"):
        try:
            parts = agy_url.urlsplit(uri)
            if parts.netloc not in ("", "localhost"):
                return ""
            uri = agy_url.unquote(parts.path)
        except ValueError:
            return ""
    if agy_os.name == "nt" and agy_re.match(r"^/[a-zA-Z]:/", uri):
        uri = uri[1:]
    if not agy_os.path.isabs(uri) or any(ord(c) < 32 for c in uri):
        return ""
    return agy_os.path.normpath(uri)


def _agy_summaries(root, target=None):
    """Only use summary metadata for known, still-existing conversations."""
    names = {}
    source = root / "conversation_summaries.db"
    if source.is_file() and not source.is_symlink():
        try:
            # Read committed live metadata without creating WAL sidecars
            # in closed workspaces. Match the read-only Codex reader.
            sidecars = [source.with_name(source.name + suffix) for suffix in ("-wal", "-shm")]
            live = all(f.is_file() and not f.is_symlink() for f in sidecars)
            flags = "?mode=ro" if live else "?mode=ro&immutable=1"
            db = agy_sql.connect(source.as_uri() + flags, uri=True, timeout=1.5)
            try:
                db.execute("PRAGMA query_only=ON")
                db.execute("PRAGMA trusted_schema=OFF")
                columns = {r[1] for r in db.execute("PRAGMA table_info(conversation_summaries)")}
                select = ", ".join(k if k in columns else "NULL" for k in (
                    "conversation_id", "title", "workspace_uris", "agent_name",
                    "parent_conversation_id", "last_modified_time"
                ))
                query = "SELECT " + select + " FROM conversation_summaries"
                if target:
                    query += " WHERE conversation_id=?"
                for cid, title, uris, agent, parent, changed in db.execute(query, (target,) if target else ()):
                    if not isinstance(cid, str) or not _agy_uuid.fullmatch(cid):
                        continue
                    try:
                        resources = agy_json.loads(uris or "[]")
                    except (ValueError, TypeError):
                        resources = [uris]
                    path = ""
                    if isinstance(resources, list) and resources:
                        path = _agy_cwd(resources[0])
                    names[cid.lower()] = (
                        title if isinstance(title, str) else "", path,
                        agent == "dispatch-manager", bool(parent), changed or ""
                    )
            finally:
                db.close()
        except (OSError, agy_sql.Error, ValueError):
            if target:
                raise
            # Summary storage is optional. Never attempt to unpack private blobs.
            pass
    return names


def _agy_transcript(root, cid):
    folder = root
    for name in ("brain", cid, ".system_generated", "logs"):
        folder = folder / name
        if folder.is_symlink() or not folder.is_dir():
            return None
    for name in ("transcript_full.jsonl", "transcript.jsonl"):
        path = folder / name
        if not path.is_symlink() and path.is_file() and path.stat().st_size:
            return path
    return None


def _agy_turns(path, phases=False, strict=False):
    pending = set()
    with path.open("rb") as stream:
        while True:
            raw = stream.readline(16 * 1024 * 1024)
            if not raw:
                if strict and pending:
                    raise ValueError("incomplete AGY step")
                return
            # Never interpret part of an oversized or concurrently written line.
            if not raw.endswith(b"\n") and len(raw) >= 16 * 1024 * 1024:
                if strict:
                    raise ValueError("oversized AGY step")
                while raw and not raw.endswith(b"\n"):
                    raw = stream.readline(64 * 1024)
                continue
            try:
                event = agy_json.loads(raw)
            except (ValueError, UnicodeError, RecursionError):
                if strict:
                    raise
                continue
            if not isinstance(event, dict):
                continue
            kind = (event.get("source"), event.get("type"))
            if strict and kind in (("USER_EXPLICIT", "USER_INPUT"), ("MODEL", "PLANNER_RESPONSE")):
                if event.get("status") == "DONE":
                    pending.discard(kind)
                else:
                    pending.add(kind)
            if event.get("status") != "DONE":
                continue
            content = event.get("content")
            if not isinstance(content, str) or not content.strip():
                continue
            if kind == ("USER_EXPLICIT", "USER_INPUT"):
                role = "user"
                # The appended ADDITIONAL_METADATA contains editor context.
                start = content.find("<USER_REQUEST>")
                if start >= 0:
                    content, end, _ = content[start + 14:].partition("</USER_REQUEST>")
                    if not end:
                        if strict:
                            raise ValueError("incomplete AGY user request")
                        continue
                else:
                    content = content.partition("<ADDITIONAL_METADATA>")[0]
            elif kind == ("MODEL", "PLANNER_RESPONSE"):
                role = "assistant"
            else:
                continue
            if not content.strip():
                continue
            at = event.get("created_at")
            if not isinstance(at, str) or not agy_re.fullmatch(
                r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)", at
            ):
                at = ""
            item = {"role": role, "text": content.strip(), "at": at}
            # DONE describes one planner step. A step that calls tools is
            # still progress, even if its visible text echoes the closing line.
            if phases and role == "assistant" and (event.get("tool_calls") or event.get("phase") == "commentary"):
                item["phase"] = "commentary"
            yield item


def agy_index(target=None):
    """Yield current AGY CLI, App and IDE sessions, excluding orphan backups."""
    seen = {}
    home = agy_paths.Path.home()
    for profile in ("antigravity-cli", "antigravity", "antigravity-ide"):
        root = home / ".gemini" / profile
        active = root / "conversations"
        if not active.is_dir():
            continue
        try:
            sources = sorted((p for p in active.iterdir() if not target or p.stem.lower() == target),
                             key=lambda x: x.suffix != ".db")
        except OSError:
            continue
        if not sources:
            continue
        info = _agy_summaries(root, target)
        for src in sources:
            cid = src.stem.lower()
            if src.suffix not in (".db", ".pb") or not _agy_uuid.fullmatch(cid):
                continue
            if cid in seen:
                if target and src.parent != seen[cid].parent and not src.samefile(seen[cid]):
                    raise ValueError("ambiguous AGY conversation")
                continue
            try:
                if src.is_symlink() or not src.is_file():
                    continue
                seen[cid] = src
                title, cwd, manager, child, changed = info.get(cid, ("", "", False, False, ""))
                log = _agy_transcript(root, src.stem)
                candidates = [src]
                if log:
                    candidates.append(log)
                wal = src.with_name(src.name + "-wal")
                if wal.is_file() and not wal.is_symlink():
                    candidates.append(wal)
                stats = [f.stat() for f in candidates]
                revisions = [str(s.st_mtime_ns) + ":" + str(s.st_size) for s in stats]
                row = {
                    "id": cid,
                    "title": " ".join(title.split())[:180] or "AGY · " + cid[:8],
                    "path": cwd,
                    "updated": _agy_iso(max(s.st_mtime for s in stats)),
                    "revision": "agy2:" + ":".join(revisions) + ":" + str(changed)
                                + (":manager" if manager else ":child" if child else ""),
                    "profile": profile,
                    "_log": log,
                    "_check": stats[1] if target and log else None,
                }
                if manager:
                    row["managerSession"] = True
                if child:
                    row["subagent"] = True
                if not log:
                    row.update(metadataOnly=True, reason="没有可用的 AGY 对话日志")
                elif not title:
                    first = next(_agy_turns(log), None)
                    if not first:
                        row.update(metadataOnly=True, reason="日志中没有可见的用户或助手文本")
                    elif first["role"] == "user":
                        row["title"] = " ".join(first["text"].split())[:100]
                yield row
            except (OSError, ValueError, OverflowError):
                continue


def agy_read(row, phases=False):
    """Read one previously indexed log. Do not touch the AGY process."""
    if row.get("metadataOnly") or not row.get("_log"):
        return []
    try:
        st = row.get("_check")
        turns = list(_agy_turns(row["_log"], phases, bool(st)))
        if st:
            current = row["_log"].stat()
            if not agy_os.path.samestat(st, current) or st.st_size != current.st_size or st.st_mtime_ns != current.st_mtime_ns:
                raise ValueError("AGY transcript changed while reading")
    except OSError:
        row.update(metadataOnly=True, reason="AGY 日志暂时不可读")
        return []
    if not turns:
        row.update(metadataOnly=True, reason="日志中没有可见的用户或助手文本")
    return turns
