"""Read-only Codex history. Source files and thread projection stay on their host.
Only user text and visible assistant messages are exported. No CLI starts here.
"""

import ctypes as codex_ct
import datetime as codex_dt
import functools as codex_functools
import hashlib as codex_hashlib
import json
import os
import re
import sqlite3 as codex_sql
import sys
from pathlib import Path as codex_Path

codex_uuid = re.compile(r'[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}')
codex_name = re.compile(r'(?:rollout-.*-)?(' + codex_uuid.pattern + r')\.jsonl(?:\.zst)?$')
codex_reserved = ('guardian_review', 'memory_extraction', 'internal', 'review', 'memory_consolidation')
codex_prefix = re.compile(
    r'^\s*(?:# AGENTS\.md instructions for |# (?:Context from my IDE setup|Instructions for Codex):'
    r'|<(?:(?:environment_context|subagent_notification|turn_aborted|user_instructions|instructions|permissions'
    r'|system|developer|tool_result|app-context|collaboration_mode|skill|skills_instructions|command_sessions)'
    r'(?:\s|>))|Message Type:\s*(?:NEW_TASK|MESSAGE|FINAL_ANSWER))', re.I)
codex_secrets = re.compile(
    r'-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?'
    r'(?:-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|\Z)'
    r'|(?:\bBearer\s+[^\s,"\']+|\bBasic\s+[a-zA-Z0-9+/]{16,}={0,2})'
    r'|\b(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-z0-9_]{24,}'
    r'|AIza[a-zA-Z0-9_-]{28,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)'
    r'|https?://[^/\s]+:[^/\s]+@'
    r'|(?:\b(?:[\w-]{0,96}?(?:api[_-]?key|secret|password|passwd|token|session[_-]?cookie|authorization))'
    r'|密码|密钥|令牌)["\']?\s*[:=：]\s*(?:(?:Bearer|Basic)\s+)?(?:"[^"\r\n]*"|\'[^\'\r\n]*\'|[^\s;,]+)', re.I)
codex_safe_source = {'cli', 'exec', 'vscode', 'subagent', 'appServer', 'app_server', 'api'}


