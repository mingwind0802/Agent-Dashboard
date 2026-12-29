import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { DeepSeek } from '../lib/deepseek.mjs'
import { deliveryKey } from '../lib/delivery.mjs'
import { Dispatch, fresh } from '../lib/dispatch.mjs'
import { requestedModel, selectModel, SOL } from '../lib/model-policy.mjs'
import { captureBaseline, collectEvidence } from '../lib/review-evidence.mjs'
import { ReviewFlow } from '../lib/review-flow.mjs'

// Native WSL and Git only. No login shell, user Git configuration, real
// credentials, model processes, provider requests or shared Deck sessions.
function repository(context) {
  const exe = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')
  const wsl = (args, input) =>
    execFileSync(exe, ['-d', 'Ubuntu', '--exec', ...args], {
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    })
  const root = wsl(['/usr/bin/mktemp', '-d', '/tmp/ad-review-test-XXXXXXXXXXXX']).trim()
  assert.match(root, /^\/tmp\/ad-review-test-[a-zA-Z0-9]{12}$/)
  context.after(() => {
    assert.equal(wsl(['/usr/bin/realpath', '-e', root]).trim(), root)
    wsl(['/usr/bin/rm', '-rf', '--one-file-system', '--', root])
  })
  const path = root + '/repo'
  const env = [
    '/usr/bin/env',
    '-i',
    'PATH=/usr/bin:/bin',
    'LANG=C.UTF-8',
    'HOME=' + root,
    'GIT_CONFIG_GLOBAL=/dev/null',
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_TERMINAL_PROMPT=0',
    'GIT_AUTHOR_NAME=Fixture',
    'GIT_AUTHOR_EMAIL=fixture@example.invalid',
    'GIT_COMMITTER_NAME=Fixture',
    'GIT_COMMITTER_EMAIL=fixture@example.invalid',
  ]
  const git = (...args) => wsl([...env, '/usr/bin/git', '-C', path, ...args]).trimEnd()
  const write = (label) =>
    wsl([...env, '/usr/bin/tee', path + '/button.py'], 'def label(count):\n    return ' + label + '\n')
  const check = (empty) =>
    wsl(
      [...env, '/usr/bin/python3', '-I', '-S', '-B', '-', path + '/button.py', empty],
      "import runpy, sys\nlabel = runpy.run_path(sys.argv[1])['label']\n" +
        "assert label(0) == sys.argv[2] and label(1) == 'Save'\n",
    )
  wsl([...env, '/usr/bin/mkdir', path])
  git('init', '--quiet', '--template=', '--initial-branch=main')
  write('"Submit"')
  git('add', '--', 'button.py')
  git('commit', '--quiet', '-m', 'Initial fixture')
  return { path, git, write, check }
}

