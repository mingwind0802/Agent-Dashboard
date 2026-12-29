// Foreign PTYs have no Agent Deck send channel. This module intentionally
// exposes only list, show and output. tmux snapshots are read on demand.
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const inspector = String.raw`
# Linux only. Never open a PTY, attach a debugger or consume terminal input.
import os, re, sys, stat, json, subprocess, datetime

PROCS = '/proc'
UID = os.getuid()
AGENTS = {'agy': 'antigravity', 'antigravity': 'antigravity', 'antigravity-cli': 'antigravity',
          'opencode': 'opencode', 'codex': 'codex'}
SHELLS = ('sh','bash','zsh','fish','dash','ksh','tcsh','nu','xonsh','pwsh')

def proc(pid):
    path = os.path.join(PROCS, str(pid))
    try:
        if os.stat(path).st_uid != UID:
            return
        with open(path + '/stat', 'rb') as fh:
            data = fh.read(4096)
        # Linux comm can contain ')' or spaces. Do not parse it as argv.
        cut = data.rindex(b')')
        cmd = data[data.index(b'(')+1:cut].decode('utf8','replace')
        rest = data[cut+2:].split()
        ppid, group, sid, dev, fg = map(int, rest[1:6])
        if rest[0] in (b'Z', b'X'):
            return
        return dict(pid=pid, ppid=ppid, sid=sid, group=group, fg=fg, cmd=cmd,
                    dev=dev, ticks=int(rest[19]))
    except (OSError, ValueError, IndexError):
        return

def link(pid, name):
    try:
        return os.readlink(os.path.join(PROCS, str(pid), name))
    except OSError:
        return ''

def pts(device):
    # Linux encodes the high minor bits in bits 20..31 of tty_nr.
    device &= 0xffffffff
    major = (device >> 8) & 4095
    if 136 <= major <= 143:
        minor = (device & 255) | ((device >> 12) & 0xfff00)
        return 'pts/%d' % ((major - 136)*256 + minor)

def tool(cmd):
    name = cmd.lower().strip()
    # Some CLIs rename their native executable to a platform variant.
    if name.startswith(('codex-x86_64', 'codex-aarch64')):
        return 'codex'
    if name.startswith('opencode-linux'):
        return 'opencode'
    return AGENTS.get(name, 'shell')

def ancestry(leader, processes):
    parent = leader['ppid']
    via = 'ssh'
    upstream = ''
    for _ in range(10):
        if not parent or parent not in processes:
            break
        p = processes[parent]
        cmd = p['cmd'].lower()
        if cmd.startswith('sshd'):
            break
        if tool(cmd) != 'shell' and not upstream:
            upstream = tool(cmd)
        exe = link(parent,'exe').lower()
        if (cmd in ('code-server','ptyhost','vscode','code','code-insiders')
                or re.search(r'/(?:\.?vscode(?:-server)?(?:-insiders)?|code-server|\.cursor-server)/', exe)):
            via = 'vscode'
            break
        parent = p['ppid']
    return via, upstream

def tmux(socket, *args):
    try:
        result = subprocess.run(['tmux'] + socket + list(args), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2, check=True)
        return result.stdout.decode('utf8', 'replace')
    except (OSError, subprocess.SubprocessError):
        return None

def tmux_panes():
    # Query tmux itself, including named servers under its user-private root.
    sockets = [[]]
    root = '/tmp/tmux-%d' % UID
    try:
        st = os.lstat(root)
        if stat.S_ISDIR(st.st_mode) and st.st_uid == UID and not st.st_mode & 0o077:
            for name in sorted(os.listdir(root)):
                if name == 'default':
                    continue
                path = root + '/' + name
                node = os.lstat(path)
                if stat.S_ISSOCK(node.st_mode) and node.st_uid == UID:
                    sockets.append(['-S',path])
    except OSError:
        pass
    for socket in sockets:
        result = tmux(socket,'list-panes','-a','-F',
            '#{pane_pid}\t#{pane_id}\t#{window_index}.#{pane_index}\t#{pane_dead}\t#{session_name}')
        for line in (result or '').splitlines():
            fields = line.split('\t',4)
            if len(fields) != 5:
                continue
            pid, pane, index, dead, name = fields
            if pid.isdigit() and re.fullmatch(r'%[0-9]+',pane) and dead == '0':
                yield int(pid), pane, index, name, socket

def snapshot(pid,pane,socket,leader):
    result = tmux(socket,'capture-pane','-p','-J','-S','-100','-t',pane)
    # Guard against a server restart and reuse of pane numbers or session IDs.
    check = tmux(socket,'display-message','-p','-t',pane,'#{pane_pid}')
    current = proc(leader['pid'])
    if (check or '').strip() != str(pid) or not current or current['ticks'] != leader['ticks']:
        return None
    return None if result is None else result.rstrip()[-18000:]

uuid_rx = r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'

def open_paths(pid):
    try:
        for fd in os.listdir(PROCS+'/'+str(pid)+'/fd'):
            if fd.isdigit():
                yield link(pid, 'fd/'+fd)
    except OSError:
        return

def pipe_only(pid):
    # WSL can allocate a controlling PTY even for a headless command.
    # Keep ambiguous cases, including restricted /proc, redirections and
    # TUIs that use a separate /dev/tty descriptor. Never open a descriptor.
    for n in range(3):
        if not re.fullmatch(r'pipe:\[\d+\]', link(pid, 'fd/'+str(n))):
            return False
    try:
        for fd in os.listdir(os.path.join(PROCS,str(pid),'fd')):
            if fd in ('0','1','2') or not fd.isdigit():
                continue
            target = link(pid, 'fd/'+fd)
            if not target or target.startswith('/dev/tty') or os.path.dirname(target)==os.path.join('/dev','pts'):
                return False
    except OSError:
        return False
    return True

def thread_identity(active, procs):
    # Resolve only the user's CLI. Never read from terminal descriptors.
    pid = active['pid']
    kind = tool(active['cmd'])
    if kind=='antigravity':
        found=set()
        for path in open_paths(pid):
            m=re.fullmatch(r'(.*/\.gemini/antigravity(?:-cli)?)/presence/('+uuid_rx+r')\.lock', path)
            if m and os.path.isfile(m[1]+'/conversations/'+m[2]+'.db'):
                found.add(m[2])
        if len(found)==1:
            return (next(iter(found)), 'agy-presence')
    if kind!='codex':
        return
    candidates={pid}
    # A private launch.py wrapper can own a CLI and its own app-server sibling.
    # Never inspect other VS Code windows, shell jobs or unrelated app servers.
    wrapper=procs.get(active['ppid'])
    if wrapper and wrapper['cmd'].startswith('python') and wrapper['sid']==active['sid']:
        children={p['pid'] for p in procs.values() if p['ppid']==wrapper['pid'] and p['cmd'].startswith('python')}
        candidates.update(p['pid'] for p in procs.values() if p['ppid'] in children and tool(p['cmd'])=='codex')
    sessions=set()
    roots=set()
    for owner in candidates:
        for path in open_paths(owner):
            m=re.fullmatch(r'.*/\.codex[^/]*/sessions/(?:\d{4}/\d{2}/\d{2}/)?rollout-[^/]*?('+uuid_rx+r')\.jsonl',path)
            if not m:
                continue
            try:
                st=os.lstat(path)
                if st.st_uid!=UID or not stat.S_ISREG(st.st_mode):
                    continue
                with open(path,'rb') as f:
                    entry=json.loads(f.readline(1048576))
                info=entry.get('payload',{})
                if entry.get('type')!='session_meta' or info.get('id')!=m[1]:
                    continue
                root=info.get('session_id') or info.get('id')
                sessions.add(root)
                if m[1]==root and not info.get('parent_thread_id'):
                    roots.add(root)
            except (ValueError,OSError,TypeError,AttributeError):
                continue
    if len(roots)==1 and roots==sessions:
        return (next(iter(roots)),'codex-rollout')

def scan(target):
    procs = {}
    inspector_pid = os.getpid()
    with os.scandir(PROCS) as files:
        for entry in files:
            if entry.name.isdigit():
                pid = int(entry.name)
                if pid == inspector_pid:
                    continue
                item = proc(pid)
                if item:
                    procs[pid] = item
    terminals = {}
    for p in procs.values():
        if pts(p['dev']):
            terminals.setdefault(p['sid'], []).append(p)
    panes = {}
    for pid, pane, index, name, socket in tmux_panes():
        if pid in procs:
            panes.setdefault(procs[pid]['sid'],(pid,pane,index,name,socket))
    with open(PROCS+'/stat') as info:
        boot = next(int(line.split()[1]) for line in info if line.startswith('btime '))
    rate = os.sysconf('SC_CLK_TCK')
    results = []
    for sid, group in terminals.items():
        leader = procs.get(sid)
        if not leader or leader['sid'] != sid:
            continue
        key = 'ext-%d-%d' % (sid,leader['ticks'])
        if target and key != target:
            continue
        # A real terminal can have a temporary, fully piped foreground job.
        # Only exclude a session if the whole group is known to be headless.
        if sid not in panes and all(pipe_only(p['pid']) for p in group):
            continue
        tty = pts(group[0]['dev'])
        foreground = [p for p in group if p['group'] == p['fg']]
        # Wrappers may be the process-group leader while a native CLI owns the UI.
        active = max(foreground or [leader], key=lambda p: (
            tool(p['cmd']) != 'shell', p['cmd'].lstrip('-') not in SHELLS,
            p['pid'] == p['group'], p['ticks']))
        pid, command = active['pid'], active['cmd']
        kind = tool(command)
        source, parent = ancestry(leader,procs)
        cwd = link(pid, 'cwd') or link(sid, 'cwd')
        when = datetime.datetime.fromtimestamp(boot+leader['ticks']/rate, datetime.timezone.utc)
        started = when.isoformat(timespec='milliseconds').replace('+00:00','Z')
        status = 'idle' if command.lstrip('-') in SHELLS and pid == sid else 'running'
        row = dict(id=key,source=source,tty=tty,pid=pid,leaderPid=sid,tool=kind,command=command,
                   status=status,path=cwd,startedAt=started)
        identity=thread_identity(active,procs)
        # Only the unique live interactive CLI in the terminal's foreground
        # process group may receive a message. Never target a shell or helper.
        cli=[p for p in foreground if tool(p['cmd']) in ('antigravity','codex')]
        if identity and not parent and source=='vscode' and cli==[active] and active['fg']>0 and sid not in panes:
            current=proc(pid)
            if current and current['ticks']==active['ticks'] and current['fg']==active['fg'] and current['dev']==active['dev'] and any(link(pid,'fd/'+str(n))=='/dev/'+tty for n in (0,1,2)):
                row['foregroundVerified']=True
        if identity:
            row['conversationId'],row['binding']=identity
        if parent:
            row['parentAgent'] = parent
        if sid in panes:
            initial, pane, index, name, socket = panes[sid]
            row.update(source='tmux',tmuxName=name,tmuxPane=pane,tmuxIndex=index)
            if target:
                row['output'] = snapshot(initial,pane,socket,leader)
        results.append(row)
    return sorted(results, key=lambda row: row['startedAt'], reverse=True)

if __name__ == '__main__':
    print('\n__AD_TERMINALS__' + json.dumps(scan(sys.argv[1] if len(sys.argv)>1 else ''), ensure_ascii=True))
`

