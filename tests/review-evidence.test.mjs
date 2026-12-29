import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  linkSync,
  truncateSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { assertReviewSafe, captureBaseline, collectEvidence } from '../lib/review-evidence.mjs'

const host = { kind: 'ssh', alias: 'review-sample' }
const wsl = { kind: 'wsl', alias: 'Ubuntu' }
const python = process.platform === 'win32' ? 'python' : 'python3'
const blocked = (pattern) => (e) => e.code === 'EVIDENCE' && pattern.test(e.message)

function fixture(t, gitProject = true) {
  const parent = realpathSync.native(tmpdir())
  const cwd = mkdtempSync(join(parent, 'ad-review-test-'))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(cwd)), parent)
    assert.match(basename(cwd), /^ad-review-test-/)
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, 'no-config') })
  const run = (cmd, args, input) =>
    execFileSync(cmd, args, {
      cwd,
      env,
      input,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
    })
  const git = (...args) =>
    run('git', [
      '-c',
      'user.name=Review Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ])
  const write = (name, text) => writeFileSync(join(cwd, name), text)
  if (gitProject) {
    git('init', '-q')
    write('initial.js', 'const initial = 1\n')
    write('second.js', 'old value\n')
    write('.gitignore', 'ignored.tmp\n')
    git('add', '.')
    git('commit', '-q', '-m', 'initial snapshot')
  }
  const path = cwd.replaceAll('\\', '/').replace(/^[a-z]:/i, '')
  const execute = async (_, __, input) => run(python, ['-I', '-S', '-'], input)
  const capture = (who = host) => captureBaseline(who, path, execute)
  const collect = (base, who = host) => collectEvidence(who, path, base, execute)
  return { cwd, path, capture, collect, write, git, execute }
}

test('fixed isolated SSH and WSL readers never interpolate project paths or expose transport errors', async () => {
  const calls = []
  const path = "/tmp/sample '$(ignored)'"
  for (const h of [host, wsl])
    await assert.rejects(
      captureBaseline(h, path, async (exe, argv, input) => {
        calls.push([exe, argv])
        assert.ok(!input.includes(path))
        throw Error('do not disclose')
      }),
      blocked(/^未能完整读取/),
    )
  const [[ssh, args], [wslExe, wslArgs]] = calls
  assert.match(ssh, /OpenSSH\\ssh\.exe$/)
  assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'))
  assert.deepEqual(args.slice(-3), ['--', host.alias, 'exec python3 -I -S -'])
  assert.match(wslExe, /wsl\.exe$/)
  assert.deepEqual(wslArgs, ['-d', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-'])
  for (const h of [{ kind: 'ssh', alias: '-x' }, { kind: 'wsl', alias: 'other' }, { kind: 'other' }])
    await assert.rejects(captureBaseline(h, path), blocked(/目标/))
  for (const p of ['', '/', '/project/../other', 'relative', '/project\n'])
    await assert.rejects(captureBaseline(host, p), blocked(/目标/))
})

test('review input checks include the full goal and paths but allow public version fingerprints', () => {
  const commit = 'a3f09'.repeat(8)
  const checksum = 'b121f09a'.repeat(8)
  assertReviewSafe('检查 ' + commit + ' 的校验值 ' + checksum, ['docs/project/review-files/test.js'])
  assert.throws(() => assertReviewSafe('目标'.repeat(1800) + ' token=' + commit), blocked(/凭据/))
  assert.throws(() => assertReviewSafe('测试', ['safe.js', 'src/.env.local']), blocked(/路径/))
  assert.throws(() => assertReviewSafe('Bearer abcd'), blocked(/凭据/))
  for (const key of ['+ssh-ed25519 abc/def', '-ssh-rsa xyz', '+ssh-ed25519 AAAA/ffff test'])
    assert.throws(() => assertReviewSafe('patch\n' + key), blocked(/凭据/))
})

test('Git delivers one cumulative patch with committed, staged, deleted and untracked files, without writing', async (t) => {
  const f = fixture(t)
  const base = await f.capture()
  assert.equal(base.kind, 'git')
  assert.deepEqual(base.existing, [])
  const none = await f.collect(base)
  assert.equal(none.diff, '')
  assert.deepEqual(none.files, [])
  f.write('initial.js', 'const initial = 2\n')
  f.git('add', 'initial.js')
  f.git('commit', '-q', '-m', 'intermediate')
  f.write('initial.js', 'const initial = 3\n')
  f.write('staged file.ts', 'new staged line\n')
  f.git('add', 'staged file.ts')
  unlinkSync(join(f.cwd, 'second.js'))
  f.write('新增.js', 'another value')
  f.write('ignored.tmp', 'not reviewed')
  const index = readFileSync(join(f.cwd, '.git/index'))
  const result = await f.collect(JSON.parse(JSON.stringify(base)))
  assert.deepEqual(result.files, ['initial.js', 'second.js', 'staged file.ts', '新增.js'])
  assert.match(result.diff, /-const initial = 1\n\+const initial = 3/)
  assert.match(result.diff, /deleted file mode.*-old value/s)
  assert.match(result.diff, /\+new staged line/)
  assert.match(result.diff, /\+another value\n\\ No newline at end of file/)
  assert.doesNotMatch(result.diff, /not reviewed|initial = 2/)
  assert.notEqual(result.head, result.baseHead)
  assert.deepEqual(readFileSync(join(f.cwd, '.git/index')), index)
  assert.deepEqual(await f.collect(base), result)
  f.write('initial.js', 'const initial = 4\n')
  assert.notEqual((await f.collect(base)).version, result.version)
  await assert.rejects(f.collect(base, wsl), blocked(/基线/))
  await assert.rejects(f.collect({ ...base, head: result.head }), blocked(/基线/))
})

test('Git CRLF conversion keeps a one-line change small before and after staging and detects divergence', async (t) => {
  for (const attrs of [false, true]) {
    const f = fixture(t)
    if (attrs) f.write('.gitattributes', 'initial.js text eol=crlf\n')
    else f.git('config', 'core.autocrlf', 'true')
    const prefix = 'unchanged line\n'.repeat(3500)
    f.write('initial.js', prefix + 'old\n')
    f.git('add', '.')
    f.git('commit', '-qm', 'before')
    const edit = (line) => f.write('initial.js', (prefix + line + '\n').replaceAll('\n', '\r\n'))
    edit('old')
    const base = await f.capture()
    edit('new')
    const result = await f.collect(base)
    assert.match(result.diff, /-old\n\+new\n/)
    assert.ok(result.diff.length < 300)
    f.git('-c', 'core.autocrlf=true', 'add', 'initial.js')
    assert.deepEqual(await f.collect(base), result)
    edit('other')
    await assert.rejects(f.collect(base), blocked(/暂存区/))
  }
})

test('CRLF is preserved without conversion and for -text or existing auto-detected CRLF blobs', async (t) => {
  const f = fixture(t)
  f.write('legacy.js', 'before\r\n')
  f.git('add', 'legacy.js')
  f.git('commit', '-qm', 'before')
  const plain = await f.capture()
  f.write('initial.js', 'raw\r\n')
  assert.match((await f.collect(plain)).diff, /\+raw\r\n/)
  f.write('initial.js', 'const initial = 1\n')
  f.write('.gitattributes', 'initial.js -text\nlegacy.js text=auto\n')
  f.git('config', 'core.autocrlf', 'true')
  f.git('add', '.gitattributes')
  f.git('commit', '-qm', 'attributes')
  const base = await f.capture()
  f.write('initial.js', 'raw\r\n')
  f.write('legacy.js', 'after\r\n')
  const result = await f.collect(base)
  assert.match(result.diff, /\+raw\r\n/)
  assert.match(result.diff, /-before\r\n\+after\r\n/)
})

test('a tracked directory replaced with a regular file includes the deletion and addition', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.cwd, 'folder'))
  f.write('folder/file', 'old\n')
  f.git('add', 'folder/file')
  f.git('commit', '-qm', 'folder')
  const base = await f.capture()
  unlinkSync(join(f.cwd, 'folder/file'))
  rmSync(join(f.cwd, 'folder'), { recursive: true })
  f.write('folder', 'new\n')
  assert.deepEqual((await f.collect(base)).files, ['folder', 'folder/file'])
})

