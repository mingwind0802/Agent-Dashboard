import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import dashboard from '../package.json' with { type: 'json' }
import { codexBinary, codexEnvironment, codexRoot } from './codex-manager.mjs'

// https://developers.openai.com/codex/app-server/ — account/read and
// account/rateLimits/read. No thread, turn, login, refresh or mutation RPC.
// Keep the CLI's own login and network route, using the official endpoint.
const args = [
  'app-server',
  '--listen',
  'stdio://',
  ...[
    'model_provider="openai"',
    'chatgpt_base_url="https://chatgpt.com/backend-api/"',
    'analytics.enabled=false',
    'feedback.enabled=false',
    'history.persistence="none"',
    'check_for_update_on_startup=false',
    'features.apps=false',
    'features.hooks=false',
    'features.plugins=false',
    'features.remote_plugin=false',
    'features.shell_snapshot=false',
    'features.skip_host_skill_discovery=true',
    'mcp_servers={}',
  ].flatMap((setting) => ['-c', setting]),
]
const weekMinutes = 7 * 24 * 60
const fiveHourMinutes = 5 * 60
const readAccount = { method: 'account/read', params: { refreshToken: false } }
const unavailable = (detail = '暂时无法读取 Codex 周额度。', name = 'Codex') => ({
  name,
  remaining: null,
  resetAt: null,
  status: 'unavailable',
  detail,
})
const signedOut = () => ({ ...unavailable('请在本机登录 Codex。'), status: 'signed_out' })

// Only compare results obtained in this process. Include the complete
// account descriptor so matching display names cannot cross accounts.
const processKey = randomBytes(32)
function identified(value, account) {
  const identity = JSON.stringify(
    Object.keys(account)
      .sort()
      .map((key) => [key, account[key]]),
  )
  return Object.defineProperty(value, 'accountKey', {
    value: createHmac('sha256', processKey).update(identity).digest('hex'),
    enumerable: false,
  })
}

function isNetworkError(error) {
  if ([401, 403, 429].includes(Number(error?.code))) return false
  const text = typeof error?.message === 'string' ? error.message : ''
  if (
    /\b(?:401|403|429|unauthorized|forbidden|auth(?:entication)?|credentials?|token|login)\b/i.test(text)
  ) {
    return false
  }
  return /\b(?:network|timed? out|timeout|dns|econnreset|econnrefused|etimedout|enotfound|connection (?:reset|refused|closed)|failed to connect|error (?:sending request|trying to connect)|502|503|504)\b/i.test(
    text,
  )
}

function username(account) {
  const mail = typeof account.email === 'string' ? account.email : ''
  const part = /^([\p{L}\p{N}._-]{1,64})(?:\+[^@\s]+)?@[^@\s]+$/u.exec(mail)?.[1]
  return part && !/^(?:sk-|gh[pousr]_|github_pat_|eyJ|AKIA|AIza)/i.test(part) ? part : 'Codex'
}

function windowInfo(bucket, minutes) {
  const windows = [bucket.primary, bucket.secondary].filter((w) => w?.windowDurationMins === minutes)
  if (windows.length !== 1) return null
  const { usedPercent, resetsAt } = windows[0]
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null
  // Protocol timestamps are Unix seconds. Avoid displaying an expired window
  // or accidentally interpreting milliseconds as seconds.
  if (
    resetsAt != null &&
    (!Number.isSafeInteger(resetsAt) || resetsAt >= 1e11 || resetsAt * 1000 <= Date.now())
  )
    return null
  return {
    remaining: Number((100 - usedPercent).toFixed(2)),
    resetAt: resetsAt == null ? null : new Date(resetsAt * 1000).toISOString(),
  }
}

