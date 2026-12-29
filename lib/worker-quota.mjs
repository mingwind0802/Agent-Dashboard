import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import dashboard from '../package.json' with { type: 'json' }
import { ASTRA, SOL } from './model-policy.mjs'

// Keep this fragment identical for the worker and its read-only account check.
// It only runs inside the selected Linux login, never on the Windows manager.
export const codexWorkerEnvironment = String.raw`
import os, re, shutil, stat
env = os.environ.copy()
for _key in ('CODEX_API_KEY','OPENAI_API_KEY','OPENAI_BASE_URL','CODEX_REMOTE','CODEX_APP_SERVER_URL'):
    env.pop(_key,None)
_home = os.path.expanduser('~')
env['CODEX_HOME'] = os.path.join(_home,'.codex')
_bin = ['.local/share/agent-deck-dispatch/bin','.local/bin','.npm-global/bin','.opencode/bin','.antigravity/bin']
env['PATH'] = ':'.join(os.path.join(_home,d) for d in _bin) + ':' + env.get('PATH','')
codex = shutil.which('codex',path=env['PATH'])
if codex and (not os.path.isabs(codex) or re.match(r'^/mnt/[a-zA-Z]/',codex)):
    codex = None
def _dashboard_proxy():
    folder = os.path.join(_home,'.local','share','agent-deck-dispatch')
    path = os.path.join(folder,'codex-proxy')
    try:
        existing = os.lstat(path)
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(existing.st_mode):
        raise ValueError()
    for parent in (folder,os.path.dirname(folder),os.path.dirname(os.path.dirname(folder))):
        info = os.lstat(parent)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError()
        if parent == folder and info.st_mode & 0o077:
            raise ValueError()
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NONBLOCK|os.O_NOFOLLOW),'rb') as stream:
        info = os.fstat(stream.fileno())
        if (not os.path.samestat(existing,info) or not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 64):
            raise ValueError()
        match = re.fullmatch(rb'(http://(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4}))\n?',stream.read(65))
        if not match or int(match[2]) > 65535:
            raise ValueError()
        return match[1].decode('ascii')

# A missing file preserves the user's existing network setup. A present but
# untrusted file must never cause a silent switch to a different route.
try:
    _proxy = _dashboard_proxy()
except (OSError,ValueError):
    raise SystemExit(36)
if _proxy:
    for _key in ('ALL_PROXY','all_proxy'):
        env.pop(_key,None)
    for _key in ('HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'):
        env[_key] = _proxy
    env['NO_PROXY'] = env['no_proxy'] = 'localhost,127.0.0.1,::1'
`

const recentLedger = String.raw`
import datetime, json, os, stat, sys, time
from collections import defaultdict
_home = os.path.expanduser('~')
# Only the selected project path is provided. The ledger never leaves the host.
def recent(path):
    if not path.startswith('/'): return []
    ledger = os.path.join(_home,'Projects/CodexDispatch/records/runs.jsonl')
    count = defaultdict(lambda: [0,0,0])
    superseded, runs = set(), {}
    cutoff = time.time() - 30*86400
    try:
        st = os.lstat(ledger)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid(): return []
        with open(ledger,'rb') as f:
            if st.st_size > 8*1024*1024:
                f.seek(-8*1024*1024,2)
                f.readline()
            for line in f:
                try:
                    r = json.loads(line)
                    if isinstance(r.get('supersedes_run_id'),str):
                        superseded.add(r['supersedes_run_id'])
                    if not isinstance(r.get('run_id'),str) or not r['run_id']: continue
                    if r.get('workdir') != path or r.get('exit_code') != 0: continue
                    when = datetime.datetime.fromisoformat(r['timestamp'].replace('Z','+00:00')).timestamp()
                    if when < cutoff or when > time.time() + 60: continue
                    if r['model'] not in ('gpt-6.3-astra','gpt-6.2-sol'): continue
                    if r['difficulty'] not in ('simple','medium','hard','extreme'): continue
                    role = 'consult' if r.get('phase') == 'consult' else 'reviewer' if r.get('task_type') == 'review' else 'work'
                    source = r.get('selection_source')
                    verified_auto = source == 'auto' and r.get('verification_status') == 'verified'
                    runs[r['run_id']] = ((role,r['difficulty'],r['model']),source == 'user_specified',verified_auto)
                except (KeyError,ValueError,AttributeError,TypeError,OverflowError,OSError):
                    continue
    except OSError:
        return []
    for run_id,(group,explicit,verified_auto) in runs.items():
        if run_id in superseded: continue
        item = count[group]
        item[0] += 1
        item[1] += int(explicit)
        item[2] += int(verified_auto)
    return [dict(role=r,difficulty=d,model=m,count=v[0],explicit=v[1],verifiedAuto=v[2])
            for (r,d,m),v in count.items()]
`