test('untouched dirty files never enter a patch and edits to them block the whole review', async (t) => {
  const f = fixture(t)
  f.write('second.js', 'older change\n')
  f.write('old.txt', 'unrelated\n')
  const base = await f.capture()
  assert.doesNotMatch(JSON.stringify(base), /old\.txt|second\.js|older change|unrelated/)
  f.write('initial.js', 'approved code\n')
  const output = await f.collect(base)
  assert.deepEqual(output.files, ['initial.js'])
  assert.doesNotMatch(output.diff, /older change|unrelated/)
  f.write('old.txt', 'changed by someone')
  await assert.rejects(f.collect(base), blocked(/无法隔离/))
})

test('Git skips clean tracked content but checks large untracked files and worktree changes', async (t) => {
  const f = fixture(t)
  const large = (name) => {
    f.write(name, '')
    truncateSync(join(f.cwd, name), 32 * 1024 * 1024 + 1)
  }
  large('stable.bin')
  f.git('add', 'stable.bin')
  f.git('commit', '-q', '-m', 'large unchanged fixture')
  const base = await f.capture()
  assert.deepEqual(base.existing, [])
  f.write('initial.js', 'const initial = 2\n')
  assert.deepEqual((await f.collect(base)).files, ['initial.js'])
  large('new.bin')
  await assert.rejects(f.collect(base), blocked(/过大/))
  await assert.rejects(f.capture(), blocked(/过大/))
  unlinkSync(join(f.cwd, 'new.bin'))
  truncateSync(join(f.cwd, 'stable.bin'), 32 * 1024 * 1024 + 2)
  await assert.rejects(f.collect(base), blocked(/过大/))
})