function verifiedQuota(account, result) {
  const name = username(account)
  const missing = () => unavailable('当前账户未返回可用的 Codex 周额度。', name)
  // The legacy view is only used when there is no multi-bucket view.
  // Never substitute a review or model-specific bucket for Codex.
  const byId = result?.rateLimitsByLimitId
  const bucket = byId == null ? result?.rateLimits : byId.codex
  if (!bucket || (bucket.limitId != null && bucket.limitId !== 'codex')) return missing()
  if (bucket.planType && account.planType && bucket.planType !== account.planType) return unavailable()
  const week = windowInfo(bucket, weekMinutes)
  const value = week ? { name, ...week, status: 'ok' } : missing()
  // The board still displays a weekly row only. A separately verified 5h
  // window may exist even when the provider returned no weekly window.
  const fiveHour = windowInfo(bucket, fiveHourMinutes)
  if (fiveHour?.resetAt) Object.defineProperty(value, 'fiveHour', { value: fiveHour })
  return value
}

// Each check is a separate, short-lived stdio session. No cached quota from a
// previous login is read or persisted. Never surface process output or errors.
export async function readCodexQuota({ launch = spawn, exe, root, timeout = 20000 } = {}) {
  let child
  try {
    exe ??= await codexBinary()
    if (!exe) return unavailable('未找到本机 Codex CLI。')
    child = launch(exe, args, {
      windowsHide: true,
      shell: false,
      cwd: process.env.SystemRoot || homedir(),
      env: { ...codexEnvironment(root ?? codexRoot()), RUST_LOG: 'off' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    return unavailable()
  }
  return new Promise((resolve) => {
    let settled = false,
      closed = false,
      timer,
      cleanup
    let expected = 1,
      account,
      limits,
      pending = '',
      size = 0
    const stop = () => {
      try {
        child.kill()
      } catch {}
    }
    const finish = (value, abort = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!closed) {
        if (abort) stop()
        else {
          cleanup = setTimeout(stop, 1000)
          cleanup.unref()
          try {
            child.stdin.end()
          } catch {
            stop()
          }
        }
      }
      resolve(value)
    }
    const fail = () => finish(unavailable(), true)
    const send = (message) => {
      if (settled) return
      try {
        child.stdin.write(JSON.stringify(message) + '\n')
      } catch {
        fail()
      }
    }
    const event = (line) => {
      if (settled || !line.trim()) return
      let data
      try {
        data = JSON.parse(line)
      } catch {
        return fail()
      }
      if (typeof data?.method === 'string' && data.id == null) {
        if (account && data.method === 'account/updated') fail()
        return
      }
      if (data?.id !== expected || data.method) return fail()
      if (expected === 3 && !data.result && isNetworkError(data.error)) {
        expected = 4
        send({ id: 4, ...readAccount })
        return
      }
      if (data.error || !data.result) return fail()
      const result = data.result
      switch (expected++) {
        case 1:
          send({ method: 'initialized' })
          send({ id: 2, ...readAccount })
          break
        case 2:
          if (result.account === null) return finish(signedOut())
          if (result.account?.type !== 'chatgpt')
            return finish(unavailable('当前登录方式不提供 ChatGPT 周额度。'))
          account = result.account
          if (![account.email, account.accountId].some((v) => typeof v === 'string' && v.trim()))
            return fail()
          send({ id: 3, method: 'account/rateLimits/read' })
          break
        case 3:
          limits = result
          send({ id: 4, ...readAccount })
          break
        case 4:
          // An account or workspace switch during the query invalidates both
          // the label and the window, even if both accounts use the same plan.
          if (!isDeepStrictEqual(account, result.account)) return fail()
          if (!limits) {
            return finish(
              identified(unavailable('网络暂不可用，未获取最新周额度。', username(account)), account),
            )
          }
          const value = verifiedQuota(account, limits)
          finish(value.status === 'ok' ? identified(value, account) : value)
      }
    }
    timer = setTimeout(() => finish(unavailable('读取 Codex 周额度超时。'), true), timeout)
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (part) => {
      if (settled) return
      if ((size += part.length) > 512 * 1024) return fail()
      const lines = (pending + part).split('\n')
      pending = lines.pop()
      for (const line of lines) event(line)
    })
    child.once('close', () => {
      closed = true
      clearTimeout(cleanup)
      if (pending) event(pending)
      fail()
    })
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agent_dashboard', version: dashboard.version },
        capabilities: { experimentalApi: false },
      },
    })
  })
}
