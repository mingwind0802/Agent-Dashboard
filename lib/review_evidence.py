"""Read-only review snapshot. Invoked through an isolated Python stdin reader."""
import base64
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess

MAX_PATCH = 65536
MAX_FILE = 512 * 1024
MAX_ITEMS = 2048
PRIVATE = re.compile(
    r'(^|/)(?:\.env(?:[.\-_][^/]*)?|\.ssh|\.aws|\.gnupg|\.kube|\.npmrc|\.netrc|'
    r'\.pypirc|\.git-credentials|\.docker|\.codex|\.gemini|\.config|\.vscode|\.idea|'
    r'id_(?:rsa|ed25519|ecdsa)[^/]*|[^/]*(?:credentials?|secrets?|private[-_]?key|'
    r'api[-_]?keys?|passwords?|auth[-_]?tokens?)[^/]*|data|logs?|'
    r'[^/]*\.(?:p12|pfx|pem|key|crt|cer|jks|keystore|sqlite[0-9]*|db|log|kdbx|ovpn))(?:/|$)',
    re.I,
)


class Blocked(Exception):
    pass


def check(condition, code='read'):
    if not condition:
        raise Blocked(code)


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(',', ':')).encode()).hexdigest()


def git(*args, data=None):
    # No checkout, external diff, textconv, clean filters, hooks or lazy fetch.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith('GIT_')}
    env.update(GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0', GIT_CONFIG_GLOBAL=os.devnull,
               GIT_CONFIG_NOSYSTEM='1', GIT_NO_REPLACE_OBJECTS='1', GIT_NO_LAZY_FETCH='1',
               GIT_ALLOW_PROTOCOL='', LC_ALL='C')
    binary = 'git' if os.name == 'nt' else '/usr/bin/git'
    proc = subprocess.run([binary, '--no-pager', '-c', 'core.fsmonitor=false',
                           '-c', 'core.hooksPath=' + os.devnull, '-c', 'core.untrackedCache=false',
                           '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true',
                           '-c', 'core.checkStat=default', *args],
                          env=env, input=data, stdin=subprocess.DEVNULL if data is None else None, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=9)
    check(proc.returncode == 0, 'history')
    check(len(proc.stdout) <= 8 * 1024 * 1024, 'size')
    return proc.stdout


def names(*args):
    raw = git(*args, '-z', '--', '.')
    check(not raw or raw.endswith(b'\0'))
    return raw.decode('utf-8').split('\0')[:-1]


def tree(rev):
    result = {}
    for entry in names('ls-tree', '-r', rev):
        fields, name = entry.split('\t', 1)
        mode, kind, oid = fields.split(' ')
        check(kind == 'blob' and mode in ('100644', '100755'), 'path')
        result[name] = (mode, oid)
    return result


def manifest(root, baseline):
    is_git = any(os.path.lexists(folder / '.git') for folder in (root, *root.parents))
    kind = 'git' if is_git else 'directory'
    if baseline:
        check(baseline['kind'] == kind, 'history')
    st = root.stat()
    identity = [str(root), st.st_dev, st.st_ino]
    head, current, original, index, ignored = '', {}, {}, {}, set()
    if is_git:
        head = git('rev-parse', '--verify', 'HEAD').strip().decode('ascii')
        check(re.fullmatch(r'[a-f0-9]{40}(?:[a-f0-9]{24})?', head), 'history')
        identity.extend([git('rev-parse', '--show-toplevel').decode(),
                         git('rev-parse', '--abbrev-ref', 'HEAD').decode()])
        current = original = tree(head)
        if baseline and head != baseline['head']:
            start = baseline['head']
            git('merge-base', '--is-ancestor', start, head)
            check(not git('rev-list', '-1', '--merges', start + '..' + head), 'history')
            original = tree(start)
        for entry in names('ls-files', '--stage', '-v'):
            # Lowercase and S entries can conceal changes from diff-files.
            check(entry.startswith('H '), 'index')
            fields, name = entry[2:].split('\t', 1)
            mode, oid, stage = fields.split(' ')
            check(stage == '0', 'index')
            check(mode in ('100644', '100755'), 'path')
            index[name] = (mode, oid)
        paths = set(original) | set(current) | set(index)
        paths.update(names('ls-files', '--others', '--exclude-standard'))
        check(len(paths) <= 50000, 'size')
        # A stat comparison can ask Git to re-hash a racy index entry. When
        # a conversion driver is configured, use only our bounded raw reader.
        config = git('config', '--list', '--name-only', '-z').split(b'\0')
        has_filters = any(key.lower().startswith(b'filter.') for key in config)
        if not has_filters:
            changed = set(names('diff-files', '--name-only', '--relative', '--no-ext-diff',
                                '--no-textconv', '--no-renames', '--ignore-submodules=all'))
            # Keep every untracked, removed, staged and committed path. Also
            # recheck pre-existing dirt against its original fingerprint.
            prior = {k for k, _, n in baseline['existing'] if n != -2} if baseline else set()
            paths = {p for p in paths if p in changed or p not in index
                     or index[p] != current.get(p) or current.get(p) != original.get(p)
                     or (prior and digest(p) in prior)}
        if not baseline:
            ignored = {digest(p.rstrip('/')) for p in names(
                'ls-files', '--others', '--ignored', '--exclude-standard', '--directory')}
    else:
        paths = set()
        def failed(_):
            raise Blocked('read')
        for folder, dirs, files in os.walk(root, onerror=failed):
            for dirname in dirs:
                path = Path(folder) / dirname
                check(dirname != '.git' and not path.is_symlink(), 'path')
            for filename in files:
                check(filename != '.git', 'path')
                paths.add((Path(folder) / filename).relative_to(root).as_posix())
            check(len(paths) <= MAX_ITEMS, 'size')
    check(len(paths) <= 50000 and len(ignored) <= MAX_ITEMS, 'size')
    return kind, digest(identity), head, current, original, index, ignored, paths