export const historyReader =
  recentLedger +
  String.raw`
path = json.loads(sys.stdin.readline(32768))
print('__WORKER_LIMITS__'+json.dumps(dict(history=recent(path))))
`

export const workerQuotaReader =
  recentLedger +
  codexWorkerEnvironment +
  String.raw`
import signal, subprocess

def window(bucket, minutes):
    items = [bucket.get(k) for k in ('primary','secondary')]
    items = [w for w in items if isinstance(w,dict) and w.get('windowDurationMins') == minutes]
    if len(items) != 1: return None
    used = items[0].get('usedPercent')
    reset = items[0].get('resetsAt')
    if type(used) not in (int,float) or not 0 <= used <= 100: return None
    if type(reset) != int or not time.time() < reset < 10**11: return None
    return dict(remaining=100-used,reset=reset)

def timeout(*_):
    raise TimeoutError()

def read():
    if not codex: return {}
    options = ['model_provider="openai"','chatgpt_base_url="https://chatgpt.com/backend-api/"',
        'analytics.enabled=false','feedback.enabled=false','history.persistence="none"',
        'features.apps=false','features.hooks=false','features.plugins=false','features.remote_plugin=false',
        'features.shell_snapshot=false','features.skip_host_skill_discovery=true','mcp_servers={}',
        'check_for_update_on_startup=false']
    cmd = [codex,'--no-daemon','app-server','--listen','stdio://']
    for option in options: cmd.extend(['-c',option])
    with subprocess.Popen(cmd,cwd=_home,env=env,stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as child:
        def call(i, method, params=None):
            data = dict(method=method)
            if i is not None: data['id'] = i
            if params is not None: data['params'] = params
            child.stdin.write(json.dumps(data).encode()+b'\n')
            child.stdin.flush()
            if i is None: return
            for _ in range(100):
                line = child.stdout.readline(524288)
                if not line: raise ValueError()
                msg = json.loads(line)
                if 'method' in msg and msg.get('id') is None:
                    if i > 2 and msg['method'] == 'account/updated': raise ValueError()
                    continue
                if msg.get('id') != i or 'method' in msg or msg.get('error'): raise ValueError()
                return msg['result']
            raise ValueError()
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(18)
        try:
            call(1,'initialize',dict(clientInfo=dict(name='agent_dashboard',version=${JSON.stringify(dashboard.version)}),
                                    capabilities=dict(experimentalApi=False)))
            call(None,'initialized')
            first = call(2,'account/read',dict(refreshToken=False))['account']
            if first is None: return dict(status='signed_out')
            if first.get('type') != 'chatgpt' or not any(isinstance(first.get(k),str) and first[k].strip()
                    for k in ('accountId','email')): return {}
            limits = call(3,'account/rateLimits/read')
            second = call(4,'account/read',dict(refreshToken=False))['account']
            if second != first: return {}
            buckets = limits.get('rateLimitsByLimitId')
            bucket = limits.get('rateLimits') if buckets is None else buckets.get('codex')
            if not bucket or bucket.get('limitId') not in (None,'codex'): return {}
            if bucket.get('planType') and first.get('planType') and bucket['planType'] != first['planType']: return {}
            return dict(status='ok', fiveHour=window(bucket,300),week=window(bucket,10080))
        finally:
            signal.alarm(0)
            try:
                child.stdin.close()
                child.wait(timeout=1)
            except (subprocess.TimeoutExpired,OSError):
                child.kill()

path = json.loads(sys.stdin.readline(32768))
try:
    result = read()
except Exception:
    result = {}
result['history'] = recent(path)
print('__WORKER_LIMITS__'+json.dumps(result,allow_nan=False))
`

const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const alias = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const quoted = (s) => "'" + s.replaceAll("'", "'\\''") + "'"

// The command contains no variable text. Even unusual project names are
// sent as a JSON string through the child stdin after selecting the login.
export function workerQuotaCommand(host, historyOnly = false) {
  const script = 'exec python3 -I -S -B -c ' + quoted(historyOnly ? historyReader : workerQuotaReader)
  if (host?.kind === 'wsl' && host.alias === 'Ubuntu')
    return [win32.join(system, 'wsl.exe'), ['-d', 'Ubuntu', '--exec', 'bash', '-lc', script]]
  if (
    host?.kind !== 'ssh' ||
    typeof host.alias !== 'string' ||
    host.alias.length > 255 ||
    !alias.test(host.alias)
  )
    throw Error('无法核实工作环境。')
  return [
    win32.join(system, 'OpenSSH', 'ssh.exe'),
    [
      '-T',
      '-a',
      '-x',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=8',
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
      'exec bash -lc ' + quoted(script),
    ],
  ]
}

