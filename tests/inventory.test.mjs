import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Inventory } from '../lib/inventory.mjs'
import { Fleet } from '../lib/fleet.mjs'

const host = { kind: 'ssh', alias: 'dev-a' }
const command = {
  id: 'ext-521-12345',
  leaderPid: 521,
  pid: 721,
  source: 'vscode',
  tty: 'pts/0',
  command: 'agy',
  tool: 'antigravity',
  path: '/mnt/projects/Trial',
  status: 'running',
  startedAt: '2026-10-09T00:00:00Z',
}
const pane = {
  ...command,
  id: 'ext-522-12346',
  leaderPid: 522,
  pid: 722,
  source: 'tmux',
  tmuxName: 'agent-deck-123',
  tmuxPane: '%11',
  tmuxIndex: '1.0',
  command: 'codex',
  tool: 'codex',
}
function stub(...results) {
  const calls = []
  const inventory = new Inventory({
    run: async (file, argv, options) => {
      calls.push({ file, argv, ...options })
      const rows = results.shift()
      if (rows instanceof Error) throw rows
      return { stdout: 'Banner\r\n__AD_TERMINALS__' + JSON.stringify(rows) + '\r\n' }
    },
  })
  return { inventory, calls }
}

test('the terminal inventory preserves PTYs sharing one pts name and cannot send keys', async () => {
  const { inventory, calls } = stub([command, pane])
  const [rows, second, info] = await Promise.all([
    inventory.list(host),
    inventory.list(host),
    inventory.show(host, pane.id),
  ])
  assert.deepEqual(rows, second)
  assert.equal(rows.length, 2)
  assert.ok(rows.every((row) => row.external && row.readOnly))
  assert.equal(info.tmuxName, pane.tmuxName)
  assert.match(rows[0].title, /AGY.*Trial.*pts\/0/)
  assert.equal(inventory.send, undefined)
  const text = await inventory.output(host, command.id)
  assert.match(text, /VS Code.*pts\/0/)
  assert.match(text, /agy.*721/)
  assert.match(text, /原窗口/)
  assert.equal(calls.length, 1)
  const { file, argv, input } = calls[0]
  assert.ok(file.endsWith('OpenSSH\\ssh.exe'))
  for (const option of [
    '-T',
    '-a',
    '-x',
    'ClearAllForwardings=yes',
    'BatchMode=yes',
    'StrictHostKeyChecking=yes',
    'PermitLocalCommand=no',
    'RemoteCommand=none',
  ])
    assert.ok(argv.includes(option))
  assert.deepEqual(argv.slice(-3), ['--', 'dev-a', 'exec python3 -I -S -'])
  assert.doesNotMatch(input, /\/cmdline|\/environ|os\.environ|\/fd\/|\/dev\/pts|send-keys|attach-session/)
})

test('only the fresh matching pane returns its on-demand snapshot', async () => {
  const { inventory, calls } = stub(
    [{ ...pane, output: 'not requested' }],
    [{ ...pane, output: '\x1b[31m进度\x1b[0m\r\n继续' }],
    [{ ...pane, tmuxPane: '%99', output: 'new pane' }],
  )
  const [row] = await inventory.list(host)
  assert.equal(row.output, undefined)
  assert.equal(await inventory.output(host, pane.id), '进度\n继续')
  assert.equal(calls[1].argv.at(-1), 'exec python3 -I -S - ' + pane.id)
  assert.equal(calls[0].input, calls[1].input)
  await assert.rejects(inventory.output(host, pane.id), /窗格/)
})

test('targets and IDs are validated before SSH and inventories stay scoped to their hosts', async () => {
  const { inventory, calls } = stub([command], [], new Error('offline'), [pane])
  for (const alias of ['-x', 'a b', 'bad;command', 'a\nb', '*', ''])
    await assert.rejects(inventory.list({ ...host, alias }))
  for (const id of ['ext-121-3;sh', '1', 'ext-a', '-', 'ext-23-52\n'])
    await assert.rejects(inventory.output(host, id))
  assert.equal(calls.length, 0)
  assert.equal((await inventory.list(host)).length, 1)
  await assert.rejects(inventory.show({ ...host, alias: 'dev-b' }, command.id), /已结束/)
  await assert.rejects(inventory.list({ ...host, alias: 'dev-c' }), /offline/)
  assert.equal((await inventory.list({ ...host, alias: 'dev-c' }))[0].id, pane.id)
})

test('malformed identities cannot be used to fetch another pane', async () => {
  const { inventory } = stub([{ ...pane, leaderPid: 987 }], [{ ...pane, tty: '/dev/tty' }], null)
  await assert.rejects(inventory.list(host), /身份/)
  await assert.rejects(inventory.list(host), /身份/)
  await assert.rejects(inventory.list(host), /终端列表/)
})

