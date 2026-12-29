// Restricted bridge for Agent Deck v1.16.48. No general command, shell input,
// raw keystrokes, approval or restart endpoint is exposed to the coordinator.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { checkCodex, codexPane, codexReview } from './deck-codex.mjs'
import { codexWorkerEnvironment } from './worker-quota.mjs'

const aliasPattern = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const tools = new Set(['codex', 'antigravity', 'opencode'])
const marker = '__DECK_DISPATCH_RESULT__'
const systemDir = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
// Agent Deck 1.16.48 rewrites "-c agy -a" into "{command} -a". A configured
// command can already contain flags, but this launcher's account selector
// must come FIRST. A fixed wrapper keeps the native Antigravity composer
// gate and never interpolates a task, title, project path or account name.
// Opaque wrappers only support new launches and live follow-ups, not restart.
const alternateWrapper =
  'unset ANTIGRAVITY_DATA_DIR AGY_LAUNCHER_HOME; exec "$HOME/.local/bin/agy" -a --no-server'
const agyUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function agyResumeWrapper(uuid, account) {
  if (typeof uuid !== 'string' || !agyUuid.test(uuid) || !['default', 'alternate'].includes(account)) {
    throw new Error('需要明确的 AGY 会话 UUID 和目标账号。')
  }
  // Check again inside the new pane, immediately before exec. This also
  // protects a later manual start of a stale Deck entry. No task text here.
  return (
    'exec 8<"$HOME/.gemini/antigravity-cli/presence/' +
    uuid +
    '.lock" || exit 74; ' +
    'flock -xn 8 || exit 75; exec 8<&-; unset ANTIGRAVITY_DATA_DIR AGY_LAUNCHER_HOME; ' +
    'exec "$HOME/.local/bin/agy"' +
    (account === 'alternate' ? ' -a' : '') +
    ' --no-server --conversation ' +
    uuid
  )
}

function pinnedAgy(raw) {
  if (!['agy', 'antigravity'].includes(raw?.tool) || typeof raw.wrapper !== 'string') return
  const uuid = raw.wrapper.split(' ').at(-1)
  if (!agyUuid.test(uuid)) return
  for (const account of ['alternate', 'default']) {
    if (raw.wrapper === agyResumeWrapper(uuid, account)) return { uuid, account }
  }
}

function agyError(code) {
  const messages = {
    AGY_ACTIVE: '原 AGY 会话仍在使用或正在切换。请先在原窗口正常退出，系统不会打断任务。',
    AGY_NOT_SHARED: '无法核实两个 AGY 账号共享同一份会话和锁文件，已停止切换。',
    AGY_RESUME_UNVERIFIED: '未核实新窗口持有原 AGY 会话。请检查窗口，勿重复启动或投递。',
  }
  if (!Object.hasOwn(messages, code)) code = 'AGY_RESUME_UNVERIFIED'
  return Object.assign(new Error(messages[code]), { code })
}

// Read host labels only. Never resolve Includes, evaluate Match exec, expand
// wildcards or load identity files. OpenSSH handles the actual connection.
export async function sshAliases(file = join(homedir(), '.ssh', 'config')) {
  let source
  try {
    source = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new Error('无法读取 SSH 配置中的主机别名。')
  }
  const unique = new Map()
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*Host(?:\s*=\s*|\s+)([^#]+)/i)
    if (!match) continue
    for (const token of match[1].match(/"[^"]*"|'[^']*'|[^\s]+/g) || []) {
      const alias = token.replace(/^(['"])(.*)\1$/, '$2')
      const key = alias.toLowerCase()
      if (aliasPattern.test(alias) && !unique.has(key)) unique.set(key, alias)
    }
  }
  return [...unique.values()]
}

function checkedId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(id)) {
    throw new Error('需要有效的 Agent Deck 会话或投递 ID。')
  }
  return id
}

function checkedMessage(value) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value) > 262144 ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)
  ) {
    throw new Error('请提供有效的任务说明，长度不超过 256 KiB。')
  }
  return value
}

function checkProject(path, title) {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(path) ||
    path.split('/').includes('..')
  ) {
    throw new Error('请指定目标主机上的绝对项目路径。')
  }
  if (typeof title !== 'string' || !title.trim() || title.length > 240 || /[\x00-\x1f\x7f]/.test(title)) {
    throw new Error('请使用不超过 240 个字符的单行任务名。')
  }
}

