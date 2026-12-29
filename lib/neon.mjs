// The manager is a local Windows CLI. Remote hosts are worker endpoints only.
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, mkdirSync, writeFileSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { sideRole, parseSideAnswer } from './side-role.mjs'

export const model = 'gemini-4-neon-high'
const role =
  readFileSync(new URL('./dispatch-manager.md', import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n')
    .trimEnd() + '\n'
export const managerHost = Object.freeze({
  id: 'local',
  kind: 'windows',
  alias: 'Windows',
  name: '本机 Windows',
})
const args = (model, effort) => [
  '--no-server',
  '--agent',
  'dispatch-manager',
  '--model',
  model,
  '--effort',
  effort,
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--disable-slash-commands',
  '--print-timeout',
  '65s',
  '--settings',
  JSON.stringify({
    toolPermission: 'strict',
    permissions: {
      deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
    },
  }),
]
export function agyCommand(
  home,
  account,
  argv,
  exe = join(process.env.LOCALAPPDATA || '.', 'agy', 'bin', 'agy.exe'),
) {
  if (account === 'default') return [exe, argv]
  if (account !== 'alternate') throw Error('AGY 账号无效。')
  // The secondary account is isolated inside local Ubuntu. Windows' credential
  // manager otherwise returns the same login even after changing USERPROFILE.
  const boot =
    'set -eu; umask 077; base="$HOME/.local/share/agent-deck-dispatch/alternate"; export HOME="$base/home" XDG_CONFIG_HOME="$base/home/.config" XDG_DATA_HOME="$base/home/.local/share" XDG_CACHE_HOME="$base/home/.cache"; test -x "$base/bin/agy" || exit 127; exec "$base/bin/agy" "$@"'
  return [
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'),
    ['-d', 'Ubuntu', '--exec', '/bin/bash', '-c', boot, 'deck-agy', ...argv],
  ]
}
function installPolicy(cwd, policy) {
  const agents = join(cwd, '.agents', 'agents')
  for (const dir of [cwd, join(cwd, '.agents'), agents]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    if (lstatSync(dir).isSymbolicLink()) throw Error('本机经理目录不能是链接。')
  }
  const path = join(agents, 'dispatch-manager.md')
  if (!existsSync(path)) writeFileSync(path, policy, { mode: 0o600, flag: 'wx' })
  if (lstatSync(path).isSymbolicLink() || readFileSync(path, 'utf8') !== policy)
    throw Error('本机经理角色有变化，已暂停派发。')
}
export function parseDecision(raw) {
  if (typeof raw !== 'string' || raw.length > 4800) throw Error('经理未返回有效的调度决策')
  let d
  try {
    d = JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''))
  } catch {}
  if (
    !d ||
    Object.keys(d).some((k) => !['intent', 'complex', 'reply', 'target'].includes(k)) ||
    !['dispatch', 'followup', 'status', 'clarify'].includes(d.intent) ||
    (d.target != null && (typeof d.target !== 'string' || !/^([HNP]\d{1,12})?$/.test(d.target))) ||
    typeof d.complex !== 'boolean' ||
    typeof d.reply !== 'string' ||
    d.reply.length > 2400
  )
    throw Error('经理的回复不符合调度协议')
  return d
}
function connectionError(stderr, inputFailed) {
  if (/quota|\b429\b|capacity|exhausted|rate.limit|额度不足/i.test(stderr))
    return '本机 AGY 当前额度不足或请求受限。'
  if (/login|sign in|not authenticated|not logged in|must log in|credentials/i.test(stderr))
    return '请先在本机登录 AGY。'
  if (/eligibility|userinfo|EOF|connect|network|timeout/i.test(stderr))
    return '本机 AGY 登录或网络暂不可用。'
  if (/unknown flag|unrecognized option|not defined/i.test(stderr))
    return '请在 Windows 安装支持 --no-server 的 AGY 版本。'
  if (inputFailed) return '经理连接已断开。'
  return '无法启动 AGY 经理，请核对本机 AGY 登录和模型可用性。'
}

