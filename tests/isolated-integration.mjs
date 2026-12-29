// Opt-in only. Real Agent Deck + tmux in a fresh WSL environment. No SSH,
// model provider, real agent CLI or user tmux socket is used in this test.
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { Deck } from '../lib/deck.mjs'
import { Dispatch } from '../lib/dispatch.mjs'

const binary = fileURLToPath(new URL('../bin/agent-deck', import.meta.url))
const wslExe = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')
const wsl = (argv, options = {}) =>
  execFileSync(wslExe, ['-d', 'Ubuntu', '--exec', ...argv], {
    timeout: 45000,
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  })

// Codex and agy get the initial prompt as argv. OpenCode uses a TUI composer
// and accepts a guarded paste, so emulate its frame and repaint on input.
const setup = `
  mkdir -p "$HOME/.local/bin" "$TMPDIR" "$TMUX_TMPDIR" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME/agent-deck" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR" "$CODEX_HOME" "$TEST_ROOT/project"
  chmod 700 "$TMPDIR" "$TMUX_TMPDIR" "$XDG_RUNTIME_DIR"
  printf '%s\\n' '[updates]' 'check_enabled = false' > "$XDG_CONFIG_HOME/agent-deck/config.toml"
  cat > "$HOME/.local/bin/codex" <<'FAKE'
#!/bin/sh
case "$1" in
  --version|-V) echo "codex-cli 0.154.0"; exit 0;;
  auth) echo "test"; exit 0;;
  models|session|debug|--help) echo "[]"; exit 0;;
esac
cd "$TEST_ROOT/project" || exit 1
printf '%s\\n' "$@" > launch-args
for arg in "$@"; do
  case "$arg" in
    --prompt-interactive=*|--prompt=*) set -- -- "\${arg#*=}"; break;;
  esac
done
while [ "$#" -gt 2 ]; do shift; done
printf '%s' "$2" > received
mark=$(printf '%s' "$2" | grep -Eo '(PLAN|DONE)-[a-f0-9]{12}' | head -1)
[ -n "$mark" ] || mark=DONE-abc123
case "$mark" in
  PLAN-*) answer='测试方案：先验收再交付';;
  *) answer='离线夹具已收到任务';;
esac
printf '%s\\n' 'OpenAI Codex (v0.154.0)' "$mark" "$answer" "END-$(printf '%s' "$mark" | cut -d- -f2)" '› '
exec /bin/sleep 85
FAKE
  chmod 700 "$HOME/.local/bin/codex"
  ln -s "$HOME/.local/bin/codex" "$HOME/.local/bin/agy"
  cat > "$HOME/.local/bin/opencode" <<'MOCK_OC'
#!/usr/bin/python3
import tty,os,sys,time
if '--version' in sys.argv:
 print('1.14.0')
 sys.exit()
if '--port' not in sys.argv:
 print('[]')
 sys.exit()
os.chdir(os.environ['TEST_ROOT']+'/project')
open('launch-args','w').write(repr(sys.argv))
tty.setraw(0)
def draw(draft='',body=''):
 print('\\033[H\\033[J'+body+'\\r\\n┃\\r\\n┃ '+(draft or 'Ask anything… "test"')+'\\r\\n┃\\r\\n┃ Build · Local\\r\\n╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\\r\\nctrl+p commands',flush=True,end='')
draft=''
draw()
while True:
 text=os.read(0,2048).decode().replace('\\033[200~','').replace('\\033[201~','')
 draft+=text
 open('received','w').write(draft.rstrip('\\r\\n'))
 if '\\r' in draft or '\\n' in draft:
  draw('', 'DONE-abc123\\r\\nresponse\\r\\nEND-abc123')
  time.sleep(85)
  break
 draw(draft)
MOCK_OC
  chmod 700 "$HOME/.local/bin/opencode"
  ln -s "$(wslpath -u "$BASED_BINARY")" "$HOME/.local/bin/agent-deck"
`

function verifyIsolated(script) {
  const entry = 'exec "$deck" "$@"'
  assert.ok(script.includes(entry), 'Unexpected transport. Refusing to run without isolation checks.')
  return script.replace(
    entry,
    `
    test "$HOME" = "$TEST_ROOT/home" || exit 123
    test "$TMUX_TMPDIR" = "$TEST_ROOT/tmux" || exit 124
    for cli in codex agy opencode; do
      test "$(command -v "$cli")" = "$HOME/.local/bin/$cli" || exit 125
    done
    exec "$deck" "$@"`,
  )
}