function read(file, args, path) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        windowsHide: true,
        shell: false,
        timeout: 30000,
        maxBuffer: 65536,
        encoding: 'utf8',
      },
      (error, stdout) => (error ? reject(Error('额度读取失败。')) : resolve(stdout)),
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(path) + '\n')
  })
}

function windowInfo(value) {
  if (
    !Number.isFinite(value?.remaining) ||
    value.remaining < 0 ||
    value.remaining > 100 ||
    !Number.isSafeInteger(value.reset) ||
    value.reset >= 1e11 ||
    value.reset * 1000 <= Date.now()
  )
    return null
  return { remaining: value.remaining, resetAt: new Date(value.reset * 1000).toISOString() }
}

const roles = ['plan', 'work', 'consult', 'reviewer']
const levels = ['simple', 'medium', 'hard', 'extreme']
function records(rows, tasks, host, path) {
  const result = new Map()
  function add(role, difficulty, model, count, explicit, verifiedAuto = 0) {
    if (!roles.includes(role) || !levels.includes(difficulty) || ![ASTRA, SOL].includes(model)) return
    if (
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 100000 ||
      !Number.isSafeInteger(explicit) ||
      explicit < 0 ||
      explicit > count ||
      !Number.isSafeInteger(verifiedAuto) ||
      verifiedAuto < 0 ||
      verifiedAuto + explicit > count
    )
      return
    const key = [role, difficulty, model].join('/')
    const row = result.get(key) || { role, difficulty, model, count: 0, explicit: 0, verifiedAuto: 0 }
    row.count += count
    row.explicit += explicit
    row.verifiedAuto += verifiedAuto
    result.set(key, row)
  }
  if (!path) return []
  for (const r of Array.isArray(rows) ? rows : [])
    if (r) add(r.role, r.difficulty, r.model, r.count, r.explicit, r.verifiedAuto)
  const now = Date.now()
  for (const t of tasks || []) {
    if (!host?.id || t?.hostId !== host.id || t.path !== path) continue
    for (const stage of t.stages || []) {
      const when = Date.parse(stage.finished)
      if (
        !(when <= now && when >= now - 30 * 86400000) ||
        stage.tool !== 'codex' ||
        !stage.selection ||
        stage.selection.blocked ||
        stage.detached
      )
        continue
      const role = stage.role === 'plan' ? 'plan' : t.workRole || 'work'
      // Delivery or local acceptance is not CodexDispatch verification.
      add(
        role,
        stage.selection.difficulty,
        stage.selection.model,
        1,
        Number(stage.selection.explicit === true),
      )
    }
  }
  return [...result.values()]
}

async function localLimits(sharedCodex) {
  if (!sharedCodex) return null
  try {
    const data = await sharedCodex()
    if (data?.status !== 'ok') return null
    const parse = (w) =>
      windowInfo({ remaining: w?.remaining, reset: Math.floor(Date.parse(w?.resetAt) / 1000) })
    const fiveHour = parse(data.fiveHour)
    const week = parse(data.week)
    return fiveHour || week ? { fiveHour, week } : null
  } catch {
    return null
  }
}

// One shared subscription. Never mix windows across two reads or send Windows
// account information to the target. Project statistics always stay scoped.
export async function workerQuota(host, { path = host?.path, tasks, query = read, sharedCodex } = {}) {
  const local = await localLimits(sharedCodex)
  let data
  const project = typeof path === 'string' && path.startsWith('/') && path.length <= 4096 ? path : ''
  try {
    const [file, args] = workerQuotaCommand(host, !!local)
    const stdout = await query(file, args, project)
    const line = stdout.trim().split(/\r?\n/).at(-1)
    if (line.startsWith('__WORKER_LIMITS__')) data = JSON.parse(line.slice('__WORKER_LIMITS__'.length))
  } catch {
    // Never forward credentials, diagnostics, SSH banners or command lines.
  }
  const fiveHour = local ? local.fiveHour : data?.status === 'ok' ? windowInfo(data.fiveHour) : null
  const week = local ? local.week : data?.status === 'ok' ? windowInfo(data.week) : null
  return {
    source: local ? 'local' : fiveHour || week ? 'target' : 'unknown',
    status: fiveHour || week ? 'ok' : data?.status === 'signed_out' ? 'signed_out' : 'unknown',
    fiveHour,
    week,
    history: records(data?.history, tasks, host, project),
  }
}
