import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, isAbsolute } from 'node:path'
import { parseDecision } from './neon.mjs'
import { namingRole, namingSchema, parseNames } from './naming-role.mjs'
import { sideRole, sideSchema, parseSideAnswer } from './side-role.mjs'

// Only the CLI handles account credentials. Neither the model catalog nor the
// manager reads auth.json or accepts endpoint / provider overrides from the UI.
const slug = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/
const levels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
const codexRoot = () => resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
const regular = (path) => {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}
// --ignore-user-config skips config.toml, while project_doc_max_bytes=0
// only disables project discovery. The CLI still reads global instructions
// from its login directory. Refuse that context before starting any child.
function assertCleanProfile(root) {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    try {
      const file = lstatSync(join(root, name))
      if (file.isFile() && file.size === 0) continue
    } catch (e) {
      if (e.code === 'ENOENT') continue
    }
    throw Error('Codex 全局指令 ' + name + ' 未能确认为空，无法隔离经理角色。请选用未配置全局指令的账户。')
  }
}
let desktopLocation
async function desktopBinary() {
  const powershell = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  try {
    const { stdout } = await promisify(execFile)(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
      ],
      { windowsHide: true, timeout: 6000, encoding: 'utf8' },
    )
    const root = stdout.trim()
    if (isAbsolute(root) && /\\WindowsApps\\OpenAI\.Codex_[a-z0-9_.-]+$/i.test(root))
      return join(root, 'app', 'resources', 'codex.exe')
  } catch {}
  return ''
}
export { binary as codexBinary, environment as codexEnvironment, codexRoot }
async function binary() {
  if (process.platform !== 'win32') return ''
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'
  const packages = join(
    process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
    'npm',
    'node_modules',
    '@openai',
  )
  const native = 'codex-win32-' + arch
  const candidates = []
  for (const base of [
    join(packages, 'codex', 'node_modules', '@openai', native),
    join(packages, native),
    join(packages, 'codex'),
  ]) {
    for (const dir of ['bin', 'codex']) candidates.push(join(base, 'vendor', triple, dir, 'codex.exe'))
  }
  candidates.push(join(homedir(), '.codex', 'bin', 'codex.exe'))
  const store = join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps').toLowerCase() + '\\'
  for (const dir of (process.env.PATH || '').split(';')) {
    if (
      isAbsolute(dir) &&
      resolve(dir).toLowerCase().startsWith(store) &&
      /^OpenAI\.Codex_[a-z0-9_.-]+__2p2nqsd0c76g0\\app\\resources$/i.test(resolve(dir).slice(store.length))
    )
      candidates.unshift(join(dir, 'codex.exe'))
  }
  // Double-clicking Start.cmd from Explorer does not inherit the desktop
  // application's private PATH. Ask Windows for the installed package.
  if (!candidates.some((c) => /\\WindowsApps\\OpenAI\.Codex_/i.test(c) && regular(c))) {
    const desktop = await (desktopLocation ??= desktopBinary())
    if (desktop) candidates.unshift(desktop)
  }
  return candidates.find(regular) || ''
}
export async function codexCatalog(options = {}) {
  return readCatalog({ ...options, exe: options.exe ?? await binary() })
}
function readCatalog({ root = codexRoot(), exe, naming = false, model }) {
  const models = []
  for (const name of ['models_cache.json', 'models_cache.codex_work_desktop.json']) {
    try {
      const path = join(root, name)
      if (!regular(path) || lstatSync(path).size > 16 * 1024 * 1024) continue
      const catalog = JSON.parse(readFileSync(path, 'utf8'))
      if (!Array.isArray(catalog.models)) continue
      for (const entry of catalog.models) {
        if (
          entry?.visibility !== 'list' ||
          entry.supported_in_api === false ||
          typeof entry.slug !== 'string' ||
          !slug.test(entry.slug) ||
          models.some((v) => v.id === entry.slug) ||
          !Array.isArray(entry.supported_reasoning_levels)
        )
          continue
        const efforts = [
          ...new Set(entry.supported_reasoning_levels.map((v) => v?.effort).filter((v) => levels.has(v))),
        ]
        if (!efforts.length) continue
        models.push({
          id: entry.slug,
          name: /^[A-Za-z0-9 ._-]{1,110}$/.test(entry.display_name || '') ? entry.display_name : entry.slug,
          efforts,
          ...(entry.use_responses_lite === true ? { lite: true } : {}),
          defaultEffort: efforts.includes(entry.default_reasoning_level)
            ? entry.default_reasoning_level
            : efforts[0],
        })
      }
      // The CLI and Desktop caches may differ. Only look beyond the
      // preferred cache when the dedicated naming model is missing.
      if (models.length && (!naming || models.some((entry) => entry.id === model))) break
    } catch {
      /* A concurrent CLI cache refresh should not block other managers. */
    }
  }
  return {
    id: 'codex',
    name: 'Codex',
    accounts: [
      { id: 'default', name: '本机 Codex 账户', configured: !!exe && regular(join(root, 'auth.json')) },
    ],
    models,
  }
}
const instructions = (policy) =>
  policy
    .replace(/\r\n/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .trim()
const routingRole =
  instructions(readFileSync(new URL('./dispatch-manager.md', import.meta.url), 'utf8')) +
  '\n本接口使用严格 JSON Schema。无需选择目标时，将 target 设为空字符串。'
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['intent', 'complex', 'reply', 'target'],
  properties: {
    intent: { type: 'string', enum: ['dispatch', 'followup', 'status', 'clarify'] },
    complex: { type: 'boolean' },
    reply: { type: 'string' },
    target: { type: 'string' },
  },
}
const routing = { role: routingRole, schema, parse: parseDecision }
const names = { role: instructions(namingRole), schema: namingSchema, parse: parseNames }
const sideChat = { role: instructions(sideRole), schema: sideSchema, parse: parseSideAnswer }

