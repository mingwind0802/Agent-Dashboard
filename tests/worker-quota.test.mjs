import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import dashboard from '../package.json' with { type: 'json' }
import { ASTRA, SOL } from '../lib/model-policy.mjs'
import { codexWorkerEnvironment, workerQuota, workerQuotaCommand, workerQuotaReader, historyReader } from '../lib/worker-quota.mjs'
import { codexPane, codexReview } from '../lib/deck-codex.mjs'

const host = { kind: 'ssh', alias: 'demo-1', id: 'h1', path: '/workspace' }
const response = (data) => 'ignored banner\n__WORKER_LIMITS__' + JSON.stringify(data)
const tomorrow = Math.trunc(Date.now() / 1000) + 86400

test('transport is bound to the selected Linux login and never includes a project in the shell command', async () => {
  const calls = []
  const path = "/folder/$(not-a-command)'"
  const query = async (...args) => {
    calls.push(args)
    throw Error('private detail')
  }
  for (const target of [
    host,
    { kind: 'wsl', alias: 'Ubuntu' },
    { kind: 'ssh', alias: '-x' },
    { kind: 'wsl', alias: 'other' },
    { kind: 'windows' },
    null,
  ]) {
    const q = await workerQuota(target, { path, query })
    assert.deepEqual(q, { source: 'unknown', status: 'unknown', fiveHour: null, week: null, history: [] })
  }
  assert.equal(calls.length, 2)
  const [[exe, args, input], [wsl, argv]] = calls
  assert.match(exe, /OpenSSH\\ssh\.exe$/)
  assert.equal(args.at(-2), host.alias)
  assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'))
  assert.match(wsl, /wsl\.exe$/)
  assert.deepEqual(argv.slice(0, 3), ['-d', 'Ubuntu', '--exec'])
  assert.equal(input, path)
  assert.ok(!args.join(' ').includes(path) && !argv.join(' ').includes(path))
  assert.throws(() => workerQuotaCommand({ kind: 'ssh', alias: 'bad\nname' }))
})

test('worker limits are validated anew and unrecognized remote fields never enter state', async () => {
  const read = (fields) =>
    workerQuota(host, {
      query: async () =>
        response({
          status: 'ok',
          private: 'secret',
          week: { remaining: 23.5, reset: tomorrow, note: 'secret' },
          ...fields,
        }),
    })
  const q = await read({ fiveHour: { remaining: 0, reset: tomorrow } })
  assert.equal(q.status, 'ok')
  assert.equal(q.fiveHour.remaining, 0)
  assert.equal(q.week.remaining, 23.5)
  assert.equal(q.week.resetAt, new Date(tomorrow * 1000).toISOString())
  assert.doesNotMatch(JSON.stringify(q), /secret/)
  for (const week of [
    { remaining: -1 },
    { remaining: 101 },
    { remaining: '42' },
    { remaining: 42, reset: 1 },
    { remaining: 42, reset: tomorrow * 1000 },
  ]) {
    assert.equal((await read({ week: { reset: tomorrow, ...week } })).status, 'unknown')
  }
  assert.equal((await read({ status: 'signed_out' })).week, null)
  assert.equal((await workerQuota(host, { query: async () => 'untrusted text' })).status, 'unknown')
})