function session(raw) {
  const id = checkedId(raw?.id ?? raw?.session_id)
  const pinned = pinnedAgy(raw)
  return {
    id,
    title: String(raw.title || id),
    ...(typeof raw.tmux_session === 'string' && raw.tmux_session && { tmuxName: raw.tmux_session }),
    path: String(raw.path || ''),
    tool: raw.tool === 'agy' ? 'antigravity' : String(raw.tool || 'unknown'),
    ...(raw.tool === 'codex' && typeof raw.model === 'string' && raw.model && { model: raw.model }),
    ...(raw.tool === 'codex' && typeof raw.effort === 'string' && raw.effort && { effort: raw.effort }),
    status: String(raw.status || 'unknown').toLowerCase(),
    ...(raw.substate && { substate: raw.substate }),
    ...(raw.created_at && { createdAt: raw.created_at }),
    ...(raw.done_status && { doneStatus: raw.done_status, doneSummary: raw.done_summary }),
    ...(raw.archived && { archived: true }),
    ...(raw.is_conductor && { conductor: true }),
    ...(['agy', 'antigravity'].includes(raw.tool) &&
      agyUuid.test(raw.antigravity_session_id) && {
        conversationId: raw.antigravity_session_id,
      }),
    ...(pinned && { agyAccount: pinned.account, pinnedConversationId: pinned.uuid }),
  }
}

// Upstream also echoes the full prompt, working transcript and process ID.
// Only delivery metadata is useful to the Windows host.
function receipt(raw) {
  const fields = [
    'send_id',
    'session_id',
    'state',
    'verdict',
    'delivery',
    'confirmation',
    'submitted',
    'settled',
    'success',
    'reason',
    'created_at',
    'updated_at',
    'idempotent_replay',
  ]
  if (!raw?.send_id) throw new Error('投递回执丢失，请先检查目标会话。')
  return Object.fromEntries(fields.filter((key) => key in raw).map((key) => [key, raw[key]]))
}

// This script is constant, including the executable choices. Windows and WSL
// pass a real argv. SSH needs one more POSIX quoting layer for its login shell.
const bootstrapSetup = `
export AGENTDECK_SKIP_UPDATE_CHECK=1
export DO_NOT_TRACK=1
export PATH="$HOME/.local/share/agent-deck-dispatch/bin:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.opencode/bin:$HOME/.antigravity/bin:$PATH"
unset AGENTDECK_INSTANCE_ID AGENT_DECK_SESSION_ID
deck=agent-deck
if [ -n "$1" ]; then
  deck=$(wslpath -u "$1") || exit 2
  export PATH="$(dirname "$deck"):$PATH"
fi
shift
printf '\\n__DECK_DISPATCH_RESULT__\\n'
if ! command -v "$deck" >/dev/null; then echo '没有找到 agent-deck，请安装并检查该账号的 PATH。' >&2; exit 127; fi
if ! command -v tmux >/dev/null; then echo '目标环境缺少 tmux。' >&2; exit 127; fi
check_project() {
  if [ ! -d "$1" ] || [ ! -x "$1" ]; then echo '项目目录不存在或当前账号无法进入。请核实项目的 Linux 绝对路径。' >&2; exit 3; fi
}
supports_agy_alternate() {
  local launcher="$HOME/.local/bin/agy"
  [ -d "$HOME/.local/share/agy-account-a/home" ] &&
    [ -f "$launcher" ] && [ ! -L "$launcher" ] && [ -x "$launcher" ] &&
    [ "$(wc -c < "$launcher")" -lt 65536 ] &&
    grep -Fq 'AGY_LAUNCHER_HOME' "$launcher" &&
    grep -Eq '^[[:space:]]*if[[:space:]].*[$][{]?1[^=]*=+[^[:alnum:]]*-a([^[:alnum:]_-]|$)' "$launcher" &&
    grep -Eq '^[[:space:]]*shift([[:space:];]|$)' "$launcher" &&
    grep -Eq '^[[:space:]]*export[[:space:]]+HOME=.*[.]local/share/agy-account-a/home' "$launcher"
}
if [ "$3" = launch ]; then
  check_project "$4"
  # Recheck on this same host immediately before launch, even after a probe.
  if [ "$6" = codex ] && [ "$7" = --model ]; then
    if ! command -v python3 >/dev/null || ! command -v codex >/dev/null ||
        ! "$deck" version --json </dev/null | grep -Eq '"version"[[:space:]]*:[[:space:]]*"v?1[.]16[.]48"'; then
      echo '目标主机缺少 Codex、Python 3 或 Agent Deck 1.16.48，未派发指定模型的任务。' >&2
      exit 5
    fi
    unset AGENTDECK_ACCOUNT
    export CODEX_HOME="$HOME/.codex"
  elif [ "$7" = --wrapper ]; then
    if ! supports_agy_alternate || ! "$deck" version --json </dev/null | grep -Eq '"version"[[:space:]]*:[[:space:]]*"v?1[.]16[.]48"'; then
      echo '目标主机缺少已验证的 agy -a 启动脚本或 Agent Deck 1.16.48，未派发账号切换任务。' >&2
      exit 4
    fi
  fi
fi
if [ "$1" = version ]; then
  if [ -n "$3" ]; then check_project "$3"; set -- version --json; fi
  for tool in codex agy opencode; do
    executable=$(command -v "$tool") || continue
    if [ "$tool" = codex ]; then
      case "$executable" in /mnt/[a-zA-Z]/*) continue;; /*) ;; *) continue;; esac
    fi
    printf 'tool:%s\\n' "$tool"
  done
  if supports_agy_alternate; then printf 'capability:agy-alternate\\n'; fi
fi
`.trim()
const bootstrap = bootstrapSetup + '\nexec "$deck" "$@"'

