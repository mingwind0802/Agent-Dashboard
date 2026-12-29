import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, delimiter, isAbsolute } from 'node:path'

const fail = (message, code = 'PROVIDER') => Object.assign(Error(message), { code })
function executable() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue
    for (const file of process.platform === 'win32'
      ? [join(dir, 'opencode.exe'), join(dir, 'node_modules/opencode-ai/bin/opencode.exe')]
      : [join(dir, 'opencode')]) {
      if (existsSync(file)) return file
    }
  }
  throw fail('本机未找到 OpenCode CLI。请安装后重启调度台。', 'CONFIG')
}
function configuration(endpoint, model) {
  const id = 'dashboard/' + model
  return {
    enabled_providers: ['dashboard'],
    model: id,
    small_model: id,
    share: 'disabled',
    autoupdate: false,
    snapshot: false,
    permission: { '*': 'deny' },
    mcp: {},
    plugin: [],
    agent: {
      reviewer: {
        mode: 'primary',
        description: 'Independent code review',
        prompt:
          'Review only the supplied input. Reply with the requested JSON. Never call tools or execute anything.',
        permission: { '*': 'deny' },
        tools: { '*': false },
      },
    },
    provider: {
      dashboard: {
        name: 'Dashboard',
        npm: '@ai-sdk/openai-compatible',
        options: {
          baseURL: endpoint.slice(0, -'/chat/completions'.length),
          apiKey: '{env:DASHBOARD_REVIEW_TOKEN}',
        },
        models: { [model]: { name: model, tool_call: false, attachment: false } },
      },
    },
  }
}
function environment(dir, config, key) {
  const env = {}
  for (const n of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'PATH', 'LANG', 'LC_ALL', 'SystemDrive'])
    if (process.env[n]) env[n] = process.env[n]
  return Object.assign(env, {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: join(dir, 'appdata'),
    LOCALAPPDATA: join(dir, 'local'),
    TMP: dir,
    TEMP: dir,
    TMPDIR: dir,
    XDG_DATA_HOME: join(dir, 'data'),
    XDG_STATE_HOME: join(dir, 'state'),
    XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_CONFIG_HOME: join(dir, 'config'),
    NO_PROXY: '*',
    no_proxy: '*',
    DO_NOT_TRACK: '1',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    DASHBOARD_REVIEW_TOKEN: key,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
    OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: '1',
    OPENCODE_DISABLE_AUTO_SHARE: '1',
    OPENCODE_DISABLE_PRUNE: '1',
  })
}
export function readOpenCodeResult(text) {
  let answer = '',
    started = false,
    complete = false
  const invalid = () => fail('OpenCode 返回的事件格式无效。')
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let item
    try {
      item = JSON.parse(line)
    } catch {
      throw invalid()
    }
    if (!item || complete) throw invalid()
    if (item.type === 'error') throw fail('OpenCode 请求失败，请核对本机客户端、模型权限和接口地址。')
    if (item.type === 'step_start') {
      if (started) throw invalid()
      started = true
    } else if (!started) throw invalid()
    else if (item.type === 'text') {
      if (typeof item.part?.text !== 'string') throw invalid()
      answer += item.part.text
    } else if (item.type === 'step_finish') {
      if (item.part?.reason !== 'stop') throw fail('OpenCode 未正常结束审查，请核对返回长度和工具限制。')
      complete = true
    } else if (item.type !== 'reasoning') throw fail('OpenCode 返回了不允许的工具调用或未知事件。')
  }
  if (!complete || !answer.trim()) throw fail('OpenCode 未返回完整的审查答复。')
  return answer.trim()
}
export async function runOpenCodeReview({ endpoint, model, key, prompt, signal }) {
  if (
    !endpoint.endsWith('/chat/completions') ||
    !/^[a-z0-9][a-z0-9._:+/-]{0,159}$/i.test(model) ||
    model.includes('..')
  )
    throw fail('OpenCode 需要 Chat Completions 接口和有效模型名。', 'CONFIG')
  const bin = executable()
  const dir = await mkdtemp(join(tmpdir(), 'dashboard-review-'))
  try {
    const config = configuration(endpoint, model)
    return await new Promise((resolve, reject) => {
      const child = spawn(
        bin,
        [
          'run',
          '--pure',
          '--format',
          'json',
          '--agent',
          'reviewer',
          '--title',
          'Independent review',
          '--model',
          config.model,
        ],
        {
          cwd: dir,
          env: environment(dir, config, key),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          signal: AbortSignal.any([AbortSignal.timeout(120000), ...(signal ? [signal] : [])]),
        },
      )
      let stdout = '',
        exceeded = false,
        interrupted = false
      child.stderr.resume()
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (v) => {
        if (stdout.length + v.length > 1024 * 1024) {
          exceeded = true
          child.kill()
          return
        }
        stdout += v
      })
      child.stdin.on('error', () => {})
      // Wait for close before removing the private CLI profile on Windows.
      child.on('error', () => {
        interrupted = true
      })
      child.on('close', (code) => {
        if (interrupted)
          return reject(
            fail('OpenCode 未能启动、已中断或超时。请确认模型 ID 在网关的可用列表中，并检查本机网络。'),
          )
        if (code !== 0 || exceeded)
          return reject(fail('OpenCode 未正常完成，请检查本机版本、网关和模型配置。'))
        try {
          resolve(readOpenCodeResult(stdout))
        } catch (e) {
          reject(e)
        }
      })
      child.stdin.end(prompt)
    })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
  }
}