test('recent Dashboard choices require a completed Codex stage in the same host, path and role', async () => {
  const stage = {
    role: 'work',
    tool: 'codex',
    finished: new Date().toISOString(),
    selection: { model: SOL, explicit: true, difficulty: 'medium' },
  }
  const current = { hostId: host.id, path: host.path, stages: [stage] }
  const tasks = [
    current,
    { ...current, hostId: 'other' },
    { ...current, path: '/elsewhere' },
    { ...current, workRole: 'consult' },
    {
      ...current,
      stages: [
        { ...stage, finished: undefined },
        { ...stage, tool: 'antigravity' },
        { ...stage, detached: true },
        { ...stage, finished: '2020-01-01' },
        { ...stage, selection: { ...stage.selection, blocked: true } },
      ],
    },
  ]
  const base = { role: 'work', difficulty: 'medium', model: SOL, verifiedAuto: 0 }
  const aggregate = { ...base, count: 2, explicit: 0 }
  const q = await workerQuota(host, {
    tasks,
    query: async () =>
      response({
        history: [
          { ...aggregate, secret: 'hidden' },
          { ...aggregate, explicit: 3 },
          { ...aggregate, model: 'other' },
          { ...aggregate, explicit: 1, verifiedAuto: 2 },
          { ...aggregate, verifiedAuto: -1 },
        ],
      }),
  })
  assert.deepEqual(q.history, [
    { ...base, count: 3, explicit: 1 },
    { ...base, role: 'consult', count: 1, explicit: 1 },
  ])
})

// Exercise the actual target-side parser without opening any files, contacting
// a provider, spawning a Codex process or borrowing the user's login.
const simulation = String.raw`
import datetime, io, json, os, signal, shutil, stat, subprocess, sys, time, types
home = '/synthetic'
os.path.expanduser = lambda _: home
os.path.isabs = lambda p: p.startswith('/')
os.getuid = lambda: 1000
def lstat(path):
    if path.endswith('codex-proxy'): raise FileNotFoundError()
    return types.SimpleNamespace(st_mode=stat.S_IFREG|0o700, st_uid=1000, st_size=3000)
os.lstat = lstat
shutil.which = lambda name, path: '/synthetic/codex'
os.environ = dict(OPENAI_API_KEY='secret',CODEX_HOME='/other',OPENAI_BASE_URL='secret',HTTP_PROXY='http://127.0.0.1:7777')
signal.signal = lambda *_: None
signal.SIGALRM = 0
signal.alarm = lambda *_: None
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
run = dict(workdir='/project',timestamp=now,model='gpt-6.3-astra',difficulty='medium',
           exit_code=0,task_type='review',selection_source='auto',verification_status='verified',
           notes='never disclose')
runs = [dict(run,run_id='good'),dict(run,run_id='picked',selection_source='user_specified'),
        dict(run,run_id='superseded'),dict(run,run_id='host',verification_status='host_only'),
        dict(run,run_id='fail',verification_status='failed'),dict(run,run_id='na',verification_status=None),
        dict(run,run_id='later',supersedes_run_id='superseded',exit_code=1),
        dict(run,run_id='project',workdir='/elsewhere'),dict(run,run_id='old',timestamp='2000-01-01'),
        dict(run,run_id='other',model='other'),dict(run,run_id='good'),run]
def open(path,mode,**kwargs):
    assert path.endswith('runs.jsonl')
    return io.BytesIO(b'bad\n'+b'\n'.join(json.dumps(r).encode() for r in runs))

class FakeCLI:
    def __init__(self,cmd,cwd,env,**_):
        assert cmd[0]=='/synthetic/codex' and 'app-server' in cmd and cwd==home
        assert not ('OPENAI_BASE_URL' in env or 'OPENAI_API_KEY' in env)
        assert env['HTTP_PROXY']=='http://127.0.0.1:7777' and env['CODEX_HOME']==os.path.join(home,'.codex')
        self.stdin=self.stdout=self
        self.methods=[]
        self.frames=[]
    def __enter__(self): return self
    def __exit__(self,*_): pass
    def flush(self): pass
    def wait(self,timeout): pass
    def close(self):
        assert self.methods == ['initialize','initialized','account/read','account/rateLimits/read','account/read']
    def write(self,data):
        rpc=json.loads(data)
        method=rpc['method']
        self.methods.append(method)
        if method=='initialized': return
        if method=='initialize':
            assert rpc['params']['clientInfo']['version'] == ${JSON.stringify(dashboard.version)}
            result={}
        elif method=='account/read':
            assert rpc['params']=={'refreshToken':False}
            result={'account':dict(type='chatgpt',accountId='other' if mode=='switch' and rpc['id']==4 else 'hidden')}
        elif method=='account/rateLimits/read':
            if mode=='notification': self.frames.append(dict(method='account/updated'))
            primary=dict(windowDurationMins=300,usedPercent=10,resetsAt=int(time.time()+500))
            secondary=dict(windowDurationMins=10080,usedPercent=88,resetsAt=int(time.time()+3600))
            if mode=='duplicate': primary.update(secondary)
            if mode=='expired': secondary.update(resetsAt=1)
            bucket=dict(primary=primary,secondary=secondary)
            result=dict(rateLimits=bucket,rateLimitsByLimitId={'review' if mode=='other' else 'codex':bucket})
        else: raise AssertionError('unexpected write')
        self.frames.append(dict(id=rpc['id'],result=result))
    def readline(self,_): return json.dumps(self.frames.pop(0)).encode()+b'\n'

subprocess.Popen=FakeCLI
sys.stdin=io.StringIO('"/project"\n')
`