const quoted = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
// Fail before launching a pane if the local proxy file is present but
// untrusted. Re-read inside tmux too, since that daemon can outlive a login.
const codexLaunchBootstrap =
  bootstrapSetup +
  '\nif ! python3 -I -S -c ' +
  quoted(codexWorkerEnvironment + '\nif not codex: raise SystemExit(32)') +
  ' </dev/null; then echo "请核实目标机的 Linux Codex 程序和调度台代理配置，未派发。" >&2; exit 5; fi\n' +
  'exec "$deck" "$@"'
const codexWrapper = 'python3 -I -S -c ' + quoted(codexPane) + ' {command}'
const reviewCommand = 'exec python3 -I -S -c ' + quoted(codexReview) + ' "$2" "$3" "$4"'

// Only resume and follow-up delivery to a pinned AGY session use this
// guard. The source is fixed, argv is escaped by transport, stdin remains
// dedicated to Agent Deck's --message-file - when delivering a follow-up.
const agyGuard = String.raw`
# AGY and both profiles must agree on the existing conversation and inode.
# Treat .db as opaque. Never read user settings, account files or chat text.
import fcntl, json, os, re, stat, subprocess, sys, time
from pathlib import Path

deck, *args, uid = sys.argv[1:]
home = Path.home()
main = home / '.gemini/antigravity-cli'
alternate = home / '.local/share/agy-account-a/home/.gemini/antigravity-cli'
presence = main / 'presence' / (uid + '.lock')

def refuse(reason='AGY_RESUME_UNVERIFIED'):
    print(json.dumps(dict(success=False, code=reason)))
    raise SystemExit(0)

def query(command, timeout=6):
    return subprocess.check_output(command, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)

def shared():
    for item in [presence, main/'conversations'/(uid+'.db')]:
        other = alternate / item.relative_to(main)
        meta = item.lstat()
        if (meta.st_uid != os.geteuid() or not stat.S_ISREG(meta.st_mode)
                or other.is_symlink() or not item.samefile(other)):
            return False
    return True

def active_owner(meta):
    # A stale .lock file, a PID written into one, or an AGY command name
    # alone is insufficient. Require the kernel's exclusive lock owner.
    key = os.major(meta.st_dev), os.minor(meta.st_dev), meta.st_ino
    for line in Path('/proc/locks').read_text().splitlines():
        parts = line.split()
        if parts[1:4] != ['FLOCK', 'ADVISORY', 'WRITE']:
            continue
        major, minor, inode = parts[5].split(':')
        if (int(major,16), int(minor,16), int(inode)) == key:
            return int(parts[4])
    return None

def bound(sid, wrapper, meta, path):
    try:
        return check_binding(sid, wrapper, meta, path)
    except (FileNotFoundError, ProcessLookupError):
        # The temporary lock holder may exit between /proc reads. Only
        # launch polls again; a send still requires a verified live owner.
        return False

def check_binding(sid, wrapper, meta, path):
    owner = active_owner(meta)
    if not owner:
        return False
    proc = Path('/proc') / str(owner)
    if proc.stat().st_uid != os.geteuid() or (proc/'comm').read_text().strip() not in ('agy','antigravity','antigravity-cli'):
        return False
    row = json.loads(query([deck,'-p','default','session','show',sid,'--json']))
    if (row.get('id') != sid or row.get('archived') or row.get('is_conductor')
            or row.get('tool') not in ('antigravity','agy') or row.get('wrapper') != wrapper
            or row.get('path') != os.path.normpath(path)
            or row.get('antigravity_session_id') not in (None,'',uid)):
        return False
    socket, name = row.get('tmux_socket_name',''), row.get('tmux_session','')
    if not name or any(re.search(r'[\x00-\x1f/]', part) for part in (socket,name)):
        return False
    tmux = ['tmux'] + (['-L',socket] if socket else [])
    lines = query(tmux+['list-panes','-s','-t','='+name,'-F','#{pane_pid}:#{pane_dead}']).decode().splitlines()
    if len(lines) != 1 or not re.fullmatch(r'\d+:0', lines[0]):
        return False
    leader = int(lines[0].split(':')[0])
    fields = (proc/'stat').read_text().rsplit(')',1)[1].split()
    return (fields[0] not in ('T','t','Z','X') and fields[2] == fields[5] and int(fields[5]) > 0
            and int(fields[3]) == os.getsid(leader) and os.path.samestat(meta,presence.stat())
            and active_owner(meta) == owner)

def run():
    if not re.fullmatch('[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',uid):
        refuse()
    launching = args[2] == 'launch'
    try:
        if not shared():
            refuse('AGY_NOT_SHARED')
        fd = os.open(presence, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        refuse('AGY_NOT_SHARED')
    meta = os.fstat(fd)
    if not launching:
        # Require exactly the same pinned wrapper as session show returned.
        wrapper = args.pop()
        path = args.pop()
        if args[2:4] != ['session','send'] or not bound(args[4],wrapper,meta,path):
            refuse()
        os.execvp(deck,[deck]+args)
    # Serialize the complete check/start/verify interval across independent
    # SSH clients. No lock file is created, replaced or removed.
    scope = main/'brain'/uid
    reservation = os.open(scope if scope.is_dir() else presence.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(reservation,fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        refuse('AGY_ACTIVE')
    fcntl.flock(fd,fcntl.LOCK_UN)
    wrapper = args[args.index('--wrapper')+1]
    if not wrapper.endswith(' --conversation '+uid) or '--message-file' in args:
        refuse()
    # Launch without a prompt. If sign-in, trust, quota or a racing external
    # launcher intervenes, no task or keystroke will reach any terminal.
    raw = json.loads(query([deck]+args, timeout=40))
    sid = raw.get('id','')
    if (not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,159}',sid)
            or raw.get('wrapper') != wrapper or raw.get('tool') not in ('antigravity','agy')):
        refuse()
    deadline = time.monotonic()+18
    while time.monotonic()<deadline:
        if bound(sid,wrapper,meta,args[3]):
            print(json.dumps(dict(id=sid,tool='antigravity',status=raw.get('status','unknown'),
                                  wrapper=wrapper,antigravity_session_id=uid,verified=True)))
            return
        time.sleep(.4)
    refuse()

try:
    run()
except Exception:
    refuse()
`.trim()