const executable = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
const marker = '__AD_TERMINALS__'
const validAlias = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const validId = /^ext-[1-9][0-9]{0,10}-[0-9]{1,22}$/
const labels = { codex: 'Codex', antigravity: 'AGY', opencode: 'OpenCode' }
const origins = { vscode: 'VS Code', tmux: 'tmux', ssh: 'SSH' }
const clean = (value) =>
  stripVTControlCharacters(String(value ?? ''))
    .replace(/[\0-\x1f\x7f]/g, ' ')
    .trim()

function aliasOf(host) {
  const alias = host?.alias
  if (host?.kind === 'wsl' && alias === 'Ubuntu') return 'wsl:Ubuntu'
  if (host?.kind !== 'ssh' || typeof alias !== 'string' || alias.length > 255 || !validAlias.test(alias)) {
    throw Error('请选择一个有效的 SSH 环境。')
  }
  return alias
}

function runProcess(file, argv, { input, timeout }) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      argv,
      { shell: false, windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout })
        if (error.killed) return reject(Error('读取远程终端超时，请检查 SSH 连接。'))
        if (error.code === 'ENOENT') return reject(Error('请先安装 Windows OpenSSH。'))
        if (/host key verification failed/i.test(stderr)) return reject(Error('请先核实 SSH 主机指纹。'))
        if (/permission denied/i.test(stderr)) return reject(Error('请确认 SSH 密钥及当前账号的访问权限。'))
        reject(Error('无法读取远程终端。请检查 SSH 连接及 Linux 上的 Python 3。'))
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input, 'utf8')
  })
}