test('Git refuses index flags which can hide edits from worktree checks', async (t) => {
  const f = fixture(t)
  const base = await f.capture()
  f.git('update-index', '--assume-unchanged', 'initial.js')
  f.write('initial.js', 'hidden edit\n')
  await assert.rejects(f.collect(base), blocked(/暂存区/))
  f.git('update-index', '--no-assume-unchanged', 'initial.js')
  f.git('update-index', '--skip-worktree', 'initial.js')
  await assert.rejects(f.capture(), blocked(/暂存区/))
})

test('Git reads raw bytes without project filters, external diffs, textconv or fsmonitor hooks', async (t) => {
  const f = fixture(t)
  f.write('.gitattributes', '*.js filter=sample diff=sample\n')
  f.git('add', '.gitattributes')
  f.git('commit', '-q', '-m', 'attributes')
  const trap = 'echo invoked > invoked.txt'
  for (const key of ['diff.external', 'diff.sample.command', 'diff.sample.textconv', 'core.fsmonitor'])
    f.git('config', key, trap)
  const base = await f.capture()
  f.write('initial.js', 'review plain text\n')
  const expected = await f.collect(base)
  assert.deepEqual(expected.files, ['initial.js'])
  assert.match(expected.diff, /\+review plain text/)
  for (const key of ['filter.sample.clean', 'filter.sample.smudge', 'filter.sample.process'])
    f.git('config', key, trap)
  assert.deepEqual(await f.collect(base), expected)
  assert.equal(existsSync(join(f.cwd, 'invoked.txt')), false)
})

test('a subproject only contributes its own changes including empty new files', async (t) => {
  const f = fixture(t)
  mkdirSync(join(f.cwd, 'nested'))
  f.write('nested/item.txt', 'old\n')
  f.git('add', 'nested')
  f.git('commit', '-q', '-m', 'nested')
  const path = f.path + '/nested'
  const base = await captureBaseline(host, path, f.execute)
  f.write('second.js', 'unrelated change\n')
  f.write('nested/item.txt', 'new\n')
  f.write('nested/empty.txt', '')
  const result = await collectEvidence(host, path, base, f.execute)
  assert.deepEqual(result.files, ['empty.txt', 'item.txt'])
  assert.match(result.diff, /-old\n\+new/)
  assert.doesNotMatch(result.diff, /unrelated change|No newline/)
})

test('directory baselines allow new files and verifiable appends; rewrites require an independent base', async (t) => {
  const f = fixture(t, false)
  f.write('first.txt', 'old\n')
  f.write('other.txt', 'not reviewed\n')
  const base = await f.capture(wsl)
  assert.equal(base.kind, 'directory')
  assert.doesNotMatch(JSON.stringify(base), /other\.txt|not reviewed/)
  assert.equal((await f.collect(base, wsl)).diff, '')
  f.write('first.txt', 'old\nappended\n')
  f.write('new.txt', 'created\n')
  const review = await f.collect(base, wsl)
  assert.deepEqual(review.files, ['first.txt', 'new.txt'])
  assert.match(review.diff, /\+appended/)
  assert.doesNotMatch(review.diff, /not reviewed/)
  f.write('first.txt', 'rewritten')
  await assert.rejects(f.collect(base, wsl), blocked(/无法隔离/))
})

test('secrets, binary files, links and excessive patches refuse the whole output, including the final lines', async (t) => {
  const f = fixture(t, false)
  const base = await f.capture()
  f.write('a.txt', 'ordinary text')
  for (const [name, content, pattern] of [
    ['.env.local', 'private value', /敏感路径/],
    ['id_rsa', 'private value', /敏感路径/],
    ['z.txt', 'line\n'.repeat(9000) + 'password=never-share\n', /凭据/],
    ['z.txt', '-----BEGIN PRIVATE KEY-----', /凭据/],
    ['z.txt', Buffer.from([0, 1, 2]), /二进制/],
    ['z.txt', Buffer.from([0xff, 0xfe]), /二进制/],
    ['z.txt', 'more lines\n'.repeat(6100), /过大/],
  ]) {
    f.write(name, content)
    await assert.rejects(f.collect(base), blocked(pattern))
    unlinkSync(join(f.cwd, name))
  }
  linkSync(join(f.cwd, 'a.txt'), join(f.cwd, 'hardlink.txt'))
  await assert.rejects(f.collect(base), blocked(/链接/))
})

test('rejects removed secrets, branch changes, and incompatible staged content', async (t) => {
  const f = fixture(t)
  f.write('initial.js', 'password=private-value\n')
  f.git('add', 'initial.js')
  f.git('commit', '-q', '-m', 'example fixture')
  const base = await f.capture()
  f.write('initial.js', 'removed\n')
  await assert.rejects(f.collect(base), blocked(/凭据/))
  f.git('add', 'initial.js')
  f.write('initial.js', 'different staged state\n')
  await assert.rejects(f.collect(base), blocked(/暂存区/))
  f.git('switch', '-q', '-c', 'other-branch')
  await assert.rejects(f.collect(base), blocked(/身份/))
})