const guardedBootstrap =
  bootstrapSetup +
  '\ncommand -v flock >/dev/null || exit 4\nexec python3 -I -S -c ' +
  quoted(agyGuard) +
  ' "$deck" "$@"'

function transport(host, binary, args, script = bootstrap) {
  if (host?.kind === 'wsl') {
    if (binary && (!win32.isAbsolute(binary) || /[\x00-\x1f]/.test(binary))) {
      throw new Error('需要指向 Linux 版 Agent Deck 的绝对路径。')
    }
    return [
      win32.join(systemDir, 'wsl.exe'),
      ['-d', 'Ubuntu', '--exec', 'bash', '-lc', script, 'agent-deck', binary || '', ...args],
    ]
  }
  if (
    host?.kind !== 'ssh' ||
    typeof host.alias !== 'string' ||
    host.alias.length > 255 ||
    !aliasPattern.test(host.alias)
  ) {
    throw new Error('请选择一个有效 SSH 别名或 user@host。')
  }
  const argv = [script, 'agent-deck', '', ...args]
  return [
    win32.join(systemDir, 'OpenSSH', 'ssh.exe'),
    [
      '-T',
      '-a',
      '-x',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=9',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RemoteCommand=none',
      '--',
      host.alias,
      'exec bash -lc ' + argv.map(quoted).join(' '),
    ],
  ]
}

