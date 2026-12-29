import { matchingTerminals } from './fleet.mjs'
import { readOnlyRequest } from './assignment.mjs'
import { contains, historyRefs, taskRefs } from './references.mjs'
const clean = (s) =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim()
const maxResults = 10
const terminalAddress = /\b(?:pts\/\d+|pid\s*[:：]?\s*\d+)\b/i
const forward =
  /^(?:请|帮我|替我|麻烦|再|\s)*(?:追问|问问|转告|发给|转发给|派给|派发给|派到|交给|转交给|让)\s*(?:原(?:来的)?(?:会话|终端|窗口))?\s*(?:([a-z0-9_.@-]+)\s+)?(?:pts\/\d+|pid\s*[:：]?\s*\d+|H[1-9]\d{0,11})\b/i
const lookup =
  /(?:查找|搜索|搜一下|检索|查一下|找一下|搜|找|查)\s*(?:一下)?(?:有关|关于)?\s*(?:历史(?:对话|会话|记录)?|对话记录)?\s*[:：]?\s*(.+?)(?:的?(?:相关)?(?:历史(?:对话|会话|记录)?|对话记录|会话))?[。？?]*$/i
const askHistory = /历史(?:记录|对话|会话)?|对话记录|之前的会话|上次聊|上次讨论|最近.{0,5}会话/
const summary =
  /终端|会话|进度|进展|在忙|在干|在做|阻塞|卡住|汇总|卡点|工作情况|任务情况|需要我|等我|谁在|status|progress|summarize/i
const explicitTool = (s) =>
  /\bcodex\b/i.test(s) ? 'codex' : /\b(?:agy|antigravity)\b/i.test(s) ? 'agy' : ''