// A minimal local model descriptor avoids inheriting executable tools and
// model-specific coding instructions. Only model id, transport and effort levels come
// from the installed CLI's cache. --strict-config rejects incompatible builds.
function descriptor(model, role) {
  return {
    models: [
      {
        slug: model.id,
        display_name: model.id,
        description: 'Read-only routing',
        priority: 0,
        visibility: 'list',
        supported_in_api: true,
        use_responses_lite: model.lite === true,
        default_reasoning_level: model.defaultEffort,
        supported_reasoning_levels: model.efforts.map((effort) => ({ effort, description: effort })),
        base_instructions: role,
        tool_mode: 'default',
        shell_type: 'disabled',
        apply_patch_tool_type: null,
        include_skills_usage_instructions: false,
        include_apps_usage_instructions: false,
        include_plugin_usage_instructions: false,
        experimental_supported_tools: [],
        supports_search_tool: false,
        support_verbosity: false,
        input_modalities: ['text'],
        truncation_policy: { mode: 'tokens', limit: 10000 },
      },
    ],
  }
}
const disabled = (
  'apps browser_use browser_use_external browser_use_full_cdp_access code_mode code_mode_host ' +
  'code_mode_only computer_use goals hooks image_generation in_app_browser in_app_chat in_app_local_automation ' +
  'memories multi_agent multi_agent_v2 plugins remote_plugin request_permissions_tool shell_snapshot shell_tool ' +
  'skill_mcp_dependency_install skill_search sleep_tool tool_suggest unified_exec view_image workspace_dependencies'
).split(' ')
function args(cwd, model, effort) {
  const config = [
    'approval_policy="never"',
    'web_search="disabled"',
    'mcp_servers={}',
    'history.persistence="none"',
    'shell_environment_policy.inherit="none"',
    'project_doc_max_bytes=0',
    'skills.bundled.enabled=false',
    'features.skip_host_skill_discovery=true',
    'suppress_unstable_features_warning=true',
    'tools.update_plan.enabled=false',
    'tools.experimental_request_user_input.enabled=false',
    'analytics.enabled=false',
    'feedback.enabled=false',
    'check_for_update_on_startup=false',
    'model_reasoning_effort=' + JSON.stringify(effort),
    'model_catalog_json=' + JSON.stringify(join(cwd, 'models.json')),
    'model_instructions_file=' + JSON.stringify(join(cwd, 'role.md')),
    ...disabled.map((key) => 'features.' + key + '=false'),
  ]
  return [
    'exec',
    '--strict-config',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--ephemeral',
    '--json',
    '--sandbox',
    'read-only',
    '--model',
    model,
    '--output-schema',
    join(cwd, 'schema.json'),
    ...config.flatMap((c) => ['-c', c]),
    '-',
  ]
}
function environment(root) {
  const env = { CODEX_HOME: root }
  for (const key of [
    'SystemRoot',
    'ComSpec',
    'PATH',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'PROGRAMDATA',
    'ProgramFiles',
    'PROCESSOR_ARCHITECTURE',
    'HOMEDRIVE',
    'HOMEPATH',
    'USERNAME',
    'USERDOMAIN',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  // Keep an existing local network route, without accepting provider URLs,
  // proxy credentials, custom certificate stores, or remote proxies.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY']) {
    if (!process.env[key]) continue
    try {
      const proxy = new URL(process.env[key])
      if (
        ['http:', 'https:'].includes(proxy.protocol) &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(proxy.hostname) &&
        !proxy.username &&
        !proxy.password &&
        proxy.pathname === '/' &&
        !proxy.search &&
        !proxy.hash
      )
        env[key] = proxy.origin
    } catch {}
  }
  env.NO_PROXY = 'localhost,127.0.0.1,::1'
  return env
}
const failure = (msg) => {
  if (/quota|capacity|429|rate.limit/i.test(msg)) return Error('Codex 暂无可用额度，请稍后再试。')
  if (/401|authentication|not logged in|sign in|login/i.test(msg))
    return Error('请在 Windows 上登录 Codex CLI。')
  if (
    /unsupported|not supported|unknown flag|not recognized|unrecognized|unknown field|config.toml|unexpected argument/i.test(
      msg,
    )
  )
    return Error('本机 Codex CLI 或模型不支持所选隔离配置，已停止派发。')
  return Error('本机 Codex 请求失败，请检查登录、网络和模型可用性。')
}
const protocolError = () => Error('Codex 返回的步骤或决策不符合只读经理协议，未派发。')

// Windows can briefly retain child handles even after close. Retry only
// the three files created by this request and its now-empty directory.
async function cleanup(cwd, files) {
  for (let attempt = 0; ; attempt++) {
    try {
      for (const path of files) {
        try {
          unlinkSync(path)
        } catch (e) {
          if (e.code !== 'ENOENT') throw e
        }
      }
      rmdirSync(cwd)
      return
    } catch (e) {
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) return
      await delay(50 * 2 ** attempt)
    }
  }
}