// These two read-only CLI queries share the strict SSH transport. Account
// names, model names and request bodies never appear in shell commands.
export function powerlineCommand(host) {
  if (host?.kind !== 'ssh') throw Error('无效的额度来源')
  const reader = String.raw`import os,stat,json,time,pathlib
p=pathlib.Path.home()/'.local/share/agent-deck-dispatch/powerline'
out={}
if p.is_dir() and not p.is_symlink() and p.stat().st_uid==os.getuid() and p.stat().st_mode&0o077==0:
    for name in ('default','alternate'):
        try:
            f=p/(name+'.json')
            s=f.lstat()
            if s.st_uid!=os.getuid() or not stat.S_ISREG(s.st_mode) or s.st_mode&0o077 or s.st_size>4096: continue
            data=json.loads(f.read_bytes())
            age=round(time.time()*1000)-data['at']
            if age < -5000 or age>180000: continue
            buckets={}
            for key in ('gemini-5h','gemini-weekly','3p-5h','3p-weekly'):
                record=data['buckets'].get(key,{})
                pct=record.get('remaining_fraction')
                if type(pct) not in (float,int) or not 0<=pct<=1:continue
                buckets[key]={'remaining_fraction':pct}
                when=record.get('reset_time')
                if isinstance(when,str) and len(when)<=32 and when.endswith('Z'):
                    buckets[key]['reset_time']=when
            if buckets:out[name]={'age':max(age,0),'buckets':buckets}
        except (OSError,ValueError,TypeError,KeyError,AttributeError):pass
print(json.dumps(out))`
  return transport(host, '', [], 'exec python3 -I -S -c ' + quoted(reader))
}

export function remoteAgyUsage(host, account, operation) {
  if (
    host?.kind !== 'ssh' ||
    !['default', 'alternate'].includes(account) ||
    !['login', 'usage'].includes(operation)
  )
    throw Error('无效的额度查询')
  const script =
    'unset ANTIGRAVITY_DATA_DIR AGY_LAUNCHER_HOME; exec "$HOME/.local/bin/agy" ' +
    (account === 'alternate' ? '-a ' : '') +
    '--no-server ' +
    (operation === 'login' ? 'login --status' : 'usage --json')
  return transport(host, '', [], script)
}

function runProcess(file, args, { input, timeout, signal }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout,
        signal,
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          // Node's default error includes the whole command. Avoid exposing it.
          const short = new Error('Agent Deck 进程失败')
          Object.assign(short, { stdout, stderr, code: error.code, killed: error.killed })
          reject(short)
        } else resolve({ stdout, stderr })
      },
    )
    // Fast exits (e.g. SSH rejection) may close the pipe before a prompt is
    // consumed. Report the command's actual exit status via its callback.
    child.stdin.on('error', () => {})
    child.stdin.end(input, 'utf8')
  })
}

function payload(stdout) {
  const body = String(stdout || '').replaceAll('\r\n', '\n')
  const start = body.indexOf(marker + '\n')
  return (start === -1 ? body : body.slice(start + marker.length + 1)).trim()
}

function failure(error, host) {
  if (error.code === 'ENOENT')
    return new Error(host.kind === 'wsl' ? '请先安装 WSL Ubuntu。' : '请先安装 Windows OpenSSH 客户端。')
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return new Error('Agent Deck 输出超过 8 MiB，请缩小会话范围。')
  if (error.killed) return new Error('Agent Deck 请求超时。派单结果可能未知，请先检查会话，避免重复提交。')
  let message
  try {
    message = JSON.parse(payload(error.stdout)).error
  } catch {}
  message ||= error.stderr || error.message || 'Agent Deck 调用失败'
  if (/host key verification failed/i.test(message))
    return new Error('无法验证 SSH 主机指纹，请先在本机核实并建立可信连接。')
  if (/Permission denied .*publickey/i.test(message))
    return new Error('SSH 登录失败，请检查该别名的密钥及 ssh-agent。')
  return new Error(stripVTControlCharacters(String(message)).trim().slice(-600))
}

export class Deck {
  #binary
  #run
  constructor({ binary, run = runProcess } = {}) {
    this.#binary = binary
    this.#run = run
  }