const toolKey = (tool) => (tool === 'agy' ? 'antigravity' : tool)
const sameOrigin = (h, row) => row.origin === h.kind + ':' + h.alias
function historyPath(row, host) {
  if (sameOrigin(host, row) && row.path?.startsWith('/')) return row.path
  if (host.kind === 'wsl' && row.origin === 'windows' && (!host.path || host.autoPath)) {
    const m = /^([A-Za-z]):[\\/](.+)/.exec(row.path?.replace(/^\\\\\?\\/, '') || '')
    if (m) return '/mnt/' + m[1].toLowerCase() + '/' + m[2].replaceAll('\\', '/')
  }
  return host.path
}
export function workPath(row, host) {
  const path = historyPath(row, host)
  if (
    !path ||
    !path.startsWith('/') ||
    path.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(path) ||
    path.split('/').includes('..')
  )
    throw Error('历史记录没有有效的目标目录，请在运行环境中设置项目目录。')
  return path
}
function checkOriginal(rows, ref, p) {
  if (rows.length !== 1) throw Error('未找到唯一的原会话。请说一下要继续哪项工作。')
  const row = rows[0]
  if (
    !row.bridgeReady ||
    row.stale ||
    row.parentAgent ||
    !row.historyRef ||
    row.source !== 'vscode' ||
    (ref && row.historyRef !== ref) ||
    (p.originalTerminal &&
      (row.id !== p.originalTerminal || row.hostId !== p.hostId || row.pid !== p.originalPid))
  )
    throw Error('原会话未连接或身份已变，当前没有派发。你可以让我另开独立会话。')
  return row
}
// Resolve concrete identities on this computer. The model receives excerpts only
// and cannot choose a host, terminal, archive or the contents of a new job.
export function recall(history, msg, ctx, p) {
  const rows = matchingTerminals(msg, ctx)
  let requested = historyRefs(msg)
  const selected = p.historyRef ? String(p.historyRef).toUpperCase() : ''
  let action = p.historyAction || ''
  let query = '',
    original
  if (
    (action && !['original', 'handoff', 'ask'].includes(action)) ||
    (action && !selected) ||
    (!action && p.originalTerminal)
  )
    throw Error('请重新选择历史会话和操作。')
  if (selected) {
    if (action === 'original' && requested.some((ref) => ref !== selected))
      throw Error('所选原会话与消息中的编号不一致，请核对后再派发。')
    requested = [selected]
    action ||= 'ask'
  }
  // Keep the reference for evidence, without requiring a writable terminal.
  if (ctx.noWrite || readOnlyRequest(msg, action === 'original')) {
    ctx.noWrite = true
    if (requested.length) action = 'ask'
  }
  if (action === 'original') {
    if (!p.originalTerminal) throw Error('请选择原终端')
    original = checkOriginal(
      ctx.terminals.filter((t) => t.id === p.originalTerminal && t.hostId === p.hostId),
      selected,
      p,
    )
  } else if (!action && !ctx.noWrite && (requested.length || terminalAddress.test(msg)) && forward.test(msg)) {
    if (requested.length > 1 || (msg.match(/\bpts\/\d+\b/gi) || []).length > 1)
      throw Error('一次请只指定一个原终端。')
    const prefix = forward.exec(msg)
    const hostName = prefix[1]?.toLowerCase()
    const addressed = prefix[0].match(/\bH\d+$/i)?.[0].toUpperCase()
    if (addressed && addressed !== requested[0]) throw Error('请核对原会话编号，暂未派发。')
    if (requested.length && terminalAddress.test(msg)) throw Error('请只用一种编号指定原会话。')
    const group = hostName
      ? ctx.hosts.filter((h) =>
          [h.alias, h.name, ...(h.id === 'local' ? ['wsl'] : [])].some(
            (a) => a?.toLowerCase() === hostName,
          ),
        )
      : ctx.hosts
    const targets = ctx.terminals.filter((t) => group.some((h) => h.id === t.hostId))
    const tty = msg.match(/\bpts\/\d+\b/i)?.[0]?.toLowerCase(),
      pid = msg.match(/\bpid\s*[:：]?\s*(\d+)\b/i)?.[1]
    original = checkOriginal(
      targets.filter((t) =>
        requested.length ? t.historyRef === requested[0] : tty ? t.tty === tty : t.pid === Number(pid),
      ),
      requested[0],
      p,
    )
    requested = [original.historyRef]
    action = 'original'
  }
  if (action === 'handoff' || action === 'original') {
    if (p.terminalId || p.taskId || taskRefs(msg).length) throw Error('请只选择一个交接目标。')
    if (original) {
      ctx.selectedHostId = original.hostId
      ctx.selectedTool = original.tool
    }
    if (
      !ctx.hosts.some((h) => h.id === ctx.selectedHostId) ||
      !['codex', 'antigravity', 'opencode'].includes(ctx.selectedTool)
    )
      throw Error('请确认执行环境和接手工具。')
  }
  if (!action && requested.length) {
    const handoff =
      /^(?:请|帮我|麻烦|把|将|\s)*(?:把|将)?\s*H[1-9]\d*\s*(?:的(?:历史|上下文|工作|任务))?\s*(?:转交给|交给|转给|移交给)\s*(codex|agy|antigravity)\b/i.exec(
        msg,
      )
    if (handoff && requested.length === 1) {
      if (p.taskId || p.terminalId) throw Error('请先解除当前任务或终端选择。')
      const matches = ctx.hosts.filter((h) =>
        [h.alias, h.name, ...(h.id === 'local' ? ['本机', '本地', 'wsl'] : [])].some(
          (a) => contains(msg, a),
        ),
      )
      if (matches.length > 1) throw Error('请只指定一个目标环境。')
      ctx.selectedHostId = matches[0]?.id || p.hostId
      ctx.selectedTool = toolKey(handoff[1].toLowerCase())
      action = 'handoff'
    } else action = 'ask'
  }
  if (
    !action &&
    !p.taskId &&
    /^(?:那|再|它|这段|这个会话|刚才|接着说|继续说|为什么|还有什么)/.test(msg) &&
    /[?？]|什么|怎样|进度|哪里|哪些|细节|情况|吗$/.test(msg)
  ) {
    const recent = historyRefs(ctx.history.at(-1)?.text || '')
    if (recent.length === 1) {
      requested = recent
      action = 'ask'
    }
  }
  const address = terminalAddress.test(msg)
  const quoted = msg.match(/[“「『"](.{1,120}?)[”」』"]/u)?.[1]
  if (!action && !address && askHistory.test(msg) && !p.taskId) {
    const term =
      msg.match(lookup)?.[1] || msg.match(/(?:历史(?:对话|会话|记录)?|对话记录)\s*[:：]\s*(.+)/)?.[1]
    query = clean(quoted || term)
      .replace(/^(?:关于|有关)/, '')
      .slice(0, 120)
    const src = history
      .status()
      .sources.filter((s) =>
        [s.name, s.alias].some((a) => contains(msg, a)),
      )
    const opts = {
      tool: explicitTool(msg),
      origin: src.length === 1 ? src[0].id : '',
      show: 'readable',
      limit: 6,
      q: query,
      deep: !!query,
    }
    requested = history
      .search(opts)
      .rows.filter((t) => t.source !== 'manager')
      .map((t) => t.ref)
    action = 'ask'
  } else if (action === 'ask') {
    query = clean(quoted || msg.match(/(?:搜索|检索|查找)\s*[:：]?\s*(.+)/)?.[1]).slice(0, 120)
  } else if (!action && !p.taskId && (address || summary.test(msg)) && !taskRefs(msg).length) {
    requested = rows.filter((t) => t.historyRef && !t.parentAgent).map((t) => t.historyRef)
    if (
      address ||
      (!p.taskId &&
        /(?:所有|每个|各个|全部|当前|这些|现有|现在|几个|现在的).{0,14}(?:终端|会话).{0,20}(?:忙|做|干|情况|进展|进度|阻塞|卡|汇总|处理什么)/.test(
          msg,
        ))
    )
      action = 'ask'
  }
  if (requested.length > maxResults && historyRefs(msg).length > maxResults)
    throw Error('一次最多可比较 10 段对话。')
  requested = [...new Set(requested)].slice(0, maxResults)
  const budget = Math.min(7600, Math.floor(14000 / Math.max(requested.length, 1)))
  const records = requested.map((ref) => history.get(ref))
  if (['original', 'handoff'].includes(action) && (!records[0]?.count || records[0].source === 'manager'))
    throw Error('这段历史无法用于继续工作，请选择有正文的工作会话。')
  ctx.historyAction = action
  ctx.readings = records.map((row) => {
    const terminal = ctx.terminals.find((t) => t.historyRef === row.ref)
    const data = history.context(row.ref, { budget, q: query })
    if (terminal)
      data.terminal = {
        tty: terminal.tty,
        host: ctx.hosts.find((h) => h.id === terminal.hostId)?.name,
        stale: !!terminal.stale,
      }
    return data
  })
  return { action, original, row: records[0], query, address }
}
export function references(readings, brief = false) {
  return readings
    .map((e) => {
      const target = [
        e.ref,
        e.terminal?.host || e.origin,
        e.terminal?.tty,
        e.tool === 'agy' ? 'AGY' : 'Codex',
        e.messageCount ? e.messageCount + ' 条消息' : '仅有元数据',
      ]
        .filter(Boolean)
        .join(' · ')
      if (brief) return target
      const tail = e.excerpts?.at(-1)
      return (
        target +
        '\n' +
        clean(e.title).slice(0, 110) +
        '\n' +
        (e.missing ||
          (tail?.role === 'user' ? '用户' : '助手') +
            ' · ' +
            clean(tail?.text).slice(0, readings.length === 1 ? 750 : 220))
      )
    })
    .join(brief ? '\n' : '\n\n')
}