function rowOf(value, withOutput) {
  if (
    !value ||
    typeof value.id !== 'string' ||
    !validId.test(value.id) ||
    value.id.split('-')[1] !== String(value.leaderPid) ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    !Number.isSafeInteger(value.leaderPid) ||
    typeof value.tty !== 'string' ||
    !/^pts\/[0-9]+$/.test(value.tty) ||
    !Object.hasOwn(origins, value.source) ||
    !['codex', 'antigravity', 'opencode', 'shell'].includes(value.tool) ||
    !['idle', 'running'].includes(value.status)
  )
    throw Error('终端身份信息无效。')
  const { id, source, tty, pid, leaderPid, tool, status } = value
  const command = clean(value.command),
    path = clean(value.path)
  const name = labels[tool] || command || 'Shell'
  const project = path.split('/').filter(Boolean).at(-1) || '/'
  const row = {
    id,
    source,
    tty,
    pid,
    leaderPid,
    tool,
    status,
    command,
    path,
    startedAt: clean(value.startedAt),
    external: true,
    readOnly: true,
  }
  if (Object.hasOwn(labels, value.parentAgent)) row.parentAgent = value.parentAgent
  if (
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.conversationId) &&
    ['codex-rollout', 'agy-presence'].includes(value.binding)
  ) {
    row.conversationId = value.conversationId
    row.binding = value.binding
    if (value.foregroundVerified === true && source === 'vscode' && !row.parentAgent)
      row.foregroundVerified = true
  }
  if (source === 'tmux') {
    row.tmuxName = clean(value.tmuxName)
    row.tmuxPane = clean(value.tmuxPane)
    row.tmuxIndex = clean(value.tmuxIndex)
    if (withOutput && typeof value.output === 'string')
      row.output = stripVTControlCharacters(value.output).replaceAll('\r\n', '\n').slice(-18000)
  }
  const ref = source === 'tmux' ? row.tmuxName + ' ' + row.tmuxIndex : tty
  row.title = [name, project, ref].join(' · ')
  return row
}