  async #call(host, args, { input = '', timeout = 25000, probe = false, guard = null, pinned = false } = {}) {
    const command = probe
      ? ['version', '--json', ...(host.path ? [host.path] : [])]
      : ['-p', 'default', ...args, '--json']
    if (guard) {
      if (guard.account) command.push(guard.path, agyResumeWrapper(guard.uuid, guard.account))
      command.push(guard.uuid)
    }
    const script = guard ? guardedBootstrap : pinned ? codexLaunchBootstrap : bootstrap
    const [file, argv] = transport(host, this.#binary, command, script)
    let result
    try {
      result = await this.#run(file, argv, { input, timeout })
    } catch (error) {
      throw failure(error, host)
    }
    let body = payload(result.stdout ?? result)
    const available = []
    let agyAlternate = false
    if (probe) {
      agyAlternate = /^capability:agy-alternate\n/m.test(body)
      body = body.replace(/^capability:agy-alternate\n/gm, '')
      body = body.replace(/^tool:(codex|agy|opencode)\n/gm, (_, name) => {
        available.push(name === 'agy' ? 'antigravity' : name)
        return ''
      })
    }
    let data
    try {
      data = JSON.parse(body)
    } catch {
      throw new Error('无法解析 Agent Deck JSON，请检查版本及登录环境。')
    }
    if (guard && data?.success === false && data.code?.startsWith?.('AGY_')) throw agyError(data.code)
    if (data?.success === false) throw new Error(data.error || 'Agent Deck 返回失败。')
    if (probe) {
      if (!data?.version) throw new Error('未检测到有效的 Agent Deck 版本。')
      return {
        version: data.version,
        tools: available,
        ...(agyAlternate && available.includes('antigravity') && /^v?1\.16\.48$/.test(data.version)
          ? { agyAlternate: true }
          : {}),
      }
    }
    return data
  }

  async probe(host) {
    return this.#call(host, [], { probe: true })
  }

  async list(host) {
    const rows = await this.#call(host, ['list', '--no-archived'])
    if (!Array.isArray(rows)) throw new Error('Agent Deck 返回的会话列表格式错误。')
    return rows.filter((row) => !row.archived).map(session)
  }