export class CodexManager {
  constructor({
    home = join(process.env.LOCALAPPDATA || '.', 'AgentDeckDispatch'),
    model,
    effort,
    naming = false,
    side = false,
    launch = spawn,
    root = codexRoot(),
    exe,
    timeout = 120000,
  } = {}) {
    if (naming && side) throw Error('不能同时使用命名和侧聊角色。')
    Object.assign(this, { home: resolve(home), model, effort, naming, side, root, exe, launch, timeout })
    this.session = null
    this.status = null
  }
  close() {
    this.session?.cancel()
  }
  async decide(_host, data) {
    if (this.session) throw Error('Codex 经理正在处理上一条消息。')
    let cwd
    const files = []
    const { model, effort } = this
    const policy = this.side ? sideChat : this.naming ? names : routing
    try {
      if (this.exe == null) {
        let cancelled = false
        this.session = { cancel: () => { cancelled = true } }
        this.exe = await binary()
        if (cancelled) throw Error('已关闭 Codex 经理。')
      }
      const catalog = readCatalog(this)
      if (!this.exe) throw Error('未找到本机 Windows Codex CLI。')
      if (!catalog.accounts[0].configured) throw Error('请先在 Windows 上登录 Codex CLI。')
      assertCleanProfile(this.root)
      const chosen = catalog.models.find((m) => m.id === model)
      if (!chosen || !chosen.efforts.includes(effort))
        throw Error('这组 Codex 模型和推理强度不在本机目录内。')
      const input = JSON.stringify(data)
      if (!input || Buffer.byteLength(input) > 512 * 1024) throw Error('经理输入过长或为空。')
      const targets = new Set((Array.isArray(data?.destinations) ? data.destinations : []).map((v) => v.id))
      mkdirSync(this.home, { recursive: true })
      if (lstatSync(this.home).isSymbolicLink()) throw Error('经理工作区不能是链接。')
      cwd = mkdtempSync(join(this.home, 'codex-manager-'))
      for (const [name, value] of [
        ['role.md', policy.role],
        ['schema.json', JSON.stringify(policy.schema)],
        ['models.json', JSON.stringify(descriptor(chosen, policy.role))],
      ]) {
        const path = join(cwd, name)
        writeFileSync(path, value, { mode: 0o600, flag: 'wx' })
        files.push(path)
      }
      const response = await this.run(cwd, input)
      let d
      try {
        d = policy.parse(response)
      } catch {
        throw protocolError()
      }
      if (policy === routing) {
        if (d.target && !targets.has(d.target)) throw protocolError()
        if (!d.target) delete d.target
      }
      this.status = { ok: true, last: new Date().toISOString(), model, effort }
      return d
    } catch (e) {
      const error = e.code ? Error('无法启动本机 Codex 或建立隔离目录。') : e
      this.status = { ok: false, last: new Date().toISOString(), error: error.message, model, effort }
      throw error
    } finally {
      this.session = null
      if (cwd) await cleanup(cwd, files)
    }
  }
  run(cwd, input) {
    return new Promise((resolve, reject) => {
      const child = this.launch(this.exe, args(cwd, this.model, this.effort), {
        shell: false,
        windowsHide: true,
        cwd,
        env: environment(this.root),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let ready = false,
        started = false,
        complete = false,
        message = '',
        buffer = '',
        stderr = '',
        done = false,
        closed = false,
        inputFailed,
        size = 0
      const finish = (err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearTimeout(inputFailed)
        if (!err) return resolve(message)
        if (closed) return reject(err)
        // Termination is asynchronous on Windows. Keep the temporary
        // directory alive until the process releases its working directory.
        const deadline = setTimeout(() => reject(err), 2000)
        child.once('close', () => {
          clearTimeout(deadline)
          reject(err)
        })
        child.kill()
      }
      const timer = setTimeout(() => finish(Error('Codex 经理响应超时，未重试。')), this.timeout)
      this.session = { cancel: () => finish(Error('已关闭 Codex 经理。')) }
      // No child output, error details, conversation or credentials are logged.
      const event = (line) => {
        if (done || !line.trim()) return
        let e
        try {
          e = JSON.parse(line)
        } catch {
          return finish(protocolError())
        }
        if (complete) return finish(protocolError())
        if (e?.type === 'thread.started' && !ready && e.thread_id) {
          ready = true
          return
        }
        if (e?.type === 'turn.started' && ready && !started) {
          started = true
          return
        }
        if (e?.type === 'turn.completed' && started && message) {
          complete = true
          return
        }
        if (e?.type === 'turn.failed' || e?.type === 'error' || e?.item?.type === 'error')
          return finish(
            failure(stderr + ' ' + String(e.error?.message || e.message || e.item?.message || '')),
          )
        if (
          started &&
          ['item.started', 'item.completed'].includes(e?.type) &&
          ['agent_message', 'reasoning'].includes(e?.item?.type)
        ) {
          if (e.type === 'item.completed' && e.item.type === 'agent_message') {
            if (message || typeof e.item.text !== 'string' || !e.item.text.trim())
              return finish(protocolError())
            message = e.item.text
          }
          return
        }
        finish(protocolError())
      }
      child.on('error', () => finish(Error('无法启动本机 Codex CLI。')))
      child.stdin.on('error', () => {
        if (done || inputFailed) return
        inputFailed = setTimeout(() => finish(failure(stderr)), 1000)
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (part) => {
        stderr = (stderr + part).slice(-3000)
      })
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (part) => {
        if ((size += part.length) > 1024 * 1024) return finish(protocolError())
        buffer += part
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) event(line)
      })
      child.on('close', (code) => {
        closed = true
        event(buffer)
        finish(code === 0 && complete && !inputFailed ? null : failure(stderr))
      })
      child.stdin.end(input, 'utf8')
    })
  }
}