test('worker startup, review and remote quota only read the dedicated proxy configuration', () => {
  for (const script of [codexPane, codexReview, workerQuotaReader]) {
    assert.match(script, /codex-proxy/)
    assert.doesNotMatch(script, /delegate-codex|codex_exec\.sh|\.gemini/)
  }
})

test('Linux migration is exclusive, private and independent of legacy code after import',
  { skip: process.platform === 'win32' && process.env.AD_NATIVE_TEST !== '1' },
  () => {
    const importer = readFileSync(new URL('../scripts/migrate-codex-proxy.py', import.meta.url), 'utf8')
    const fixture = String.raw`
import os, stat, tempfile
from pathlib import Path
def read_env():
    data = {}
    exec(worker,data)
    return data['env']
def refused():
    try: read_env()
    except SystemExit as exc: assert exc.code==36
    else: raise AssertionError('accepted unsafe proxy file')
with tempfile.TemporaryDirectory() as root:
    os.environ.clear()
    os.environ.update(HOME=root,PATH='/nonexistent',ALL_PROXY='ignored',HTTP_PROXY='initial')
    cfg = Path(root)/'.local/share/agent-deck-dispatch/codex-proxy'
    cfg.parent.mkdir(parents=True,mode=0o700)
    legacy = Path(root)/'.gemini/config/skills/delegate-codex/scripts/codex_exec.sh'
    legacy.parent.mkdir(parents=True)
    assert migrate(True)=='no-source'
    for bad in ['http://user:pass@localhost:12','http://host:12','http://localhost:0','http://localhost:65536',
                'http://localhost:1234\nHTTPS_PROXY=http://localhost:1235','http://localhost:1234;echo']:
        legacy.write_text('HTTP_PROXY='+bad)
        try: migrate(True)
        except ValueError: pass
        else: raise AssertionError('unsafe legacy source')
        assert not cfg.exists()
    url = 'http://127.0.0.1:7777'
    legacy.write_text('HTTP_PROXY="'+url+'" \\\n  https_proxy='+url+'\n')
    legacy.chmod(0o700)
    assert read_env()['HTTP_PROXY']=='initial'
    assert migrate(False)=='ready' and not cfg.exists()
    assert migrate(True)=='imported' and stat.S_IMODE(cfg.stat().st_mode)==0o600
    assert cfg.read_text()==url+'\n'
    legacy.unlink()
    env = read_env()
    assert 'ALL_PROXY' not in env
    assert all(env[k]==url for k in ['HTTP_PROXY','HTTPS_PROXY','http_proxy','https_proxy'])
    cfg.write_text('http://localhost:8765')
    assert migrate(True)=='kept-existing' and read_env()['HTTPS_PROXY']=='http://localhost:8765'
    cfg.chmod(0o644)
    refused()
    cfg.chmod(0o600)
    for value in ['http://user:secret@127.0.0.1:9999','http://localhost:65536','http://localhost:2/p','http://external:4',url+'\nextra']:
        cfg.write_text(value)
        refused()
    cfg.unlink()
    cfg.symlink_to(legacy)
    assert migrate(True)=='kept-existing'
    refused()
`
    const windows = process.platform === 'win32'
    const args = windows ? ['-d', 'Ubuntu', '--exec', '/usr/bin/python3'] : []
    execFileSync(windows ? 'wsl.exe' : 'python3', [...args, '-I', '-S', '-B', '-'], {
      input: '__name__="fixture"\n' + importer + '\nworker=' + JSON.stringify(codexWorkerEnvironment) + '\n' + fixture,
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    })
  },
)

