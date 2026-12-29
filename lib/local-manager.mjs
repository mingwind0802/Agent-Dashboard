import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { NeonManager, agyCommand, managerHost } from './neon.mjs'
import { codexCatalog, CodexManager } from './codex-manager.mjs'
const run = promisify(execFile)
export const defaultManager = {
  provider: 'agy',
  account: 'default',
  model: 'gemini-4-neon-high',
  effort: 'high',
}
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
export function compatible(config) {
  const { provider, account, model, effort } = config || {}
  if (
    !['agy', 'codex'].includes(provider) ||
    !['default', 'alternate'].includes(account) ||
    (provider === 'codex' && account !== 'default')
  )
    throw Error('本机经理工具或账号无效。')
  if (
    typeof model !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(model) ||
    !levels.includes(effort)
  )
    throw Error('模型标识或推理强度不正确。')
  const level = provider === 'agy' && model.match(/-(low|medium|high|xhigh|max)$/)?.[1]
  if (level && level !== effort) throw Error('模型和推理强度不匹配。')
  return { provider, account, model, effort }
}
export function agyModels(output) {
  const models = []
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\t+/),
      id = parts[0]
    if (!/^[a-z0-9][a-z0-9.-]{1,99}$/.test(id) || parts.length < 2) continue
    const effort = id.match(/-(low|medium|high|xhigh|max)$/)?.[1]
    models.push({
      id,
      name: parts[1].trim().slice(0, 80),
      efforts: effort ? [effort] : ['low', 'medium', 'high'],
    })
  }
  return models
}
const initial = agyModels(
  [
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-helium',
    'gemini-4-carbon',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
  ]
    .flatMap((id) =>
      ['low', 'medium', 'high', ...(/neon|hydrogen|helium/.test(id) ? ['xhigh'] : [])].map(
        (level) => id + '-' + level + '\t' + id + ' (' + level + ')',
      ),
    )
    .join('\n'),
)
async function agy(home, account, args, timeout = 12000) {
  const [exe, argv] = agyCommand(home, account, args)
  return (await run(exe, argv, { cwd: home, windowsHide: true, timeout, maxBuffer: 256 * 1024 })).stdout
}
// An unavailable login service is not a signed-out account. Never re-run a
// model turn as part of this login-only retry.
export async function loginState(check) {
  for (let i = 0; i < 2; i++) {
    try {
      await check()
      return true
    } catch (error) {
      if (
        /not signed in|not logged in|not authenticated|please log in/i.test(
          String(error.stderr || '') + ' ' + String(error.stdout || ''),
        )
      )
        return false
      if (error.code === 'ENOENT' || error.code === 127) break
    }
  }
  return null
}
const unknownLogin = '暂时无法核实本机 AGY 登录状态。请检查连接，再刷新账号与模型。'
export class LocalManager {
  constructor({ home, config, disabled = false }) {
    this.home = home
    this.disabled = disabled
    this.models = initial
    this.modelAccount = 'default'
    this.accounts = new Map()
    this.activate(config || defaultManager)
  }
  get status() {
    return { ...(this.current?.status || {}), ...this.config, location: 'local' }
  }
  activate(config) {
    // Routing and naming have independent lifetimes and model budgets.
    this.current?.close()
    this.closeSide()
    this.config = compatible(config)
    this.current = this.createManager()
  }
  createManager(side = false) {
    const Type = this.config.provider === 'agy' ? NeonManager : CodexManager
    return new Type({ home: this.home, ...this.config, side })
  }
  createNamer() {
    // Never fall back to the selected manager when Terra is unavailable.
    return new CodexManager({ home: this.home, naming: true, model: 'gpt-6.1-terra', effort: 'low' })
  }
  async decide(_host, data) {
    if (this.disabled) throw Error('隔离测试环境没有启用模型。')
    return await this.current.decide(managerHost, data)
  }
  async askSide({ source, prior = [], question }) {
    if (this.disabled) throw Error('隔离测试环境没有启用模型。')
    if (this.sideWorker) throw Error('侧聊正在回答上一个问题，请稍候。')
    // Keep the selected account and model, but never reuse the routing
    // subprocess or its conversation. The caller supplies this branch only.
    const worker = (this.sideWorker = this.createManager(true))
    try {
      const answer = await worker.decide(managerHost, { source, prior, question })
      if (this.sideWorker !== worker) throw Error('本次侧聊已取消。')
      return answer
    } finally {
      if (this.sideWorker === worker) this.closeSide()
    }
  }
  closeSide() {
    this.sideWorker?.close()
    this.sideWorker = null
  }
  async nameTasks(items) {
    if (this.disabled) throw Error('隔离测试环境没有启用模型。')
    if (!items.length) return []
    if (this.namer) throw Error('Codex 正在整理任务名称。')
    // A background batch has its own policy, subprocess and conversation.
    // Neither its input nor a failure should become part of the chat session.
    const worker = (this.namer = this.createNamer())
    try {
      const rows = await worker.decide(managerHost, { items })
      if (this.namer !== worker) throw Error('本轮命名已取消。')
      return rows
    } finally {
      if (this.namer === worker) {
        this.namer = null
        worker.close()
      }
    }
  }
  close() {
    this.current?.close()
    this.closeSide()
    this.namer?.close()
    this.namer = null
  }
  async account(id) {
    if (this.disabled) return false
    const status = await loginState(() => agy(this.home, id, ['--no-server', 'login', '--status'], 5000))
    this.accounts.set(id, status)
    return status
  }
  refreshModels(account = 'default') {
    if (this.disabled || this.fetching || this.accounts.get(account) === false) return
    this.fetching = agy(this.home, account, ['--no-server', 'models'], 24000)
      .then((raw) => {
        const models = agyModels(raw)
        if (models.length) {
          this.models = models
          this.modelAccount = account
          this.fetched = Date.now()
        }
      })
      .catch(() => {})
      .finally(() => (this.fetching = null))
    return this.fetching
  }
  async catalog() {
    const [primary, secondary, codex] = await Promise.all([
      this.account('default'),
      this.account('alternate'),
      this.disabled ? null : codexCatalog(),
    ])
    if (!this.fetched || Date.now() - this.fetched > 300000) this.refreshModels(this.config.account)
    return {
      providers: [
        {
          id: 'agy',
          name: 'AGY',
          accounts: [
            { id: 'default', name: '默认账号 · Windows', configured: primary },
            { id: 'alternate', name: '备用账号 · 本机 WSL', configured: secondary },
          ],
          models: this.models,
        },
        ...(codex ? [codex] : []),
      ],
    }
  }
  async change(config, switchFrom) {
    const next = compatible(config)
    if (switchFrom) {
      if (
        JSON.stringify(compatible(switchFrom)) !== JSON.stringify(this.config) ||
        this.config.provider !== 'agy' ||
        next.account === this.config.account ||
        JSON.stringify({ ...next, account: this.config.account }) !== JSON.stringify(this.config)
      )
        throw Error('经理配置已更新，请刷新页面后重新切换。')
    }
    if (JSON.stringify(this.config) === JSON.stringify(next)) return
    if (this.disabled) throw Error('测试服务禁止更换真实账号。')
    if (next.provider === 'agy') {
      const signedIn = await this.account(next.account)
      if (signedIn === null) throw Error(unknownLogin)
      if (!signedIn) throw Error('该账号尚未登录本机 AGY。请在设置中先完成登录。')
      if (this.modelAccount !== next.account) this.fetched = 0
    } else {
      const catalog = await codexCatalog()
      if (!catalog.accounts.find((a) => a.id === next.account)?.configured)
        throw Error('本机 Codex 未登录。')
      const known = catalog.models.find((m) => m.id === next.model)
      if (!known || !known.efforts.includes(next.effort)) throw Error('所选 Codex 模型不支持该强度。')
    }
    this.activate(next)
    if (next.provider === 'agy' && this.modelAccount !== next.account) this.refreshModels(next.account)
  }
  async login({ provider, account }) {
    if (this.disabled || provider !== 'agy' || !['default', 'alternate'].includes(account))
      throw Error('登录入口无效。')
    if (this.loginProcess) throw Error('已有登录窗口，请完成或关闭后再试。')
    const signedIn = await this.account(account)
    if (signedIn === null) throw Error(unknownLogin)
    if (signedIn) return { ok: true, already: true }
    const [exe, argv] = agyCommand(
      this.home,
      account,
      account === 'alternate' ? ['--no-server', 'login', '--no-browser'] : ['--no-server', 'login'],
    )
    // Only a click on the account login action opens this interactive console.
    await new Promise((resolve, reject) => {
      // Only Windows Terminal and the official CLI handle credentials.
      // Use a fixed argument vector, never interpolate browser input.
      const terminal = join(process.env.LOCALAPPDATA || '.', 'Microsoft', 'WindowsApps', 'wt.exe')
      if (!existsSync(terminal)) return reject(Error('请安装 Windows Terminal 后重试。'))
      const command = argv.map((v) => v.replaceAll('; ', '\n'))
      const child = spawn(terminal, ['-w', 'new', 'new-tab', '--title', 'AGY Login', exe, ...command], {
        cwd: this.home,
        windowsHide: false,
        shell: false,
        stdio: 'ignore',
      })
      this.loginProcess = child
      child.on('error', () => {
        this.loginProcess = null
        reject(Error('无法启动本机 AGY 登录。'))
      })
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
      child.once('exit', () => (this.loginProcess = null))
    })
    return { ok: true }
  }
}