def codex_iso(value):
    if isinstance(value, str) and value:
        return value
    t = float(value or 0)
    if t >= 10**11:
        t /= 1000
    return codex_dt.datetime.fromtimestamp(t, codex_dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def codex_visible(text):
    if not isinstance(text, str) or not text:
        return ''
    text = text.replace('\0', '').strip()
    if text.startswith('# Context from my IDE setup:') and '## My request for Codex:' in text:
        text = text.split('## My request for Codex:', 1)[1].strip()
    if codex_prefix.match(text):
        return ''
    return text


def codex_clean(text):
    return codex_secrets.sub('[redacted]', codex_visible(text))


def codex_ro(db):
    # Read active WAL data when its existing index is available. Without
    # these sidecars even mode=ro could create them for a closed WAL database.
    sidecars = [db.with_name(db.name + suffix) for suffix in ('-wal', '-shm')]
    live = all(f.is_file() and not f.is_symlink() for f in sidecars)
    flags = '?mode=ro' if live else '?mode=ro&immutable=1'
    c = codex_sql.connect(db.resolve().as_uri() + flags, uri=True, timeout=1.5)
    c.execute('PRAGMA query_only=ON')
    c.execute('PRAGMA trusted_schema=OFF')
    return c


def codex_roots():
    home = codex_Path.home()
    override = os.environ.get('CODEX_HOME')
    roots = [codex_Path(override).expanduser()] if override and os.path.isabs(override) else []
    roots += [home / '.codex', home / '.codex-shared-history']
    roots.extend(sorted(home.glob('.codex-*')))
    seen = set()
    for base in roots:
        if base in seen or base.is_symlink() or not base.is_dir():
            continue
        if not any((base / sub).is_dir() for sub in ('sessions', 'archived_sessions')) and base.name != '.codex-shared-history':
            continue
        seen.add(base)
        yield base


def codex_rollouts(base, seen, target=None):
    for sub in ('sessions', 'archived_sessions'):
        directory = base / sub
        if not directory.is_dir():
            continue
        actual = directory.resolve()
        if directory.is_symlink() and codex_Path.home() not in actual.parents:
            continue
        if actual in seen:
            continue
        seen.add(actual)
        for folder, dirs, names in os.walk(str(actual), followlinks=False):
            for name in names:
                if target and target not in name.lower():
                    continue
                m = codex_name.fullmatch(name)
                if not m or (target and m.group(1).lower() != target):
                    continue
                file = codex_Path(folder) / name
                try:
                    if file.is_symlink() or not file.is_file():
                        continue
                    st = file.stat()
                except OSError:
                    continue
                yield (m.group(1).lower(), file, st, sub.startswith('archived'))


def codex_source(source, thread_source):
    if thread_source in codex_reserved or source in codex_reserved:
        return 'internal'
    if thread_source == 'subagent':
        return 'subagent'
    if isinstance(source, str) and source in codex_safe_source:
        return source
    if isinstance(source, str) and source.startswith('{'):
        try:
            source = json.loads(source)
        except ValueError:
            return 'codex'
    if isinstance(source, dict) and 'subagent' in source:
        return 'subagent'
    return 'codex'


def codex_catalog(base, known, projections, metadata, names, target=None):
    # Shares can keep their sqlite index in a different folder than rollouts.
    # Never dereference a rollout_path supplied by a database row.
    db = base / 'thread_history_1.sqlite'
    if db.is_file() and not db.is_symlink():
        c = None
        try:
            c = codex_ro(db)
            sql = 'SELECT thread_id, next_rollout_byte_offset FROM thread_history_projection_state'
            for tid, offset in c.execute(sql + (' WHERE thread_id=?' if target else ''), (target,) if target else ()):
                if tid in known and offset and offset > projections.get(tid, (0,))[0]:
                    projections[tid] = (offset, db)
        except codex_sql.Error:
            pass
        finally:
            if c:
                c.close()
    db = base / 'state_5.sqlite'
    if db.is_file() and not db.is_symlink():
        c = None
        try:
            c = codex_ro(db)
            cols = {v[1] for v in c.execute('PRAGMA table_info(threads)')}
            fields = ['id', 'cwd', 'source', 'thread_source', 'name', 'title', 'updated_at', 'archived']
            sel = ','.join(('substr(' + k + ',1,300)' if k in ('name', 'title') else k)
                           if k in cols else 'NULL' for k in fields)
            sql = 'SELECT ' + sel + ' FROM threads' + (' WHERE id=?' if target else '')
            for tid, path, source, kind, name, title, updated, archived in c.execute(sql, (target,) if target else ()):
                if tid not in known:
                    continue
                src = codex_source(source, kind)
                prev = metadata.get(tid)
                if prev and prev[2] == 'internal':
                    continue
                if not prev or src == 'internal' or (updated or 0) > prev[0]:
                    metadata[tid] = (updated or 0, path or '', src, name or title or '', bool(archived))
        except codex_sql.Error:
            pass
        finally:
            if c:
                c.close()
    if target:
        return  # Keep the local title. Do not open other conversations' names.
    idx = base / 'session_index.jsonl'
    if idx.is_file() and not idx.is_symlink():
        with idx.open('rb') as f:
            for b in f:
                try:
                    v = json.loads(b)
                    if v.get('id') in known and v.get('thread_name'):
                        names[v.get('id')] = v['thread_name']
                except (ValueError, AttributeError, TypeError):
                    continue


def codex_index(target=None, checked=()):
    roots = list(codex_roots())
    seen, rows, names, projections, metadata = set(), {}, {}, {}, {}
    for base in roots:
        for tid, file, st, archived in codex_rollouts(base, seen, target):
            old = rows.get(tid)
            if target and old and not file.samefile(old[0]):
                raise ValueError('ambiguous rollout')
            if old is None or (st.st_mtime_ns, file.suffix == '.jsonl') > (old[1].st_mtime_ns, old[0].suffix == '.jsonl'):
                rows[tid] = (file, st, archived, base.name)
    for base in roots:
        codex_catalog(base, rows, projections, metadata, names, target)
    for tid, (file, st, archived, profile) in sorted(rows.items(), key=lambda pair: -pair[1][1].st_mtime_ns):
        updated, path, src, title, flag = metadata.get(tid, (0, '', 'codex', '', False))
        if src == 'internal':
            continue
        offset, db = projections.get(tid, (0, None))
        title = codex_clean(names.get(tid, '') or title).replace('\n', ' ')[:180]
        if path.startswith('\\\\?\\'):
            path = path[4:]
        yield {
            'id': tid, 'path': path, 'title': title or 'Codex · ' + tid[:8],
            'updated': codex_iso(st.st_mtime), 'source': src, 'profile': profile,
            'archived': archived or flag,
            'revision': ('c3w:' if re.match(r'^/mnt/[a-z]/', path) else 'c3:') +
                        '%d:%d:%d:%d' % (st.st_mtime_ns, st.st_size, offset, int(updated or 0)),
            '_file': file, '_offset': offset, '_db': db, '_size': st.st_size,
            '_check': st if target or tid in checked else None
        }


def codex_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    parts = []
    for part in content:
        if isinstance(part, dict) and part.get('type') in ('text', 'input_text', 'output_text'):
            s = codex_visible(part.get('text'))
            if s:
                parts.append(s)
    return '\n'.join(parts)


def codex_add(out, role, text, at, phase=None):
    if role not in ('user', 'assistant') or phase not in (None, 'final_answer', 'commentary', 'final'):
        return
    value = codex_clean(text)
    if value:
        item = {'role': role, 'text': value, 'at': codex_iso(at)}
        # Preserve exact input equality across the two redaction passes.
        # Never export the original secret-bearing message.
        if role == 'user' and value.startswith('# 项目经理转交 '):
            original = codex_visible(text)
            if original != value:
                item['submission'] = codex_hashlib.sha256(original.encode('utf8')).hexdigest()
        if role == 'assistant' and phase:
            item['phase'] = phase
        out.append(item)


@codex_functools.lru_cache(maxsize=8)
def codex_projection_conn(db):
    return codex_ro(db)


def codex_projection(row):
    sql = """SELECT item_type, item_json, created_at_ms
             FROM thread_items WHERE thread_id = ?
             AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal"""
    result = []
    c = codex_projection_conn(row['_db'])
    for typ, raw, at in c.execute(sql, (row['id'],)):
        item = json.loads(raw)
        if item.get('type') != typ:
            continue
        if typ == 'userMessage':
            codex_add(result, 'user', codex_text(item.get('content')), at or row['updated'])
        else:
            codex_add(result, 'assistant', item.get('text'), at or row['updated'], item.get('phase'))
    return result

class codex_Buffer(codex_ct.Structure):
    _fields_ = [('src', codex_ct.c_void_p), ('size', codex_ct.c_size_t), ('pos', codex_ct.c_size_t)]


@codex_functools.lru_cache(maxsize=1)
def codex_zstd_lib():
    # Only the OS library or the Python distribution's own library is used.
    # Do not search a project directory for executable files or DLLs.
    path = 'libzstd.so.1'
    if os.name == 'nt':
        path = str(codex_Path(sys.base_prefix) / 'Library' / 'bin' / 'zstd.dll')
    z = codex_ct.CDLL(path)
    ptr = codex_ct.c_void_p
    buf = codex_ct.POINTER(codex_Buffer)
    for name, args, result in [
        ('ZSTD_createDStream', [], ptr), ('ZSTD_freeDStream', [ptr], codex_ct.c_size_t),
        ('ZSTD_initDStream', [ptr], codex_ct.c_size_t),
        ('ZSTD_decompressStream', [ptr, buf, buf], codex_ct.c_size_t),
        ('ZSTD_isError', [codex_ct.c_size_t], codex_ct.c_uint)
    ]:
        fn = getattr(z, name)
        fn.argtypes = args
        fn.restype = result
    return z


def codex_blocks(f):
    z = codex_zstd_lib()
    ctx = z.ZSTD_createDStream()
    if not ctx:
        raise MemoryError('zstd')
    try:
        if z.ZSTD_isError(z.ZSTD_initDStream(ctx)):
            raise ValueError('zstd init failed')
        size = 131072
        src, dst = codex_ct.create_string_buffer(size), codex_ct.create_string_buffer(size)
        last = 1
        while True:
            n = f.readinto(src)
            if not n:
                break
            inp = codex_Buffer(codex_ct.addressof(src), n, 0)
            while True:
                out = codex_Buffer(codex_ct.addressof(dst), size, 0)
                last = z.ZSTD_decompressStream(ctx, codex_ct.byref(out), codex_ct.byref(inp))
                if z.ZSTD_isError(last):
                    raise ValueError('invalid zstd frame')
                if out.pos:
                    yield dst.raw[:out.pos]
                # A full output buffer can leave decompressed data pending,
                # even after consuming the last byte of input.
                if inp.pos == n and (not last or out.pos < size):
                    break
        if last:
            raise ValueError('incomplete zstd frame')
    finally:
        z.ZSTD_freeDStream(ctx)


def codex_lines(file):
    with file.open('rb') as f:
        if file.suffix != '.zst':
            yield from f
            return
        try:
            import compression.zstd as codex_zstd
        except ImportError:
            codex_zstd = None
        if codex_zstd:
            with codex_zstd.open(f, 'rb') as z:
                yield from z
            return
        rest = bytearray()
        for block in codex_blocks(f):
            lines = block.split(b'\n')
            rest.extend(lines[0])
            if len(lines) == 1:
                continue
            yield bytes(rest) + b'\n'
            for line in lines[1:-1]:
                yield line + b'\n'
            rest = bytearray(lines[-1])
        if rest:
            yield bytes(rest)


def codex_raw(row):
    messages, events = [], []
    last_channel = None
    for raw in codex_lines(row['_file']):
        if row.get('_check') and not raw.endswith(b'\n'):
            raise ValueError('incomplete rollout')
        # Ignore non-chat rows (including base64 images and long tool output)
        # before decoding large JSON payloads.
        prefix = raw[:360]
        if not any(x in prefix for x in (b'"session_meta"', b'"response_item"', b'"event_msg"')):
            continue
        if b'"session_meta"' not in prefix and not any(x in prefix for x in
                 (b'"message"', b'"user_message"', b'"agent_message"', b'"thread_rolled_back"')):
            continue
        try:
            v = json.loads(raw)
        except (UnicodeError, ValueError):
            if row.get('_check'):
                raise
            continue
        if not isinstance(v, dict):
            continue
        p = v.get('payload')
        if not isinstance(p, dict):
            continue
        at = v.get('timestamp') or row['updated']
        typ = p.get('type')
        if v.get('type') == 'session_meta':
            if p.get('id') and p.get('id') != row['id']:
                if row.get('_check'):
                    raise ValueError('conversation identity changed')
                continue
            source = codex_source(p.get('source'), p.get('thread_source'))
            if source == 'internal':
                return []
            if source == 'subagent' or row.get('source') == 'codex':
                row['source'] = source
            if not row.get('path') and isinstance(p.get('cwd'), str):
                row['path'] = p['cwd']
        elif v.get('type') == 'response_item' and typ == 'message':
            role = p.get('role')
            if role in ('user', 'assistant'):
                count = len(messages)
                codex_add(messages, role, codex_text(p.get('content')), at, p.get('phase'))
                if len(messages) != count:
                    last_channel = messages
        elif v.get('type') == 'event_msg':
            if typ == 'thread_rolled_back':
                for group in (messages, events):
                    turns = [i for i, msg in enumerate(group) if msg['role'] == 'user']
                    n = p.get('num_turns')
                    if isinstance(n, int) and n > 0 and turns:
                        del group[turns[-min(n, len(turns))]:]
            elif typ in ('user_message', 'agent_message'):
                count = len(events)
                codex_add(events, 'user' if typ == 'user_message' else 'assistant', p.get('message'), at, p.get('phase'))
                if len(events) != count:
                    last_channel = events
    # The CLI can persist a new user event before its response_item. Never
    # return the previous final reply while the two channels disagree.
    if (row.get('_check') and last_channel is events and events and messages
            and events[-1]['role'] == 'user'
            and (messages[-1]['role'] != 'user' or messages[-1]['text'] != events[-1]['text'])):
        raise ValueError('incomplete Codex turn')
    # On old CLI releases both channels may contain identical messages. Prefer
    # the user-facing events when a role is absent from response_item entirely.
    roles = {m['role'] for m in messages}
    extra = [m for m in events if m['role'] not in roles]
    return sorted(messages + extra, key=lambda m: m['at']) if extra else messages


def codex_restore_drive_spelling(row):
    # Some Codex builds fold the WSL drive path in threads.cwd. Keep strict
    # path comparisons everywhere downstream. A case match alone is not
    # proof, even on a mounted Windows drive with per-directory case flags.
    indexed = row.get('path')
    file = row['_file']
    if not indexed or file.suffix != '.jsonl' or not re.match(r'^/mnt/[a-z]/', indexed):
        return
    try:
        with file.open('rb') as stream:
            line = stream.readline(1048576)
        if not line.endswith(b'\n'):
            return
        meta = json.loads(line)
        if not isinstance(meta, dict) or meta.get('type') != 'session_meta':
            return
        payload = meta.get('payload')
        if not isinstance(payload, dict) or payload.get('id') != row['id']:
            return
        cwd = payload.get('cwd')
        if (not isinstance(cwd, str) or cwd == indexed or len(cwd) > 2048
                or not re.match(r'^/mnt/[a-z]/', cwd) or '..' in cwd.split('/')
                or cwd.lower() != indexed.lower()):
            return
        if os.path.isdir(cwd) and os.path.samefile(indexed, cwd):
            row['path'] = cwd
    except (OSError, ValueError, RecursionError):
        pass


def codex_read(row, phases=False):
    messages = None
    # A matching byte offset cannot prove rollout identity or completeness.
    if not row.get('_check') and row.get('_db') and (row['_file'].suffix == '.zst' or row['_offset'] >= row['_size']):
        try:
            messages = codex_projection(row)
        except (ValueError, KeyError, TypeError, codex_sql.Error, OSError):
            pass
    if not messages:
        messages = codex_raw(row)
    codex_restore_drive_spelling(row)
    st = row.get('_check')
    if st:
        current = row['_file'].stat()
        if not os.path.samestat(st, current) or st.st_size != current.st_size or st.st_mtime_ns != current.st_mtime_ns:
            raise ValueError('rollout changed while reading')
    if not phases:
        for m in messages:
            m.pop('phase', None)
    if row.get('title', '').startswith('Codex · '):
        first = next((m['text'] for m in messages if m['role'] == 'user'), '')
        if first:
            row['title'] = first.splitlines()[0][:100]
    return messages
