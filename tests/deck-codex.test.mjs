import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Deck } from '../lib/deck.mjs'
import { codexReview } from '../lib/deck-codex.mjs'

const wsl = { kind: 'wsl', alias: 'Ubuntu' }
const ssh = { kind: 'ssh', alias: 'example' }
const job = {
  title: '示例',
  tool: 'codex',
  path: "/project's sample",
  model: 'gpt-6.3-astra',
  effort: 'xhigh',
  prompt: '不应出现在命令行的差异\n$(echo SECRET) --yolo',
}

test('pinned Codex launches pass explicit model and effort to Deck and return only verified settings', async () => {
  let calls = 0
  const deck = new Deck({
    run(file, argv, { input }) {
      calls++
      assert.match(file, /wsl\.exe$/)
      assert.equal(input, job.prompt)
      assert.ok(!argv.join(' ').includes('SECRET'))
      const fields = argv.slice(argv.indexOf('launch'))
      assert.deepEqual(fields.slice(0, 9), [
        'launch',
        job.path,
        '-c',
        'codex',
        '--model',
        job.model,
        '--effort',
        job.effort,
        '--wrapper',
      ])
      assert.match(fields[9], /\{command\}$/)
      assert.ok(!fields[9].includes(job.path))
      const mismatch = [
        {},
        { model: 'other' },
        { model_id: 'other' },
        { effort: 'low' },
        { wrapper: '' },
        { tool: 'agy' },
      ]
      return JSON.stringify({ id: 'demo', ...job, wrapper: fields[9], ...mismatch[calls - 1] })
    },
  })
  const row = await deck.launch(wsl, job)
  assert.equal(row.model, job.model)
  assert.equal(row.effort, job.effort)
  assert.ok(!('prompt' in row || 'wrapper' in row))
  for (let i = 0; i < 5; i++) await assert.rejects(deck.launch(wsl, job), /未确认/)
  assert.equal(calls, 6)
})

test('model and effort must be an allowed pair, never silently dropped or passed to another tool', async () => {
  const deck = new Deck({
    run() {
      throw Error('unexpected launch')
    },
  })
  for (const invalid of [{ model: '' }, { model: 'auto' }, { effort: '--yolo' }, { effort: undefined }]) {
    await assert.rejects(deck.launch(ssh, { ...job, ...invalid }), /模型和推理强度/)
    await assert.rejects(deck.review(wsl, { ...job, ...invalid }), /模型和推理强度/)
  }
  await assert.rejects(deck.launch(ssh, { ...job, tool: 'agy', agyAccount: 'alternate' }), /只有 Codex/)
  await assert.rejects(deck.review(ssh, { ...job, path: '/dir/../wrong' }), /绝对项目路径/)
})

test('SSH and WSL reviews keep material on stdin, propagate cancellation and withhold raw errors', async () => {
  const controller = new AbortController()
  const signal = controller.signal
  let calls = 0
  const deck = new Deck({
    run(file, argv, opts) {
      calls++
      assert.equal(opts.input, job.prompt)
      assert.equal(opts.signal, signal)
      assert.ok(!argv.join(' ').includes('SECRET'))
      if (file.endsWith('ssh.exe')) {
        assert.ok(argv.includes('StrictHostKeyChecking=yes'))
        assert.equal(argv.at(-2), ssh.alias)
        assert.match(argv.at(-1), /^exec bash -lc /)
      } else assert.deepEqual(argv.slice(-3), [job.path, job.model, job.effort])
      if (calls === 3) throw Object.assign(Error('SENSITIVE'), { stderr: job.prompt, stdout: job.prompt })
      if (calls === 4) return 'invalid output'
      return 'login banner\n__DECK_DISPATCH_RESULT__\n' + JSON.stringify('结论\n证据')
    },
  })
  const options = { ...job, signal }
  for (const host of [ssh, wsl]) assert.equal(await deck.review(host, options), '结论\n证据')
  await assert.rejects(
    deck.review(ssh, options),
    (e) => !/SENSITIVE|SECRET/.test(e.message) && /审查失败/.test(e.message),
  )
  await assert.rejects(deck.review(ssh, options), /有效/)
  controller.abort()
  await assert.rejects(deck.review(ssh, options), { name: 'AbortError' })
  assert.equal(calls, 4)
})