export class Inventory {
  #run
  #recent = new Map()
  #cacheMs
  constructor({ run = runProcess, cacheMs = 1800 } = {}) {
    this.#run = run
    this.#cacheMs = cacheMs
  }
  async #read(host, id = '') {
    const argv = [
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
      aliasOf(host),
      'exec python3 -I -S -' + (id ? ' ' + id : ''),
    ]
    const opts = { input: inspector, timeout: 22000 }
    const result =
      host.kind === 'wsl'
        ? await this.#run(
            win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'),
            ['-d', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-', ...(id ? [id] : [])],
            opts,
          )
        : await this.#run(executable, argv, opts)
    const line = String(result.stdout ?? result)
      .split(/\r?\n/)
      .findLast((line) => line.startsWith(marker))
    let data
    try {
      data = JSON.parse(line?.slice(marker.length))
    } catch {
      throw Error('远程终端列表格式错误，请确认 Python 3 可用。')
    }
    if (!Array.isArray(data)) throw Error('未收到远程终端列表。')
    return data.map((value) => rowOf(value, !!id))
  }
  async list(host, { fresh = false } = {}) {
    // A single refresh of N linked terminals should not make N SSH connections.
    const key = aliasOf(host)
    const existing = this.#recent.get(key)
    // Explicit refreshes and pre-delivery checks always start a new scan.
    // Replace the old cache so that a closed terminal cannot reappear.
    if (!fresh && existing && existing.expires > Date.now()) return existing.job
    const next = { expires: Infinity, job: this.#read(host) }
    this.#recent.set(key, next)
    try {
      const rows = await next.job
      next.expires = Date.now() + this.#cacheMs
      return rows
    } catch (error) {
      if (this.#recent.get(key) === next) this.#recent.delete(key)
      throw error
    }
  }
  async show(host, id) {
    if (typeof id !== 'string' || !validId.test(id)) throw Error('终端编号无效。')
    const item = (await this.list(host)).find((row) => row.id === id)
    if (!item) throw Error('终端已结束或身份已变化。请刷新会话列表。')
    return item
  }
  async output(host, id) {
    const row = await this.show(host, id)
    if (row.source === 'tmux') {
      const rows = await this.#read(host, id)
      const current = rows.find((v) => v.id === id)
      if (
        !current ||
        current.source !== 'tmux' ||
        current.tmuxPane !== row.tmuxPane ||
        current.tmuxName !== row.tmuxName ||
        typeof current.output !== 'string'
      )
        throw Error('tmux 窗格已关闭或变化，未读取快照。')
      return current.output
    }
    return [
      origins[row.source] + ' 终端 · ' + row.tty,
      '前台进程  ' + row.command + '  (PID ' + row.pid + ')',
      '当前目录  ' + (row.path || '暂不可见'),
      '终端启动  ' + row.startedAt,
      row.parentAgent ? '子终端来自 ' + labels[row.parentAgent] : '',
      '',
      '此终端不在 tmux 中。原始滚屏保留在原窗口，可用的 AI 对话另从历史库读取。',
    ].join('\n')
  }
}
