import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import listener from '../lib/powerline-quota.cjs'

const app = fileURLToPath(new URL('../', import.meta.url))
const work = basename(dirname(app)) === 'outputs' ? resolve(app, '../../work') : resolve('work')
const now = Date.parse('2026-12-29T10:00:00Z')
const iso = (seconds) => new Date(now + seconds * 1000).toISOString()
const { select } = listener

test('powerline selects four quota windows, preserves 0 and 1 and normalizes reset times', () => {
  const quota = {
    'gemini-5h': { remaining_fraction: 0, reset_in_seconds: 90, name: 'private' },
    'gemini-weekly': { remaining_fraction: 1 },
    '3p-5h': { remaining_fraction: 0.22, reset_time: iso(120), reset_in_seconds: 22 },
    '3p-weekly': { remaining_fraction: 0.44, reset_time: 'bad', reset_in_seconds: 604800 },
    unknown: { remaining_fraction: 0.25 },
  }
  assert.deepEqual(select(quota, now), {
    at: now,
    buckets: {
      'gemini-5h': { remaining_fraction: 0, reset_time: iso(90) },
      'gemini-weekly': { remaining_fraction: 1 },
      '3p-5h': { remaining_fraction: 0.22, reset_time: iso(120) },
      '3p-weekly': { remaining_fraction: 0.44, reset_time: iso(604800) },
    },
  })
})

test('powerline skips invalid and disabled buckets and drops unbounded reset times', () => {
  for (const remaining_fraction of [null, true, '0.3', -1, 1.01, NaN, Infinity])
    assert.equal(select({ 'gemini-5h': { remaining_fraction } }, now), null)
  for (const quota of [null, {}, { '3p-5h': { disabled: true, remaining_fraction: 0.8 } }])
    assert.equal(select(quota, now), null)
  for (const reset of [{ reset_time: iso(864000) }, { reset_in_seconds: -1 }, { reset_in_seconds: '35' }])
    assert.deepEqual(select({ '3p-5h': { remaining_fraction: 0.5, ...reset } }, now), {
      at: now,
      buckets: { '3p-5h': { remaining_fraction: 0.5 } },
    })
})

// Echo each chunk before requesting the next one. As in the real formatter,
// stop reading as soon as an object parses, even when the writer keeps stdin open.
const formatter = String.raw`
  const stream = process.stdin, chunks = []
  if (process.env.STRING_INPUT) stream.setEncoding('utf8')
  if (stream.readableFlowing || stream.listenerCount('data')) throw Error('early reader')
  stream.on('data', chunk => {
    if (Buffer.isBuffer(chunk) === !!process.env.STRING_INPUT) throw Error('changed input encoding')
    chunks.push(Buffer.from(chunk))
    process.stdout.write(chunk)
    try { JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim()) }
    catch { return }
    stream.destroy()
  })
`

// Windows and some WSL mounts have no POSIX ownership bits. Model only
// the fixture directory's metadata in the child. All reads and writes are real.
const ownership = `
  const fs = require('node:fs')
  const stat = fs.lstatSync
  process.getuid ??= () => 1000
  fs.lstatSync = (name, ...args) => {
    const info = stat(name, ...args)
    if (name === process.env.FIXTURE_DIR) {
      info.uid = process.getuid() + Number(process.env.OWNER === 'other')
      info.mode = (info.mode & ~0o777) | (process.env.OWNER === 'shared' ? 0o755 : 0o700)
    }
    return info
  }
`