test(
  '真实 Agent Deck · 隔离 tmux · 规划交接及三种 CLI 离线夹具',
  {
    skip: process.env.AD_NATIVE_TEST === '1' ? false : '仅设置 AD_NATIVE_TEST=1 时运行',
  },
  async (context) => {
    assert.equal(process.platform, 'win32', 'Requires Windows with WSL Ubuntu')
    const tmp = wsl(['/usr/bin/mktemp', '-d', '/tmp/relay-deck-test-XXXXXXXXX']).trim()
    assert.match(tmp, /^\/tmp\/relay-deck-test-[a-zA-Z0-9]{9}$/)
    const env = [
      '/usr/bin/env',
      '-i',
      'PATH=/usr/bin:/bin',
      'SHELL=/bin/bash',
      'LANG=C.UTF-8',
      'TERM=xterm-256color',
      'HOME=' + tmp + '/home',
      'TMPDIR=' + tmp + '/tmp',
      'TMUX_TMPDIR=' + tmp + '/tmux',
      'XDG_DATA_HOME=' + tmp + '/data',
      'XDG_CACHE_HOME=' + tmp + '/cache',
      'XDG_CONFIG_HOME=' + tmp + '/config',
      'XDG_STATE_HOME=' + tmp + '/state',
      'XDG_RUNTIME_DIR=' + tmp + '/runtime',
      'CODEX_HOME=' + tmp + '/home/.codex',
      'AGENTDECK_SKIP_UPDATE_CHECK=1',
      'AGENTDECK_TELEMETRY=off',
      'DO_NOT_TRACK=1',
      'TEST_ROOT=' + tmp,
    ]
    const runsh = (script, options) =>
      wsl([...env, '/bin/bash', '--noprofile', '--norc', '-ec', script], options)
    context.after(() => {
      // Only sockets in the test's private root, never the default tmux socket.
      runsh(`
      test "$TEST_ROOT" = "${tmp}" && test "$TMUX_TMPDIR" = "$TEST_ROOT/tmux" || exit 1
      for f in "$TMUX_TMPDIR"/tmux-*/*; do
        if [ -S "$f" ]; then /usr/bin/tmux -S "$f" kill-server || true; fi
      done
      /usr/bin/python3 -c 'import os,shutil; shutil.rmtree(os.environ["TEST_ROOT"])'
    `)
    })
    const host = { kind: 'wsl' }
    const deck = new Deck({
      binary,
      run: (exe, argv, opts) => {
        if (exe.endsWith('ssh.exe')) {
          // The would-be remote login command is run locally under env -i.
          // ssh.exe itself is never launched.
          const script = verifyIsolated(argv.at(-1))
          return runsh('cd "$TEST_ROOT"; ' + script, { input: opts.input })
        }
        assert.equal(argv[2], '--exec')
        const command = argv.slice(3)
        command[2] = 'cd "$TEST_ROOT"; ' + verifyIsolated(command[2])
        return wsl([...env, ...command], { input: opts.input })
      },
    })
    wsl([...env, 'BASED_BINARY=' + binary, '/bin/bash', '--noprofile', '--norc', '-ec', setup])
    assert.deepEqual(await deck.probe(host), {
      version: '1.16.48',
      tools: ['codex', 'antigravity', 'opencode'],
    })
    assert.deepEqual(await deck.list(host), [])
    const prompt = '这是测试说明\n$HOME "quoted" \u0027cmd\u0027'
    const task = { path: tmp + '/project', title: 'T001-Work-12345', tool: 'codex', prompt }
    const row = await deck.launch(host, task)
    assert.equal(runsh('cat "$TEST_ROOT/project/received"'), prompt)
    const list = await deck.list(host)
    assert.equal(list.length, 1)
    assert.equal(list[0].id, row.id)
    const show = await deck.show(host, row.id)
    assert.equal(show.tool, 'codex')
    for (const pane of [true, false]) {
      const response = await deck.output(host, row.id, { pane })
      assert.match(response, /DONE-abc123/)
    }
    context.diagnostic('Codex 夹具已验证消息保真、会话列表和终端输出。')
    const app = new Dispatch({
      deck,
      router: async () => ({ intent: 'dispatch', hostId: 'local', tool: 'codex', complex: true }),
    })
    app.db.hosts[0].path = task.path
    app.db.settings.approval = true
    await app.chat({ text: '测试先规划再实施', mode: 'plan', hostId: 'local', tool: 'codex' })
    const t = app.db.tasks[0]
    assert.equal(t.status, 'planning')
    await app.tick()
    assert.equal(t.status, 'review')
    assert.equal(t.stages.length, 1)
    assert.equal(t.plan, '测试方案：先验收再交付')
    await app.approve(t)
    assert.equal(t.status, 'executing')
    assert.notEqual(t.stages[0].id, t.stages[1].id)
    assert.ok(runsh('cat "$TEST_ROOT/project/received"').includes(t.plan))
    await app.tick()
    assert.equal(t.status, 'done')
    assert.equal(t.summary, '离线夹具已收到任务')
    context.diagnostic('规划与执行分别获得独立会话，确认后完整交接方案并收到执行结果。')
    const remote = { kind: 'ssh', alias: 'not-contacted' }
    assert.equal((await deck.probe(remote)).version, '1.16.48')
    for (const tool of ['antigravity', 'opencode']) {
      const started = await deck.launch(remote, {
        ...task,
        title: 'offline-' + tool,
        tool,
        prompt: 'check ' + tool,
      })
      assert.equal(started.tool, tool)
      assert.equal(runsh('cat "$TEST_ROOT/project/received"'), 'check ' + tool)
      assert.match(await deck.output(remote, started.id, { pane: true }), /DONE-abc123/)
      context.diagnostic(tool + ' 夹具完成离线 Bash 传输和终端输出验证。')
    }
  },
)