test(
  'WSL Git · 真实差异经离线独立审查退回原会话，修复后重新审查并由用户验收',
  { skip: process.env.AD_NATIVE_TEST === '1' ? false : '仅设置 AD_NATIVE_TEST=1 时运行' },
  async (context) => {
    assert.equal(process.platform, 'win32', 'Requires Windows with WSL Ubuntu')
    const { path, git, write, check } = repository(context)
    const baseHead = git('rev-parse', 'HEAD')
    const home = mkdtempSync(join(tmpdir(), 'ad-review-provider-'))
    context.after(() => rmSync(home, { recursive: true, force: true }))
    const requests = [],
      launches = [],
      sent = []
    const issue = '没有可保存项时仍提示保存'
    const fix = '数量为零时显示 Nothing to save 并复测两种数量'
    const deepseek = new DeepSeek(home, {
      crypt: async (_, decrypt) => (decrypt ? 'fixture-key-only' : 'fixture-protected'),
      request: async (_, options) => {
        const body = JSON.parse(options.body)
        const payload = JSON.parse(body.messages.at(-1).content.split('\n').at(-1))
        requests.push({ body, payload })
        const passed = payload.diff.includes('+    return "Save" if count else "Nothing to save"')
        const content = JSON.stringify({
          version: payload.version,
          verdict: passed ? 'pass' : 'fail',
          summary: passed ? '空列表与非空列表已有不同提示' : issue,
          findings: passed ? [] : [{ file: 'button.py', line: 2, issue, fix }],
        })
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] })
      },
    })
    await deepseek.configure({ key: 'fixture-key-only', enabled: true })

    const db = fresh()
    const host = Object.assign(db.hosts[0], { path, health: 'online', tools: ['codex'] })
    const pane = { id: 'fixture', tmuxName: 'fixture', path, tool: 'codex', status: 'running', output: '' }
    const deck = {
      async launch(h, args) {
        launches.push({ hostId: h.id, ...args })
        return { ...pane }
      },
      async show() {
        return { ...pane }
      },
      async output() {
        return pane.output
      },
      async send(h, id, text, options) {
        sent.push({ hostId: h.id, id, text, options })
        pane.status = 'running'
        return { send_id: 'fixture-repair', session_id: id, state: 'landed' }
      },
    }
    const flow = new ReviewFlow({
      deck,
      deepseek,
      tasks: db.tasks,
      captureBaseline,
      collectEvidence,
      selectModel,
      requestedModel,
      workerQuota: async () => ({ status: 'ok', week: { remaining: 72 } }),
    })
    const engine = new Dispatch({ deck, db, flow })
    const goal = '修复保存按钮文案，有数据时显示 Save，空列表显示 Nothing to save'
    await engine.chat({ hostId: host.id, text: goal, tool: 'codex' })
    const task = db.tasks[0]
    assert.equal(task.status, 'executing', task.dispatchIssue?.reason)
    assert.equal(launches[0].path, path)
    assert.equal(launches[0].model, SOL)
    assert.equal(task.audit.base.kind, 'git')
    assert.equal(task.audit.base.head, baseHead)
    const complete = async (turn) => {
      pane.output = 'DONE-' + turn + '\nfixture-private-report\nEND-' + turn
      pane.status = 'idle'
      await engine.tick()
    }

    const first = task.stages.at(-1).key
    write('"Save"')
    check('Save')
    await complete(first)
    assert.equal(task.status, 'executing', task.audit.reason)
    assert.equal(task.audit.state, 'fixing')
    assert.equal(task.audit.repairs, 1)
    assert.equal(requests.length, 1)
    assert.match(requests[0].payload.diff, /^\+    return "Save"$/m)
    assert.equal(deliveryKey(task), '')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].hostId, host.id)
    assert.equal(sent[0].id, pane.id)
    assert.equal(sent[0].options.idempotencyKey, task.id + '.repair.' + first)
    assert.ok(sent[0].text.includes(issue) && sent[0].text.includes(fix))
    const second = task.stages.at(-1).key
    assert.notEqual(second, first)
    assert.ok(sent[0].text.includes('DONE-' + second))
    await engine.tick()
    assert.equal(requests.length, 1)

    write('"Save" if count else "Nothing to save"')
    check('Nothing to save')
    await complete(second)
    assert.equal(task.status, 'done', task.audit.reason)
    assert.equal(task.audit.state, 'passed')
    assert.deepEqual(
      task.audit.rounds.map((r) => [r.turn, r.verdict]),
      [
        [first, 'fail'],
        [second, 'pass'],
      ],
    )
    assert.equal(requests.length, 2)
    assert.notEqual(requests[0].payload.version, requests[1].payload.version)
    for (const [i, { body, payload }] of requests.entries()) {
      assert.equal(body.model, 'deepseek-flash')
      assert.ok(!JSON.stringify(body).includes(path))
      assert.ok(!JSON.stringify(body).includes('fixture-private-report'))
      assert.equal(payload.goal, goal)
      assert.equal(payload.version, task.audit.rounds[i].version)
      assert.deepEqual(payload.files, ['button.py'])
      assert.match(payload.diff, /^-    return "Submit"$/m)
    }
    assert.equal(task.acceptedAt, undefined)
    const key = deliveryKey(task)
    assert.ok(key)
    await engine.acceptDelivery(task, key)
    assert.ok(task.acceptedAt)
    assert.equal(deliveryKey(task), '')
    assert.equal(launches.length, 1)
    assert.equal(sent.length, 1)
    assert.equal(requests.length, 2)
    assert.equal(git('rev-parse', 'HEAD'), baseHead)
    assert.equal(git('status', '--porcelain'), ' M button.py')
  },
)