def read_file(name):
    parts = name.split('/')
    check(not re.search(r'[\\\x00-\x1f\x7f]', name) and
          not any(p in ('', '.', '..', '.git') for p in parts), 'path')
    path = Path(name)
    check(not any(p.is_symlink() for p in path.parents), 'path')
    try:
        st = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return None, b''
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'path')
    if PRIVATE.search(name):
        # A pre-existing private file is never copied into memory or a patch.
        return 'private:' + digest([st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino]), b''
    check(st.st_size <= 32 * 1024 * 1024, 'size')
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) |
                 getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_BINARY', 0))
    with os.fdopen(fd, 'rb') as stream:
        check(os.path.samestat(st, os.fstat(fd)), 'race')
        raw = stream.read(st.st_size + 1)
        check(len(raw) == st.st_size and os.fstat(fd).st_mtime_ns == st.st_mtime_ns, 'race')
    return ('100755' if st.st_mode & 0o111 else '100644'), raw


def blob_id(raw, head):
    algorithm = hashlib.sha1 if len(head) == 40 else hashlib.sha256
    return algorithm(b'blob %d\0' % len(raw) + raw).hexdigest()


def base_bytes(entry):
    if not entry:
        return b''
    oid = entry[1]
    check(int(git('cat-file', '-s', oid)) <= MAX_FILE, 'size')
    raw = git('cat-file', 'blob', oid)
    check(blob_id(raw, oid) == oid, 'history')
    return raw


def line_endings(paths):
    # check-attr reads declarations only. Never ask Git to clean a worktree
    # file, since that could execute an arbitrary repository filter.
    auto = git('config', '--default', 'false', '--get', 'core.autocrlf').strip().lower()
    attrs = ('text', 'eol', 'crlf', 'filter', 'ident', 'working-tree-encoding')
    data = b''.join(name.encode('utf-8') + b'\0' for name in paths)
    rows = git('check-attr', '-z', '--stdin', *attrs, data=data).decode('utf-8').split('\0')
    check(rows.pop() == '' and len(rows) == 3 * len(paths) * len(attrs), 'history')
    by_path = {}
    for i in range(0, len(rows), 3):
        name, key, value = rows[i:i+3]
        by_path.setdefault(name, {})[key] = value
    return auto in (b'true', b'input', b'yes', b'on', b'1'), by_path


def git_content(raw, name, staged, settings):
    auto, by_path = settings
    attr = by_path[name]
    if any(attr[k] not in ('unspecified', 'unset') for k in ('filter', 'ident', 'working-tree-encoding')):
        return raw
    text = attr['text'] if attr['text'] != 'unspecified' else attr['crlf']
    if text == 'unset':
        return raw
    explicit = text in ('set', 'input') or (text == 'unspecified' and attr['eol'] in ('crlf', 'lf'))
    if not explicit:
        if text != 'auto' and not (text == 'unspecified' and auto):
            return raw
        # Automatic conversion preserves files already indexed with CRLF.
        if staged and b'\r\n' in base_bytes(staged):
            return raw
    return raw.replace(b'\r\n', b'\n')


def text_lines(raw):
    check(len(raw) <= MAX_FILE, 'size')
    check(not re.search(rb'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)', raw), 'binary')
    try:
        text = raw.decode('utf-8')
    except UnicodeError:
        raise Blocked('binary')
    check(not text.startswith('version https://git-lfs.github.com/spec/'), 'binary')
    lines = text.split('\n')
    return [line + '\n' for line in lines[:-1]] + ([lines[-1]] if lines[-1] else [])