test('remote RPC checks the account twice, rejects other buckets and only exports scoped aggregates', async () => {
  for (const mode of ['ok', 'switch', 'notification', 'other', 'duplicate', 'expired']) {
    const raw = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', '-B', '-'], {
      input: simulation + '\nmode=' + JSON.stringify(mode) + '\n' + workerQuotaReader,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    })
    assert.doesNotMatch(raw, /hidden|secret|never disclose|synthetic|127\.0\.0\.1|\/project/)
    const answer = await workerQuota(host, { query: async () => raw })
    assert.deepEqual(answer.history, [
      { role: 'reviewer', model: ASTRA, difficulty: 'medium', count: 5, explicit: 1, verifiedAuto: 1 },
    ])
    assert.equal(answer.fiveHour?.remaining, ['ok', 'expired'].includes(mode) ? 90 : undefined, mode)
    assert.equal(answer.week?.remaining, mode === 'ok' ? 12 : undefined, mode)
  }
})

test('a current shared local window needs only the target ledger and is never sent there', async () => {
  const raw = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', '-B', '-'], {
    input: simulation + '\n' + historyReader,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  })
  const resetAt = new Date(tomorrow * 1000 + 100).toISOString()
  const sharedCodex = async () => ({ status: 'ok', week: { remaining: 0, resetAt }, name: 'secret' })
  let command
  const q = await workerQuota(host, {
    sharedCodex,
    query: async (...args) => {
      command = args
      return raw
    },
  })
  assert.match(JSON.stringify(command), /runs\.jsonl/)
  assert.doesNotMatch(
    JSON.stringify(command),
    /secret|account\/read|rateLimits|app-server|CODEX_HOME|resetAt/,
  )
  assert.equal(q.source, 'local')
  assert.equal(q.week.remaining, 0)
  assert.equal(q.fiveHour, null)
  assert.equal(q.history[0].verifiedAuto, 1)
  assert.doesNotMatch(JSON.stringify(q), /secret/)
  const offline = await workerQuota(host, {
    sharedCodex,
    query: async () => {
      throw Error('unreachable')
    },
  })
  assert.equal(offline.week.remaining, 0)
  assert.equal(offline.source, 'local')
})

test('missing or expired shared quota falls back to one validated target sample', async () => {
  for (const sharedCodex of [
    async () => null,
    async () => {
      throw Error('offline')
    },
    async () => ({ status: 'ok', week: { remaining: 0, resetAt: '2001-01-01' } }),
    async () => ({
      status: 'stale',
      week: { remaining: 0, resetAt: new Date(tomorrow * 1000).toISOString() },
    }),
  ]) {
    let command
    const q = await workerQuota(host, {
      sharedCodex,
      query: async (...args) => {
        command = args
        return response({ status: 'ok', fiveHour: { remaining: 21, reset: tomorrow } })
      },
    })
    assert.match(JSON.stringify(command), /account\/rateLimits\/read/)
    assert.equal(q.source, 'target')
    assert.equal(q.week, null)
    assert.equal(q.fiveHour.remaining, 21)
  }
})