export class NeonManager {
  constructor({
    launch = spawn,
    model: chosen = 'gemini-4-neon-high',
    effort = 'high',
    account = 'default',
    side = false,
    home = join(process.env.LOCALAPPDATA || '.', 'AgentDeckDispatch'),
    exe = join(process.env.LOCALAPPDATA || '.', 'agy', 'bin', 'agy.exe'),
  } = {}) {
    this.side = side
    this.cwd = resolve(home, side ? 'manager-side-v1' : 'manager-v4')
    this.exe = exe
    this.home = home
    this.account = account
    this.model = chosen
    this.effort = effort
    this.launch = launch
    this.status = null
    this.session = null
  }
  close() {
    this.request?.abort()
    this.disconnect()
  }
  disconnect() {
    const s = this.session
    if (!s) return
    this.session = null
    clearTimeout(s.idle)
    clearTimeout(s.inputFailed)
    if (!s.closed) {
      const timer = setTimeout(() => s.child.kill(), 2000)
      timer.unref()
      s.child.once('close', () => clearTimeout(timer))
      s.child.stdin.end()
    }
    s.reject?.(Error('经理会话已关闭'))
  }
  connect() {
    if (this.session) return this.session
    if (this.launch === spawn) {
      if (this.account === 'default' && !existsSync(this.exe))
        throw Error('本机缺少 AGY CLI，请先在 Windows 安装。')
      installPolicy(this.cwd, this.side ? sideRole : role)
    }
    const [exe, argv] = agyCommand(this.home, this.account, args(this.model, this.effort), this.exe)
    const child = this.launch(exe, argv, {
      cwd: this.cwd,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const s = (this.session = { child, ready: false, stderr: '', turn: 0 })
    const fail = (e) => {
      if (this.session !== s) return
      s.reject?.(e)
      this.disconnect()
    }
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => (s.stderr = (s.stderr + chunk).slice(-2400)))
    child.on('error', () => fail(Error('无法启动本机 AGY CLI')))
    const disconnected = () => fail(Error(connectionError(s.stderr, s.inputFailed)))
    child.on('close', () => {
      s.closed = true
      disconnected()
    })
    child.stdin.on('error', () => {
      // EPIPE often precedes the login/quota diagnostic on stderr. Do not
      // accept a decision on a broken stream, or wait forever for its close.
      if (this.session === s && !s.inputFailed) s.inputFailed = setTimeout(disconnected, 1000)
    })
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      if (this.session !== s) return
      if (s.inputFailed) return
      if (line.length > 200000) return fail(Error('经理响应过长'))
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      if (ev.event === 'init') {
        const info = ev.init
        // AGY 1.6.5 advertises the global registry in init.tools even for a
        // restricted agent. Check the installed policy hash before execution,
        // then require the active role, strict permissions, and pinned model.
        if (
          s.ready ||
          info?.model !== this.model ||
          info.agent !== 'dispatch-manager' ||
          info.permission_mode !== 'strict' ||
          typeof info.cwd !== 'string' ||
          resolve(
            this.account === 'alternate' ? info.cwd.replace(/^\/mnt\/([a-z])\//i, '$1:/') : info.cwd,
          ).toLowerCase() !== this.cwd.toLowerCase() ||
          !ev.conversation_id
        )
          return fail(Error('AGY 返回的角色、目录、权限或模型不符合经理配置。'))
        s.ready = true
        s.id = ev.conversation_id
        s.submit?.()
      }
      if (ev.event === 'step_update') {
        const step = ev.step_update
        if (
          !s.ready ||
          !step ||
          step.conversation_id !== s.id ||
          step.tool_info ||
          step.subagent_info ||
          step.tool_name ||
          !['user_input', 'agent_response', 'checkpoint'].includes(step.step_type)
        )
          return fail(Error('经理返回异常步骤，本次不派单。'))
      }
      if (ev.event === 'result') {
        const r = ev.result
        if (
          !s.ready ||
          !s.resolve ||
          r?.status !== 'SUCCESS' ||
          r.conversation_id !== s.id ||
          r.num_turns !== s.turn
        )
          return fail(Error(connectionError(s.stderr + ' ' + JSON.stringify(r?.error || ''))))
        try {
          s.resolve(this.side ? parseSideAnswer(r.response) : parseDecision(r.response))
        } catch (e) {
          fail(e)
        }
      }
    })
    return s
  }
  async decide(host, data) {
    // A disposable side chat must never retry after the account is switched.
    if (this.side) return this.turn(host, data)
    if (this.request) throw Error('经理正在处理上一条消息')
    const { signal } = (this.request = new AbortController())
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.turn(host, data)
        } catch (e) {
          // Retry only a failed login handshake. A submitted request is never
          // replayed, even if the connection broke before the response.
          if (!e.beforeSend || attempt >= 2 || !/网络|断开/.test(e.message)) throw e
          await delay(1100 * (attempt + 1), undefined, { signal })
          signal.throwIfAborted()
        }
      }
    } catch (e) {
      if (signal.aborted) throw Error('经理会话已关闭')
      throw e
    } finally {
      this.request = null
    }
  }
  async turn(host, data) {
    let s
    try {
      s = this.connect()
      if (s.resolve) throw Error('经理正在处理上一条消息')
      clearTimeout(s.idle)
      const decision = await new Promise((resolve, reject) => {
        const finish = (fn) => (x) => {
          clearTimeout(s.timeout)
          s.reject = s.resolve = s.submit = null
          fn(x)
        }
        s.resolve = finish(resolve)
        s.reject = finish(reject)
        s.timeout = setTimeout(() => {
          s.reject?.(Error('AGY 经理响应超时'))
          if (this.session === s) this.disconnect()
        }, 90000)
        s.submit = () => {
          s.turn++
          const content = JSON.stringify(
            this.side
              ? {
                  // The history importer recognises this single-turn exchange.
                  contextType: 'dashboard-reply-v1',
                  source: data.source,
                  prior: data.prior,
                  question: data.question,
                  responseFormat: { answer: '简体中文纯文本，禁止命令和代码块' },
                }
              : {
                  ...data,
                  responseFormat: {
                    intent: 'status|dispatch|followup|clarify',
                    complex: 'boolean',
                    ...(data.destinations?.length
                      ? { target: '只能是 destinations 中一个 id。只读全局汇总可省略。' }
                      : {}),
                    reply: '简短中文，禁止代码块',
                  },
                },
          )
          s.child.stdin.write(JSON.stringify({ event: 'user', message: { content } }) + '\n')
        }
        if (s.ready) s.submit()
      })
      this.status = { ok: true, last: new Date().toISOString(), model: this.model }
      s.idle = setTimeout(
        () => {
          if (this.session === s) this.close()
        },
        20 * 60 * 1000,
      )
      s.idle.unref()
      return decision
    } catch (e) {
      if (s && s.turn === 0) e.beforeSend = true
      this.status = { ok: false, last: new Date().toISOString(), error: e.message, model: this.model }
      throw e
    }
  }
}