  async launch(host, { title, tool, path, prompt, agyAccount = 'default', model, effort }) {
    if (tool === 'agy') tool = 'antigravity'
    if (!tools.has(tool)) throw new Error('只允许启动 Codex、Antigravity 或 OpenCode。')
    if (!['default', 'alternate'].includes(agyAccount)) throw new Error('无效的 AGY 账号选择。')
    const alternate = agyAccount === 'alternate'
    if (alternate && tool !== 'antigravity') throw new Error('只有 AGY 任务可以选择副账号。')
    const pinned = model !== undefined || effort !== undefined
    if (pinned && tool !== 'codex') throw new Error('只有 Codex 工作会话可以选择模型和推理强度。')
    if (pinned) checkCodex(model, effort)
    checkProject(path, title)
    const raw = await this.#call(
      host,
      [
        'launch',
        path,
        '-c',
        tool,
        ...(pinned ? ['--model', model, '--effort', effort, '--wrapper', codexWrapper] : []),
        ...(alternate ? ['--wrapper', alternateWrapper] : []),
        '--title=' + title,
        '--no-parent',
        '--message-file',
        '-',
      ],
      { input: checkedMessage(prompt), timeout: 100000, pinned },
    )
    if (alternate && (raw.wrapper !== alternateWrapper || !['agy', 'antigravity'].includes(raw.tool))) {
      throw new Error('Agent Deck 未确认 agy -a 启动参数。请先核对已创建的会话，避免重复派发。')
    }
    if (
      pinned &&
      (raw.tool !== 'codex' ||
        raw.wrapper !== codexWrapper ||
        raw.model !== model ||
        (raw.model_id != null && raw.model_id !== model) ||
        raw.effort !== effort)
    ) {
      throw new Error(
        'Agent Deck 未确认指定的 Codex 模型、推理强度或启动环境。请核对已有会话，避免重复派发。',
      )
    }
    return {
      ...session({ path, title, tool, ...raw }),
      ...(alternate && { agyAccount: 'alternate' }),
      warnings: raw.warnings || [],
      ...(raw.warning && { warning: raw.warning }),
      ...(raw.message_delivery && { messageConfirmed: false, messageDelivery: raw.message_delivery }),
    }
  }

  async review(host, { path, model, effort, prompt, signal }) {
    checkProject(path, 'review')
    checkCodex(model, effort)
    const input = checkedMessage(prompt)
    signal?.throwIfAborted()
    const [file, argv] = transport(host, '', [path, model, effort], reviewCommand)
    let result
    try {
      result = await this.#run(file, argv, { input, timeout: 195000, signal })
    } catch (error) {
      signal?.throwIfAborted()
      // The CLI's stdout and stderr may contain sensitive review material.
      if (error.code === 31) throw Error('目标项目目录不存在或当前账号无法进入。')
      if (error.code === 32) throw Error('目标环境未找到 Linux 版 Codex。')
      if (error.code === 33 || error.killed) throw Error('Codex 审查超时，未重试。')
      if (error.code === 35) throw Error('Codex 返回了工具步骤或不完整的审查结果。')
      if (error.code === 36) throw Error('目标机的调度台代理配置不可信，已暂停审查。')
      throw Error('Codex 审查失败，请检查目标环境的登录、网络、模型和 CLI 版本。')
    }
    signal?.throwIfAborted()
    try {
      const answer = JSON.parse(payload(result.stdout ?? result))
      if (typeof answer === 'string' && answer.trim()) return answer.trim()
    } catch {}
    throw Error('未收到有效的 Codex 审查结果。')
  }

  async resumeAgy(host, { conversationId, agyAccount, path, title }) {
    const wrapper = agyResumeWrapper(conversationId, agyAccount)
    title ??= 'AGY ' + conversationId.slice(0, 8)
    checkProject(path, title)
    const raw = await this.#call(
      host,
      ['launch', path, '-c', 'antigravity', '--wrapper', wrapper, '--title=' + title, '--no-parent'],
      { timeout: 85000, guard: { uuid: conversationId } },
    )
    if (
      raw?.verified !== true ||
      raw.wrapper !== wrapper ||
      raw.antigravity_session_id !== conversationId ||
      !['agy', 'antigravity'].includes(raw.tool)
    ) {
      throw agyError('AGY_RESUME_UNVERIFIED')
    }
    return session({ ...raw, title, path })
  }

  async show(host, id) {
    const row = session(await this.#call(host, ['session', 'show', checkedId(id)]))
    if (row.id !== id) throw new Error('目标会话 ID 不匹配。')
    return row
  }

  async output(host, id, { pane = false } = {}) {
    const row = await this.#call(host, ['session', 'output', checkedId(id), ...(pane ? ['--pane'] : [])])
    if (row.session_id !== id || typeof row.content !== 'string') throw new Error('无法核对目标会话输出。')
    return stripVTControlCharacters(row.content).replaceAll('\r\n', '\n')
  }

  async send(host, id, message, { idempotencyKey, conversationId, agyAccount, path } = {}) {
    const input = checkedMessage(message)
    if (
      conversationId !== undefined &&
      (typeof conversationId !== 'string' || !agyUuid.test(conversationId))
    ) {
      throw new Error('需要有效的 AGY 会话 UUID。')
    }
    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(idempotencyKey))
    ) {
      throw new Error('投递标识格式错误。')
    }
    const target = await this.show(host, id)
    if (
      !tools.has(target.tool) ||
      target.archived ||
      target.conductor ||
      target.title.startsWith('conductor-')
    ) {
      throw new Error('仅可向已确认的工作 Agent 会话发送消息。')
    }
    const args = ['session', 'send', id, '--message-file', '-', '--require-input-prompt']
    if (idempotencyKey) args.push('--idempotency-key', idempotencyKey)
    const uuid = target.pinnedConversationId
    if (
      (conversationId !== undefined && conversationId !== uuid) ||
      (agyAccount !== undefined && agyAccount !== target.agyAccount) ||
      (path !== undefined && path !== target.path)
    )
      throw agyError('AGY_RESUME_UNVERIFIED')
    if (uuid && target.conversationId && target.conversationId !== uuid)
      throw agyError('AGY_RESUME_UNVERIFIED')
    const guard = uuid ? { uuid, account: target.agyAccount, path: target.path } : null
    return receipt(await this.#call(host, args, { input, guard }))
  }

  async sendStatus(host, sendId) {
    return receipt(await this.#call(host, ['session', 'send-status', checkedId(sendId)]))
  }
}
