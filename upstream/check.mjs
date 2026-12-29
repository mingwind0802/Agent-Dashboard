// Validate a trusted Agent Deck v1.16.48 source checkout without building it.
// No tmux, Git, network, Go, or SSH command is required.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { patchRegistry, patchWorker } from './apply.mjs'

const root = process.argv[2]
if (!root) throw Error('Usage: node check.mjs <agent-deck-source-directory>')
function check(path, patch) {
  const code = readFileSync(join(root, 'internal/web/static', path), 'utf8')
  const base = patch(code, true)
  const patched = patch(base)
  assert.notEqual(base, patched)
  assert.equal(patch(patched), patched)
  assert.equal(patch(patched, true), base)
  assert.throws(() => patch('invalid'))
  return patched
}
const registry = check('app/paneRegistry.js', patchRegistry)
const worker = check('sw.js', patchWorker)

// Replace the peripheral components in the tagged source with inert stubs.
// Keep the registry, renderer, tab routing, and service worker code intact.
const body = registry.replace(/^import \{ (\w+) \} from .*$/gm,
  (_, name) => name === 'activeTabSignal' || name === 'h' ? '' : 'const ' + name + ' = () => {}')
  .replaceAll('export ', '')
function visit(href) {
  const env = {
    location: new URL(href),
    history: { replaceState(_state, _title, path) { this.path = path } },
    activeTabSignal: { value: 'fleet' },
    addEventListener: (event, fn) => { env[event] = fn },
    h: (type, attrs) => ({ type, ...attrs }),
  }
  const { dispatch, tabs } = runInNewContext(body +
    '\n;({dispatch:resolvePane("dispatch")?.component(), tabs:tabStrip()})', env, {timeout: 1000})
  assert.ok(tabs.some(t => t.id === 'terminal'))
  return { dispatch, env, tab:env.activeTabSignal.value, path:env.history.path }
}
const local = visit('http://127.0.0.1:8765/?token=test#dispatch')
assert.equal(local.tab, 'dispatch')
assert.equal(local.path, '/?token=test')
local.env.location.hash = '#fleet'
local.env.hashchange()
assert.equal(local.env.activeTabSignal.value, 'fleet')
assert.equal(local.dispatch.src, '/dispatch/')
assert.equal(local.dispatch.referrerPolicy, 'no-referrer')
assert.equal(visit('http://localhost:8420/').dispatch.src, 'http://127.0.0.1:8765/dispatch/')
assert.equal(visit('http://127.0.0.1:8765/s/worker#dispatch').tab, 'fleet')
assert.equal(visit('http://example.com:8765/#dispatch').dispatch, undefined)
assert.equal(visit('http://127.0.0.1:9999/#dispatch').dispatch, undefined)

const listeners = {}
const origin = 'http://127.0.0.1:8765'
runInNewContext(worker, { URL, self:{location:{origin}, addEventListener(key, fn) { listeners[key] = fn }} }, {timeout:1000})
for (const path of ['/dispatch', '/dispatch/', '/dispatch/api/state', '/static/app/paneRegistry.js']) {
  listeners.fetch({ request: { method: 'GET', url: origin + path }, respondWith() { assert.fail('Worker caught ' + path) } })
}
console.log('Agent Deck Web integration checks passed.')