def patch(name, before_mode, before, after_mode, after):
    check(not PRIVATE.search(name), 'path')
    a = 'a/' + name
    b = 'b/' + name
    yield 'diff --git ' + a + ' ' + b + '\n'
    if not before_mode:
        yield 'new file mode ' + after_mode + '\n'
    elif not after_mode:
        yield 'deleted file mode ' + before_mode + '\n'
    elif before_mode != after_mode:
        yield 'old mode ' + before_mode + '\nnew mode ' + after_mode + '\n'
    for line in difflib.unified_diff(text_lines(before), text_lines(after),
                                    a if before_mode else '/dev/null',
                                    b if after_mode else '/dev/null'):
        yield line if line.endswith('\n') else line + '\n\\ No newline at end of file\n'


def take(root, baseline, emit):
    kind, identity, head, current, original, index, ignored, paths = manifest(root, baseline)
    trust_mode = not head or git('config', '--bool', '--default', 'true', '--get',
                                 'core.filemode').strip() == b'true'
    excluded = {}
    if baseline:
        check(identity == baseline['identity'], 'history')
        for key, fingerprint, length in baseline['existing']:
            if length == -2:
                ignored.add(key)
            else:
                excluded[key] = (fingerprint, length)
    existing = [[key, key, -2] for key in sorted(ignored)] if not baseline else []
    files, chunks = [], []
    size = scanned = 0
    stamps = []
    endings = None
    for name in sorted(paths):
        mode, raw = read_file(name)
        scanned += len(raw)
        check(scanned <= 384 * 1024 * 1024, 'size')
        key = digest(name)
        staged = index.get(name)
        tip = current.get(name)
        # WSL on NTFS can report every ordinary file as executable.
        if not trust_mode and mode in ('100644', '100755'):
            mode = (staged or tip)[0] if staged or tip else '100644'
        disk = (mode, blob_id(raw, head)) if mode else None
        snapshot = digest([tip, staged, disk])
        if (head and mode and disk != staged and b'\r\n' in raw and
                b'\0' not in raw and not re.search(rb'\r(?!\n)', raw)):
            if endings is None:
                endings = line_endings(paths)
            logical = git_content(raw, name, staged, endings)
            if logical != raw:
                raw = logical
                disk = (mode, blob_id(raw, head))
                # Bind both physical and normalized bytes for the two reads.
                snapshot = digest([snapshot, disk])
        stamps.append([key, snapshot])
        if not baseline:
            if disk != tip or staged != tip:
                # No names or file contents leave the baseline reader. A plain
                # directory can recover the original bytes of an append only
                # when the complete old prefix still matches its fingerprint.
                existing.append([key, snapshot, len(raw) if not head else -1])
                check(len(existing) <= MAX_ITEMS, 'size')
            continue
        if key in excluded:
            old, length = excluded.pop(key)
            if old == snapshot:
                continue
            check(not PRIVATE.search(name), 'path')
            check(not head and mode and 0 <= length < len(raw), 'dirty')
            prefix = raw[:length]
            check(digest([None, None, (mode, blob_id(prefix, ''))]) == old, 'dirty')
            previous_mode, previous = mode, prefix
        else:
            if ignored:
                check(not any(digest(p.as_posix()) in ignored for p in (Path(name), *Path(name).parents)), 'dirty')
            check(staged == tip or staged == disk, 'index')
            prior = original.get(name)
            if disk == prior:
                continue
            check(not PRIVATE.search(name), 'path')
            previous_mode = prior[0] if prior else None
            previous = base_bytes(prior) if emit else b''
        files.append(name)
        check(len(files) <= 40, 'size')
        if emit:
            for line in patch(name, previous_mode, previous, mode, raw):
                size += len(line.encode('utf-8'))
                check(size <= MAX_PATCH, 'size')
                chunks.append(line)
    check(not excluded, 'dirty')
    result = dict(kind=kind, identity=identity, head=head)
    if baseline:
        result.update(files=files, diff=''.join(chunks))
    else:
        result['existing'] = existing
    return digest([identity, head, stamps, sorted(ignored)]), result


def main(payload):
    try:
        request = json.loads(base64.b64decode(payload))
        root = Path(request['path']).absolute()
        check(root.is_dir() and root.resolve() == root and root.parent != root, 'target')
        os.chdir(root)
        first, result = take(root, request['baseline'], True)
        second, _ = take(root, request['baseline'], False)
        check(first == second, 'race')
    except Blocked as e:
        result = {'error': str(e)}
    except Exception:
        result = {'error': 'read'}
    print('__AD_REVIEW__' + json.dumps(result, ensure_ascii=True, separators=(',', ':')))
