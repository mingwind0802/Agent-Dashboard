'use strict'
const C = require('./core.cjs')
const { call } = require('./transport.cjs')

const display = (tool) => ({ antigravity: 'AGY', codex: 'Codex', opencode: 'OpenCode' })[tool] || 'AI'
const allowedJob = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)
const visible = (term) => term && !term.exitStatus && term.creationOptions?.pty === undefined
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function processId(term) {
  let timer
  try {
    const value = await Promise.race([
      term.processId,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 1200)
      }),
    ])
    return C.pid(value) ? value : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function bridge(vscode, post = call, settle = wait) {
  const win = vscode.window
  const windowId = C.id()
  const rows = new Map(),
    handled = new Map()
  let disposed = false,
    currentPoll,
    timer
  let env,
    connected = false,
    count = 0
  const badge = win.createStatusBarItem(vscode.StatusBarAlignment.Right, 3)
  badge.command = 'agentDeckCoordinator.status'
  function render() {
    if (disposed) return
    if (!env) return badge.hide()
    badge.text = connected ? '$(terminal) Agent Dashboard ' + count : '$(plug) Agent Dashboard'
    badge.tooltip = connected
      ? 'Agent Dashboard · ' + env.alias + ' · 可转交 ' + count + ' 个 AI 终端'
      : 'Agent Dashboard · 等待本机调度台'
    badge.show()
  }
  function rowFor(term) {
    let row = rows.get(term)
    if (!row) {
      row = { term, terminalId: C.id() }
      rows.set(term, row)
    }
    return row
  }
  function retire(term) {
    const old = rows.get(term)
    if (old) old.closed = true
    rows.delete(term)
  }
  function schedule(ms = 250) {
    if (disposed) return
    clearTimeout(timer)
    timer = setTimeout(() => void sync(), ms)
  }
  function begin(e) {
    retire(e.terminal)
    const row = rowFor(e.terminal)
    const detected = C.invocation(e.execution.commandLine)
    if (!detected) {
      // A low-confidence label is not evidence. For simple allowlisted
      // launches the host must independently verify the live process twice,
      // just as for a terminal opened before the extension was installed.
      // Never inspect output or recover a conversation ID from this label.
      const label=e.execution.commandLine?.value
      row.blocked = !(typeof label==='string' && /^(?:agy(?:[ ]+-a)?|codex)$/.test(label.trim()))
      schedule()
      return
    }
    Object.assign(row, detected, { execution: e.execution })
    schedule()
    // No scrollback, general shell output or command arguments are transmitted.
    // Only inspect the CLI's startup banner for a labelled conversation ID.
    if (!row.conversationId)
      void (async () => {
        let bytes = 0
        try {
          for await (const part of e.execution.read()) {
            if (disposed || row.closed || row.execution !== e.execution || (bytes += part.length) > 65536)
              break
            const result = C.evidence(part, row.tool)
            if (result) {
              row.conversationId = result
              schedule()
              break
            }
          }
        } catch {}
      })()
  }
  function end(e) {
    const row = rows.get(e.terminal)
    if (!row || (row.execution && row.execution !== e.execution)) return
    retire(e.terminal)
    rowFor(e.terminal).blocked = true
    schedule()
  }
  function current(row) {
    return (
      !disposed &&
      row &&
      !row.closed &&
      visible(row.term) &&
      rows.get(row.term) === row &&
      win.terminals.includes(row.term) &&
      env?.alias === C.environment(vscode)?.alias &&
      env?.hostKind === C.environment(vscode)?.hostKind
    )
  }
  function payload(row, target) {
    return {
      protocol: C.protocol,
      windowId,
      hostKind: env.hostKind,
      alias: env.alias,
      terminalId: row.terminalId,
      leaderPid: row.leaderPid,
      tool: target.tool,
      activePid: target.activePid,
      conversationId: target.conversationId || undefined,
    }
  }
  function remember(jobId, ack) {
    handled.set(jobId, ack)
    if (handled.size > 2048) handled.delete(handled.keys().next().value)
    if (ack) void post('ack', ack).catch(() => {})
  }
  // Prefer an interrupted transfer to modifying an input line that the user
  // may be editing. Focus and active-terminal events invalidate both phases.
  function inUse(term) {
    return win.activeTerminal === term && win.state?.focused !== false
  }
  function interaction() {
    for (const row of rows.values()) if (inUse(row.term)) row.interaction = (row.interaction || 0) + 1
    schedule()
  }
  function sameWindow(value) {
    return (
      value?.protocol === C.protocol &&
      value.windowId === windowId &&
      value.alias === env?.alias &&
      value.hostKind === env?.hostKind
    )
  }
  async function deliver(row, job) {
    if (!allowedJob(job?.jobId) || disposed) return
    if (handled.has(job.jobId)) {
      const ack = handled.get(job.jobId)
      if (ack) void post('ack', ack).catch(() => {})
      return
    }
    if (!row) return
    remember(job.jobId, null)
    const base = {
      ...payload(row, job),
      jobId: job.jobId,
      historyRef: job.historyRef,
      verified: job.verified,
      binding: job.binding,
    }
    const epoch = row.interaction
    const quiet = () => !inUse(row.term) && epoch === row.interaction
    let state = 'expired'
    const target = row.target
    const eligible = () =>
      current(row) && sameWindow(job) && C.sameTarget(row.target, target) && C.matches(row, target, job)
    const verify = async (phase) => {
      if (
        !eligible() ||
        !quiet() ||
        (await processId(row.term)) !== job.leaderPid ||
        !eligible() ||
        !quiet()
      )
        return false
      const result = await post('check', { ...base, phase })
      return (
        result?.ok === true &&
        result.phase === phase &&
        result.jobId === job.jobId &&
        C.sameTarget(result, job) &&
        (await processId(row.term)) === job.leaderPid &&
        Number.isSafeInteger(result.issued) &&
        Math.abs(Date.now() - result.issued) < 1500 &&
        eligible() &&
        quiet()
      )
    }
    if (row.inFlight) {
      remember(job.jobId, { ...base, state: 'busy' })
      return
    }
    row.inFlight = true
    try {
      if (!(await verify('write')) || !eligible() || !quiet()) {
        if (!quiet()) state = 'busy'
        return
      }
      // Codex treats an immediate Enter attached to rapid plain text as
      // a pasted line break. Do not synthesize escape keys or retry Enter.
      state = 'partial'
      row.term.sendText('# 项目经理转交 ' + job.text, false)
      await settle(350)
      if (!(await verify('commit')) || !eligible() || !quiet()) return
      row.term.sendText('', true)
      state = 'submitted'
    } catch {
      if (state !== 'partial') state = 'error'
    } finally {
      row.inFlight = false
      remember(job.jobId, { ...base, state })
    }
  }
  async function poll() {
    const prior = env
    env = C.environment(vscode)
    if (prior && prior.alias !== env?.alias) for (const term of rows.keys()) retire(term)
    if (!env) {
      connected = false
      return
    }
    const session = env
    const items = await Promise.all(
      win.terminals.filter(visible).map(async (term) => {
        const cwd = term.shellIntegration?.cwd || term.creationOptions?.cwd
        // Remote Shell Integration may report file:///home/... even in a
        // trusted Remote SSH window. A Windows drive or UNC stays local.
        const remotePath =
          env.alias !== 'local' &&
          cwd?.scheme === 'file' &&
          /^\/(?!\/|[a-z]:)/i.test(cwd?.path || '') &&
          !cwd.path.includes('\\')
        if (cwd?.scheme && !remotePath && C.authority(cwd) !== env.alias) return
        const row = rowFor(term)
        const pid = await processId(term)
        // Do not announce a live transfer as closed on a missed heartbeat.
        // Each grant still requires its own successful, current PID probe.
        if (!pid && current(row) && row.inFlight) throw Error('进程号暂不可用')
        if (!pid || !current(row)) return
        if (row.leaderPid && row.leaderPid !== pid) {
          retire(term)
          return
        }
        row.leaderPid = pid
        return C.terminalInfo(row, win.activeTerminal === term, cwd?.path || session.workspace)
      }),
    )
    if (disposed) return
    const terminals = items.filter(Boolean)
    const res = await post('poll', {
      windowId,
      alias: env.alias,
      hostKind: env.hostKind,
      terminals,
      protocol: C.protocol,
    })
    if (disposed || res?.protocol !== C.protocol || res.ok !== true || !Array.isArray(res.targets))
      throw Error('未同步')
    const records = new Map([...rows.values()].map((row) => [row.terminalId, row]))
    for (const row of records.values()) row.target = undefined
    count = 0
    for (const target of res.targets) {
      const row = records.get(target.terminalId)
      if (
        !current(row) ||
        !sameWindow(target) ||
        !C.tools.includes(target.tool) ||
        !C.pid(target.activePid) ||
        (target.leaderPid && row.leaderPid !== target.leaderPid)
      )
        continue
      if (row.activePid && row.activePid !== target.activePid) {
        retire(row.term)
        continue
      }
      row.activePid = target.activePid
      row.target = target
      row.conflict = !!(
        (row.tool && row.tool !== target.tool) ||
        (row.conversationId && target.conversationId && row.conversationId !== target.conversationId)
      )
      if (!row.blocked && !row.conflict && target.verified === true) count++
    }
    connected = true
    for (const job of res.jobs || []) void deliver(records.get(job.terminalId), job)
  }
  function sync() {
    if (disposed) return Promise.resolve()
    if (currentPoll) return currentPoll
    currentPoll = poll()
      .catch(() => {
        connected = false
        for (const row of rows.values()) if (!row.inFlight) row.target = undefined
      })
      .finally(() => {
        currentPoll = null
        render()
        schedule(2500)
      })
    return currentPoll
  }
  async function bind() {
    const term = win.activeTerminal
    await sync()
    const row = rows.get(term),
      target = row?.target
    if (!connected || !current(row) || !target || row.blocked || row.conflict || term !== win.activeTerminal) {
      await win.showWarningMessage('请先选中运行中的 AI 终端，确认调度台已核对前台程序和会话身份。')
      return
    }
    const label = display(target.tool) + ' · ' + env.alias + ' · PID ' + target.activePid
    const value = await win.showInputBox({
      title: '绑定历史会话 · ' + label,
      prompt: '从调度台复制此终端的原始会话 ID。请勿输入密码、命令或令牌。',
      value: target.conversationId || row.conversationId || '',
      validateInput: (v) => (C.conversation(v.trim(), target.tool) ? undefined : '请输入有效的会话 ID'),
    })
    if (!value) return
    const conversationId = C.conversation(value.trim(), target.tool)
    if (
      !conversationId ||
      (row.conversationId && conversationId !== row.conversationId) ||
      (target.conversationId && conversationId !== target.conversationId)
    ) {
      await win.showWarningMessage('已识别的会话 ID 不一致，本次没有更改绑定。')
      return
    }
    if (
      (await win.showWarningMessage(
        '关联到 ' + label + '？',
        { modal: true, detail: conversationId + '\n只登记对应关系，不向终端输入内容。' },
        '确认关联',
      )) !== '确认关联'
    )
      return
    try {
      if (
        !current(row) ||
        win.activeTerminal !== term ||
        row.target?.activePid !== target.activePid ||
        row.target.tool !== target.tool ||
        row.conflict
      )
        throw Error()
      const res = await post('bind', { ...payload(row, target), conversationId })
      if (!res.ok) throw Error()
      row.conversationId = conversationId
      void win.showInformationMessage('已关联历史会话。手动关联仅供查看，无法用于后台派发。')
      schedule()
    } catch {
      void win.showWarningMessage('绑定未成功，请重新核对窗口、终端和历史 ID。')
    }
  }
  function status() {
    if (!env) return win.showWarningMessage('请使用本地可信窗口或已登记的 Remote SSH 工作区。')
    if (!connected) return win.showWarningMessage('未连接到 Agent Dashboard，请使用 Start.cmd 打开调度台。')
    return win
      .showInformationMessage(
        'Agent Dashboard · ' + env.alias + ' 已接入 ' + count + ' 个可核对的 AI 终端。',
        '绑定当前终端',
      )
      .then((x) => x && bind())
  }
  function dispose() {
    disposed = true
    clearTimeout(timer)
    for (const term of rows.keys()) retire(term)
    badge.dispose()
  }
  return { begin, end, sync, schedule, retire, bind, status, dispose, interaction }
}
function activate(context) {
  const vscode = require('vscode')
  if (process.platform !== 'win32' || !vscode.workspace.isTrusted) return
  const instance = bridge(vscode)
  const win = vscode.window
  context.subscriptions.push(
    instance,
    win.onDidOpenTerminal(() => instance.schedule()),
    win.onDidCloseTerminal((t) => {
      instance.retire(t)
      instance.schedule()
    }),
    win.onDidChangeActiveTerminal(instance.interaction),
    win.onDidChangeWindowState(instance.interaction),
    win.onDidStartTerminalShellExecution(instance.begin),
    win.onDidEndTerminalShellExecution(instance.end),
    vscode.workspace.onDidChangeWorkspaceFolders(() => instance.schedule()),
    vscode.commands.registerCommand('agentDeckCoordinator.bind', instance.bind),
    vscode.commands.registerCommand('agentDeckCoordinator.status', instance.status),
    vscode.commands.registerCommand('agentDeckCoordinator.refresh', async () => {
      await instance.sync()
      return instance.status()
    }),
  )
  instance.schedule(1)
}
module.exports = { activate, bridge }