// Execute the actual Linux review script with a mocked process boundary. The
// test can neither launch a real CLI nor use an existing directory or login.
const simulation = String.raw`
import json, os, shutil, signal, subprocess, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
root = tempfile.TemporaryDirectory()
home = Path(root.name)
os.environ.clear()
os.environ.update(HOME=str(home),USERPROFILE=str(home),OPENAI_API_KEY='SECRET',CODEX_HOME='wrong')
project = home/'project'
project.mkdir()
sys.argv = ['review',str(project),'gpt-6.2-sol','high']
shutil.which = lambda *a,**k: '/synthetic/codex'
is_abs = os.path.isabs
os.path.isabs = lambda path: path=='/synthetic/codex' or is_abs(path)
signal.SIGHUP = 1
signal.signal = lambda *a: None
mktemp = tempfile.TemporaryDirectory
tempfile.TemporaryDirectory = lambda prefix,dir: mktemp(prefix=prefix,dir=str(home))
def fake(cmd,env,cwd,**kwargs):
    assert cmd[0] == '/synthetic/codex' and 'exec' in cmd and cmd[-1] == '-'
    assert cmd[cmd.index('--model')+1] == 'gpt-6.2-sol' and 'model_reasoning_effort="high"' in cmd
    assert cmd[cmd.index('--sandbox')+1] == 'read-only' and 'approval_policy="never"' in cmd
    assert '--strict-config' in cmd and '--ignore-user-config' in cmd and '--ignore-rules' in cmd
    assert '--ephemeral' in cmd and 'history.persistence="none"' in cmd and 'project_doc_max_bytes=0' in cmd
    assert 'mcp_servers={}' in cmd and 'web_search="disabled"' in cmd
    for flag in ('shell_tool','unified_exec','multi_agent','multi_agent_v2','plugins','hooks','memories','code_mode'):
        assert 'features.'+flag+'=false' in cmd
    assert env['CODEX_HOME'] == str(home/'.codex') and 'OPENAI_API_KEY' not in env
    assert Path(cwd) != project and str(project) not in cmd
    model = json.loads((Path(cwd)/'models.json').read_text())['models'][0]
    assert model['shell_type']=='disabled' and model['apply_patch_tool_type'] is None
    assert model['slug']=='gpt-6.2-sol' and model['default_reasoning_level']=='high'
    events = [dict(type='thread.started'),dict(type='turn.started')]
    def reconnect(n):
        return dict(type='error',message=f'Reconnecting... {n}/5 (stream disconnected before completion: error sending request)')
    if mode.startswith('retry'):
        events.append(reconnect(2 if mode == 'retry-ws' else 1))
        if mode == 'retry-ok': events.append(reconnect(2))
        if mode == 'retry-gap': events.append(reconnect(3))
        if mode == 'retry-fatal': events.append(dict(type='error', message='Forbidden'))
        if mode == 'retry-invalid': events[2]['message'] += '\nPRIVATE'
        if mode == 'retry-extra': events[2]['code'] = 401
        if mode == 'retry-tool': events.append(dict(type='item.started', item=dict(type='command_execution')))
    events.append(dict(type='item.completed',item=dict(type='reasoning',text='PRIVATE')))
    if mode == 'retry-late': events.append(reconnect(2))
    if mode not in ('ok','partial') and not mode.startswith('retry'):
        events.append(dict(type='item.started',item=dict(type=mode)))
    events.append(dict(type='item.completed',item=dict(type='agent_message',text='result')))
    if mode == 'retry-multiple': events.append(events[-1])
    if mode not in ('partial','retry-partial'): events.append(dict(type='turn.completed'))
    return SimpleNamespace(returncode=0,stdout=b'\n'.join(json.dumps(e).encode() for e in events))
subprocess.run = fake
`

test('isolated reviewer forbids shell and patch tools and rejects incomplete or tool-bearing turns', () => {
  for (const mode of [
    'ok',
    'command_execution',
    'file_change',
    'mcp_tool_call',
    'partial',
    'retry-ok',
    'retry-ws',
    'retry-gap',
    'retry-late',
    'retry-fatal',
    'retry-invalid',
    'retry-extra',
    'retry-tool',
    'retry-multiple',
    'retry-partial',
  ]) {
    const success = mode === 'ok' || mode === 'retry-ok' || mode === 'retry-ws'
    const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', '-B', '-'], {
      input: simulation + '\nmode=' + JSON.stringify(mode) + '\n' + codexReview,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    })
    assert.equal(run.status, success ? 0 : 35, mode + ' ' + run.stderr)
    assert.equal(
      run.stdout.replaceAll('\r\n', '\n').trim(),
      success ? '__DECK_DISPATCH_RESULT__\n"result"' : '',
    )
  }
})
