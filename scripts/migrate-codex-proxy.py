"""One-time Linux import. Run via python3 -I -S -B - [--apply] on the target.

No shell evaluation, network requests, account access or updates of existing
files. The default is a dry run. The proxy address never leaves this login.
"""

import os
import re
import stat
import sys


def owned_directory(parts, private=False):
    path = os.path.expanduser("~")
    for part in parts:
        path = os.path.join(path, part)
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError()
    if private and info.st_mode & 0o077:
        raise ValueError()
    return path


def source_proxy():
    try:
        folder = owned_directory((".gemini", "config", "skills", "delegate-codex", "scripts"))
        path = os.path.join(folder, "codex_exec.sh")
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or info.st_size >= 65536):
            raise ValueError()
        lines = source.read(65536).splitlines()
    choices = set()
    for line in lines:
        if not re.match(rb"\s*(?:export\s+)?https?_proxy=", line, re.I):
            continue
        match = re.fullmatch(
            rb"""\s*(?:export\s+)?https?_proxy=(["']?)(http://(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4}))\1\s*\\?\s*""",
            line, re.I)
        if not match or int(match[3]) > 65535:
            raise ValueError()
        choices.add(match[2].lower())
    if len(choices) > 1:
        raise ValueError()
    return next(iter(choices), None)


def migrate(apply):
    parent = owned_directory((".local", "share", "agent-deck-dispatch"), private=True)
    path = os.path.join(parent, "codex-proxy")
    if os.path.lexists(path):
        return "kept-existing"
    address = source_proxy()
    if not address:
        return "no-source"
    if not apply:
        return "ready"
    # Exclusive creation also protects against concurrent imports and symlinks.
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        return "kept-existing"
    with os.fdopen(fd, "wb") as dest:
        dest.write(address + b"\n")
        dest.flush()
        os.fsync(fd)
    return "imported"


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--apply"]):
        sys.exit("usage: migrate-codex-proxy.py [--apply]")
    try:
        print(migrate("--apply" in sys.argv))
    except (OSError, ValueError):
        sys.exit("unverified source or unsafe destination; check configuration")