test('projects with one alias use the longest directory match and discard removed hosts and late errors', async () => {
  const db = {
    hosts: [
      { ...host, id: 'one', path: '/repo' },
      { ...host, id: 'two', path: '/srv/app' },
      { ...host, id: 'three', path: '/srv/app/sub' },
    ],
  }
  const request = Promise.withResolvers()
  const fleet = new Fleet(db, { list: () => request.promise })
  fleet.byHost.set(
    host.alias,
    ['/srv/app/sub/src', '/srv/app/sub2', '/srv/apple'].map((path) => ({ path })),
  )
  assert.deepEqual(
    fleet.rows.map((row) => row.hostId),
    ['three', 'two', 'one'],
  )
  fleet.errors.set(host.alias, 'offline')
  const old = fleet.poll()
  db.hosts = []
  await fleet.poll()
  request.reject(Error('late'))
  await old
  assert.equal(fleet.errors.size + fleet.byHost.size + fleet.pending.size, 0)
})

test('manual poll, host refresh and sessions bypass the cache and replace closed terminals immediately', async () => {
  const h = { ...host, id: 'one' }
  const { inventory, calls } = stub([command], [], [pane], [])
  const fleet = new Fleet({ hosts: [h, { ...h, id: 'two' }] }, inventory)
  await fleet.poll()
  await fleet.poll()
  assert.equal(calls.length, 1)
  assert.equal(fleet.rows[0].id, command.id)
  await fleet.poll({ fresh: true })
  assert.deepEqual(fleet.rows, [])
  await assert.rejects(inventory.show(h, command.id), /已结束/)
  assert.equal(calls.length, 2)
  await fleet.refresh(h, { fresh: true })
  assert.equal(fleet.rows[0].id, pane.id)
  const native = { id: 'native' }
  const sessions = await fleet.sessions(h, { list: async () => [native] }, { fresh: true })
  assert.deepEqual(sessions, [native])
  assert.equal(calls.length, 4)
  assert.deepEqual(await inventory.list(h), [])
  assert.equal(calls.length, 4)
})

test('a late poll or its error cannot restore closed rows or evict a newer forced scan', async () => {
  for (const lateError of [false, true]) {
    const scans = []
    const inventory = new Inventory({
      run: () => new Promise((resolve, reject) => scans.push({ resolve, reject })),
    })
    const fleet = new Fleet({ hosts: [host] }, inventory)
    const old = fleet.refresh(host)
    const recent = fleet.refresh(host, { fresh: true })
    const concurrent = fleet.refresh(host, { fresh: true })
    assert.equal(scans.length, 2)
    scans[1].resolve('__AD_TERMINALS__[]')
    await Promise.all([recent, concurrent])
    if (lateError) scans[0].reject(Error('previous connection lost'))
    else scans[0].resolve('__AD_TERMINALS__' + JSON.stringify([command]))
    assert.deepEqual(await old, [])
    assert.deepEqual(fleet.rows, [])
    assert.equal(fleet.errors.size, 0)
    assert.deepEqual(await inventory.list(host), [])
    assert.equal(scans.length, 2)
  }
})

test('failed manual scans mark old terminals stale and a successful empty scan clears them', async () => {
  const { inventory, calls } = stub([command], Error('offline'), [])
  const fleet = new Fleet({ hosts: [host] }, inventory)
  await fleet.poll()
  await fleet.poll({ fresh: true })
  assert.equal(fleet.errors.get(host.alias), 'offline')
  assert.equal(fleet.rows[0].stale, true)
  await fleet.poll()
  assert.deepEqual(fleet.rows, [])
  assert.equal(fleet.errors.size, 0)
  assert.equal(calls.length, 3)
})