function fixture(t) {
  mkdirSync(work, { recursive: true })
  const parent = realpathSync(work)
  const root = mkdtempSync(join(parent, 'powerline-test-'))
  t.after(() => {
    if (
      dirname(root) === parent &&
      basename(root).startsWith('powerline-test-') &&
      realpathSync(root) === root
    )
      rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const dir = join(root, '.local', 'share', 'agent-deck', 'powerline')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const native = !!process.getuid && !(lstatSync(dir).mode & 0o077)
  const alternate = join(root, '.local', 'share', 'agy-account-a', 'home')
  const preload = join(dir, 'powerline-quota.cjs')
  const mock = join(root, 'ownership.cjs')
  copyFileSync(join(app, 'lib', 'powerline-quota.cjs'), preload)
  writeFileSync(mock, ownership)
  for (const name of ['statusline.js', 'other.js']) writeFileSync(join(root, name), formatter)

  async function render(input, opts = {}) {
    const chunks = Array.isArray(input) ? input : [Buffer.from(input)]
    const args = []
    if (!native || opts.owner) args.push('--require', mock)
    if (!opts.control) args.push('--require', preload)
    args.push(join(root, opts.script ?? 'statusline.js'))
    const child = spawn(process.execPath, args, {
      cwd: root,
      windowsHide: true,
      timeout: 8000,
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: opts.home ?? root,
        AGY_LAUNCHER_HOME: opts.launcher ?? root,
        FIXTURE_DIR: dir,
        STRING_INPUT: opts.encoded ? '1' : '',
        OWNER: opts.owner ?? 'private',
      },
    })
    const output = [],
      errors = []
    let received = 0,
      sent = 0,
      index = 0
    function send() {
      const chunk = chunks[index++]
      sent += chunk.length
      child.stdin.write(chunk)
      if (index === chunks.length && !opts.keepOpen) child.stdin.end()
    }
    child.stdout.on('data', (chunk) => {
      output.push(chunk)
      received += chunk.length
      if (received === sent && index < chunks.length) send()
    })
    child.stderr.on('data', (chunk) => errors.push(chunk))
    const closed = once(child, 'close')
    send()
    const [code, signal] = await closed
    assert.equal(signal, null)
    assert.equal(Buffer.concat(errors).toString(), '')
    assert.equal(code, 0)
    const result = Buffer.concat(output)
    assert.deepEqual(result, Buffer.concat(chunks))
    return result
  }
  return { render, root, alternate, dir, native }
}

const payload = (fraction) =>
  '\uFEFF  ' +
  JSON.stringify({
    conversation: 'synthetic-private-会话',
    quota: {
      'gemini-5h': { remaining_fraction: fraction, reset_in_seconds: 60, details: 'discard' },
      '3p-5h': { disabled: true, remaining_fraction: 0.9 },
      unknown: { remaining_fraction: 0.8 },
    },
    other: 'discard',
  }) +
  '\r\n'

test('preload keeps split BOM, UTF-8, stdout and open-pipe behavior intact and saves only quota', async (t) => {
  const { dir, render, native } = fixture(t)
  const bytes = Buffer.from(payload(0.625))
  const cuts = [0, 1, bytes.indexOf('会') + 1, bytes.indexOf('}') + 1, bytes.length]
  const chunks = cuts.slice(1).map((end, i) => bytes.subarray(cuts[i], end))
  const control = await render(chunks, { keepOpen: true, control: true })
  assert.deepEqual(readdirSync(dir), ['powerline-quota.cjs'])
  const start = Date.now()
  assert.deepEqual(await render(chunks, { keepOpen: true }), control)
  assert.deepEqual(readdirSync(dir).sort(), ['default.json', 'powerline-quota.cjs'])
  const file = join(dir, 'default.json')
  if (native) assert.equal(lstatSync(file).mode & 0o777, 0o600)
  const raw = readFileSync(file, 'utf8')
  const { at } = JSON.parse(raw)
  assert.ok(at >= start && at <= Date.now())
  assert.deepEqual(JSON.parse(raw), {
    at,
    buckets: { 'gemini-5h': { remaining_fraction: 0.625, reset_time: new Date(at + 60000).toISOString() } },
  })
  assert.doesNotMatch(raw, /synthetic|discard|conversation|details|unknown/)
})

test('formatter can select UTF-8 string input before attaching its reader', async (t) => {
  const { render, dir } = fixture(t)
  await render(payload(0.65), { encoded: true })
  const data = JSON.parse(readFileSync(join(dir, 'default.json')))
  assert.equal(data.buckets['gemini-5h'].remaining_fraction, 0.65)
})

test('default and alternate quota files stay separate and unknown homes cannot overwrite either', async (t) => {
  const { dir, render, alternate, root } = fixture(t)
  await render(payload(0))
  await render(payload(1), { home: alternate })
  await render(payload(0.2), { home: alternate + '-other' })
  await render(payload(0.3), { launcher: join(root, 'other') })
  await render(payload(0.4), { script: 'other.js' })
  assert.deepEqual(readdirSync(dir).sort(), ['alternate.json', 'default.json', 'powerline-quota.cjs'])
  for (const [name, fraction] of [
    ['default', 0],
    ['alternate', 1],
  ]) {
    const saved = JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'))
    assert.equal(saved.buckets['gemini-5h'].remaining_fraction, fraction)
  }
})

test('malformed, empty-quota or oversized input and unsafe directory ownership fail silently', async (t) => {
  const { dir, render } = fixture(t)
  await render('{"quota": broken}')
  await render('{"quota": {}}')
  await render(' '.repeat(256 * 1024) + payload(0.2).slice(1))
  for (const owner of ['shared', 'other']) await render(payload(0.9), { owner })
  assert.deepEqual(readdirSync(dir), ['powerline-quota.cjs'])
})