// Execute the actual inspector against synthetic /proc and tmux data. All OS
// and subprocess boundaries are mocked before scan(), including its pane probe.
test(
  'Linux scanner correlates tmux by SID, picks the native CLI through a wrapper and preserves distinct containers',
  { skip: process.env.AD_NATIVE_TEST !== '1' },
  async () => {
    let script
    const inventory = new Inventory({
      run: async (file, args, { input }) => {
        script = input.split("if __name__ == '__main__':")[0]
        return '__AD_TERMINALS__[]'
      },
    })
    await inventory.list(host)
    const scenario = String.raw`
from types import SimpleNamespace
import io, contextlib
assert tool('antigravity-cli') == 'antigravity'
PROCS = '/fake-procs'
pts0=136 << 8
# PID, command, parent, own SID and group, foreground process group, device.
data = [
 (100,'node',1,100,100,-1,0),
 (101,'bash',100,101,101,102,pts0),
 (102,'python3',101,101,102,102,pts0),
 (103,'codex',102,101,102,102,pts0),
 (104,'opencode',101,101,104,102,pts0),
 (201,'bash',1,201,201,201,pts0),
 (301,'bash',1,301,301,303,pts0),
 (303,'agy',301,301,303,303,pts0),
 (401,'python3',303,401,401,401,pts0+13),
 (501,'codex',1,501,501,501,0),
 (601,'other-user',1,601,601,601,pts0+14),
]
files={}
for pid,cmd,ppid,sid,group,fg,device in data:
    fields = [pid,'('+cmd+')','S',ppid,group,sid,device,fg]+[0]*13+[pid*100]
    files['/fake-procs/%d/stat'%pid] = ' '.join(map(str,fields)).encode('ascii')
os.scandir=lambda path: contextlib.nullcontext([SimpleNamespace(name=str(row[0])) for row in data])
os.getpid=lambda: 701
os.stat=lambda path: SimpleNamespace(st_uid=UID+int(path.endswith('/601')))
os.lstat=lambda path: SimpleNamespace(st_mode=0)
os.readlink=lambda path: '/home/x/.vscode-server/bin/node' if path.endswith('/100/exe') else '/home/x/project'
def open(path,*args):
    if path==PROCS+'/stat':
        return io.StringIO('btime 1760000000\n')
    return io.BytesIO(files[path])
def tmux(socket,op,*args):
    if op=='list-panes':return '201\t%9\t0.1\t0\ttmux-one\n'
    if op=='display-message':return '201\n'
    if op=='capture-pane':return 'progress'
    raise AssertionError('Unexpected tmux method')
results=scan('')
assert all('output' not in row for row in results)
assert scan('ext-201-20100')[0]['output']=='progress'
assert scan('ext-101-10100')[0]['source']=='vscode'
assert scan('ext-101-10100')[0].get('output') is None
assert scan('ext-101-88888')==[]
data.append((202,'nvitop',201,201,201,201,pts0))
files['/fake-procs/202/stat']=b'202 (nvitop) S 201 201 201 '+str(pts0).encode()+b' 201 '+b'0 '*13+b'20200'
assert scan('ext-201-20100')[0]['command']=='nvitop'
# WSL gives the scanner and some background daemons controlling PTYs.
# Keep the real PTY if even one process has interactive or unknown FDs.
extra=[
 (701,'python3',1,701,701,701,pts0+15),
 (702,'codex',1,702,702,702,pts0+16),
 (703,'codex',1,703,703,703,pts0+17),
 (704,'agy',1,704,704,704,pts0+18),
 (705,'opencode',1,705,705,705,pts0+19),
 (706,'bash',1,706,706,707,pts0+20),
 (707,'codex',706,706,707,707,pts0+20),
 (708,'codex',1,708,708,708,pts0+21),
 (709,'bash',1,709,709,709,pts0+22),
]
data.extend(extra)
for pid,cmd,ppid,sid,group,fg,device in extra:
    fields = [pid,'('+cmd+')','S',ppid,group,sid,device,fg]+[0]*13+[pid*100]
    files['/fake-procs/%d/stat'%pid] = ' '.join(map(str,fields)).encode('ascii')
def fds(path):
    if path.endswith('/708/fd'):
        raise PermissionError()
    return ['0','1','2','3']
def fd_link(path):
    if '/fd/' not in path:
        return '/home/x/project'
    pid,fd=map(int,re.search(r'(\d+)/fd/(\d+)$',path).groups())
    if pid in (701,703) or pid==709 and fd==3:
        raise PermissionError()
    if pid==704 and fd==0 or pid==706:
        return '/dev/pts/18'
    if pid==705 and fd==3:
        return '/dev/tty'
    return 'pipe:[1234]'
os.listdir=fds
os.readlink=fd_link
after={r['leaderPid']:r for r in scan('') if r['leaderPid']>=701}
assert set(after)=={703,704,705,706,708,709}, after
assert after[706]['pid']==707
assert after[704]['tool']=='antigravity'
assert after[705]['tool']=='opencode'
assert scan('ext-702-70200')==[]
print(json.dumps(results))
`
    const windows = process.platform === 'win32'
    const data = JSON.parse(
      execFileSync(
        windows ? 'wsl.exe' : 'python3',
        windows ? ['-d', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-'] : ['-I', '-S', '-'],
        { input: script + scenario, encoding: 'utf8', windowsHide: true, timeout: 15000 },
      ),
    )
    assert.equal(data.length, 4)
    assert.equal(data.filter((x) => x.tty === 'pts/0').length, 3)
    const [child, agy, tmux, codex] = data
    assert.equal(child.parentAgent, 'antigravity')
    assert.equal(agy.tool, 'antigravity')
    assert.equal(tmux.tmuxName, 'tmux-one')
    assert.equal(tmux.status, 'idle')
    assert.equal(codex.pid, 103)
    assert.equal(codex.leaderPid, 101)
    assert.equal(codex.source, 'vscode')
  },
)
