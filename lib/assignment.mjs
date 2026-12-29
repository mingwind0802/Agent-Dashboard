import { matchingTerminals } from './fleet.mjs'
import { redact } from './history.mjs'
import { projectHost } from './project-host.mjs'
import { contains, historyRefs } from './references.mjs'
import { requestedRole } from './work-roles.mjs'
const words = { codex: /\bcodex\b/i, antigravity: /\b(agy|antigravity)\b/i, opencode: /\bopen[ -]?code\b/i }
const tools = Object.keys(words)
export const namedTools = (text) => tools.filter((k) => words[k].test(text.normalize('NFKC')))
const nameOf = (path) => path?.split('/').filter(Boolean).at(-1) || ''
const addressHost = (text, h) =>
  [h.alias, h.name, ...(h.id === 'local' ? ['本机', '本地', 'WSL', 'Windows'] : [])].some((v) =>
    contains(text, v),
  )
const existing =
  /(?:原(?:来|先)?的?|之前的|刚才的|现有的?|已有的?)(?:那[条个]?)?(?:窗口|会话|终端|助手)|转告|告诉它|让它|给它发|让他|发给|追问|问问|催下|催一下/
const fresh = (msg) =>
  /(?:新开|另开|另起|新建|单独开|新起|再开|开一个新|不要用原|不用原|换个会话|(?:创建|启动|开个).{0,16}(?:会话|窗口|助手|任务|终端|agent))/i.test(msg) ||
  !!requestedRole(msg)
const imperative =
  /(?:继续|转交|转告|派给|发给|分派给|让它|给它发|催一下|追加|请它|交给|接着|重试|帮我改|帮我修|让.{0,24}(?:核对|检查|更新|重新|修复|处理|给|执行|汇报|做|接手))/
const negative =
  /(?:先别|暂时别|不许|禁止|不用|不要|不能|不必|别再|暂不|无需|不需要).{0,5}(?:派|提交|转交|操作|继续|执行|发送|发给|转发|打扰|联系)/
const relay = /^(?:请|帮我|替我|麻烦|再|\s)*(?:追问|问问|转告|发给|转发给|派给|派发给|派到|交给|转交给|告诉它|告诉他)/
const pause =
  /(?:先不|暂时不|暂不|先别|暂时别|别|还不|不要)\s*(?:发(?:送|给|消息|出去|过去)?(?=$|[\s,。.!?]|让|把|到)|派单|派发|转交)/
const deferred =
  /(?:等|待)我.{0,8}(?:确认|同意|批准|点头)(?:后|之后)?再(?:让|发|转|派|继续|执行)|(?:等一下|稍后|等会儿?)再(?:让|发给|转交|派给)/
// A question *about* forwarding is not a request to do so. Conversely, the
// question after an explicit "追问 H1" belongs to the intended recipient.
export function readOnlyRequest(text, attached = false) {
  const q = text.normalize('NFKC').trim().replace(/\s+/g, ' ')
  if (negative.test(q) || pause.test(q) || deferred.test(q)) return true
  if (relay.test(q)) return false
  if (/^(?:请问|那|现在|你|我|\s)*(?:假如|如果|假设|(?:能否|是否可以|可不可以|能不能)让)/.test(q)) return true
  if (
    /(?:派单|派发|发送|转交|继续|执行)(?:之)?前(?:请)?先(?:问我|确认(?:一下)?(?:$|[\s,。.!?]))/.test(q) &&
    !/实现|开发|新增|添加|功能/.test(q)
  )
    return true
  if (
    /(?:让|叫|派给|转交给|发给|继续|接着|派发)/.test(q) &&
    !/(?:解释|回答|说明|分析|评估|报告|汇报|告诉我|问问|追问)/.test(q) &&
    /(?:会有?(?:怎样|怎么样|如何|发生什么|什么(?:风险|影响|后果))|是否可行|可以吗|合适吗|好不好|行不行)(?:呢)?[。.!?]*$/.test(q)
  )
    return true
  if (attached) return false
  if (/能否解释|能不能解释/.test(q)) return true
  return (
    !/^(?:请|帮我|麻烦|再|\s)*让/.test(q) &&
    /(?:看[看下]|看一下|查看|查一下|查询|汇总|了解).{0,32}(?:进度|进展|状态|卡点|阻塞)(?:如何|怎样|怎么样|呢|了)?[。.!?]*$/.test(q) &&
    !/(?:修复|开发|实现|重构|添加|增加|继续|然后|改进|优化)/.test(q)
  )
}
const userQuestion =
  /(?:是不是|可不可以|能不能|是否|怎么样|为什么|什么情况|如何|怎么样了|进展|进度|吗|么|[?？])[\s。？?]*$/
const valid = (r) => r.bridgeReady && r.historyRef && !r.stale && !r.parentAgent && r.source === 'vscode'
const short = (s, n = 150) =>
  redact(s || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)
function purpose(history, row) {
  const data = history.context(row.historyRef, { budget: 1100 })
  return short(data.excerpts?.findLast((m) => m.role === 'user')?.text, 240)
}
export function pinContext(msg, p, ctx, history) {
  ctx.automatic = true
  ctx.alternate =
    /\bagy\s+-a\b|(?:AGY|antigravity)\s*(?:的)?(?:备用|第二)(?:个)?(?:号|账号)|(?:备用|第二)(?:个)?(?:号|账号)\s*(?:的)?(?:AGY|antigravity)\b/i.test(
      msg.normalize('NFKC'),
    )
  const hostHints = ctx.hosts.filter((h) => addressHost(msg, h))
  const requested = historyRefs(msg)
  ctx.noWrite = readOnlyRequest(msg, p.historyAction === 'original')
  const direct =
    imperative.test(msg) &&
    !ctx.noWrite &&
    (!userQuestion.test(msg) || /^(?:请|帮我)?(?:追问|问问|派给|转告|发给|告诉)/.test(msg))
  // Direct references and explicit attachments cannot be re-routed by a model.
  if (
    !p.historyAction &&
    !p.taskId &&
    !p.terminalId &&
    direct &&
    !fresh(msg) &&
    !/(?:交给|移交给|转给)\s*(?:codex|agy|antigravity|opencode)\b/i.test(msg)
  ) {
    const namedTty = /\b(?:pts\/\d+|pid\s*[:：]?\s*\d+)\b/i.test(msg)
    if (
      requested.length > 1 ||
      (namedTty && requested.length) ||
      (msg.match(/\b(?:pts\/\d+|pid\s*[:：]?\s*\d+)\b/gi) || []).length > 1
    )
      throw Error('一次只向一个原会话派发。你想先让哪个项目继续？')
    if (
      (namedTty || requested.length) &&
      !/^(?:请|麻烦|帮我|再|\s)*(?:追问|转告|发给|派给|派发给|派到|交给|转交给|让)\s*(?:[a-z0-9_.@-]+\s+)?(?:pts\/\d+|pid\s*\d+|H\d+)\b/i.test(
        msg,
      )
    ) {
      const matches = (
        namedTty ? matchingTerminals(msg, ctx) : ctx.terminals.filter((r) => r.historyRef === requested[0])
      ).filter((r) => !hostHints.length || hostHints.some((h) => h.id === r.hostId))
      if (matches.length !== 1 || !valid(matches[0]))
        throw Error('未找到唯一可直发的原会话。可以告诉我是哪项工作，或让我另开独立会话。')
      const t = matches[0]
      Object.assign(p, {
        historyRef: t.historyRef,
        historyAction: 'original',
        originalTerminal: t.id,
        originalPid: t.pid,
        hostId: t.hostId,
      })
    }
  }
  const ref = p.historyRef || requested[0]
  if (!ctx.noWrite && ref && (p.historyAction === 'handoff' || /交给|移交给|转给/.test(msg))) {
    const record = history.get(ref)
    const source = ctx.hosts.filter(
      (h) => record.origin === h.kind + ':' + h.alias || (record.origin === 'windows' && h.kind === 'wsl'),
    )
    const dest = hostHints.length === 1 ? hostHints[0] : projectHost(source, record.path)
    if (hostHints.length > 1 || !dest) throw Error('没有唯一可用的接手环境，请说一下接手项目名称。')
    p.hostId = dest.id
    ctx.selectedHostId = dest.id
  }
  ctx.hostHints = hostHints.map((h) => h.id)
}
export function optionsFor(msg, ctx, history, p, prior) {
  if (prior.action || p.taskId || ctx.groupQuery || ctx.noWrite) return
  const typed = namedTools(msg)
  if (ctx.requestedCodex && !typed.length) typed.push('codex')
  const forced = typed.length === 1 ? typed[0] : ''
  const preferCodex = ctx.preferCodex === true && !typed.length && !ctx.alternate
  const newSession = fresh(msg)
  const allowed = (h) =>
    (!ctx.hostHints.length || ctx.hostHints.includes(h.id)) && (!p.terminalId || h.id === p.hostId)
  const hosts = ctx.hosts.filter((h) => allowed(h) && (!ctx.alternate || h.agyAlternate))
  const candidates = []
  let serial = 0
  const projectNames = new Set()
  for (const h of hosts) {
    for (const dir of [h.path, ...ctx.terminals.filter((t) => t.hostId === h.id).map((t) => t.path)]) {
      const name = nameOf(dir)
      if (name.length > 2 && contains(msg, name)) projectNames.add(name.toLowerCase())
    }
  }
  const matchPath = (path) => !projectNames.size || projectNames.has(nameOf(path).toLowerCase())
  const known = new Set()
  const addNew = (h, path, t) => {
    if (!matchPath(path) || !path?.startsWith('/') || h.health === 'offline') return
    if (p.terminalId && (p.terminalId !== t?.id || p.terminalPath !== path)) return
    // Filter new sessions within this destination only. An unrelated host with
    // Codex must never displace this project or one of its existing sessions.
    const selected = preferCodex && h.tools?.includes('codex') ? 'codex' : forced
    for (const tool of tools) {
      if ((selected && selected !== tool) || !h.tools?.includes(tool)) continue
      const key = JSON.stringify([h.kind, h.alias, path, tool])
      if (known.has(key)) continue
      known.add(key)
      candidates.push({
        id: 'N' + ++serial,
        hostId: h.id,
        tool,
        terminalId: t?.id,
        path,
        view: { kind: '新会话', project: nameOf(path), environment: h.name, tool },
      })
    }
  }
  for (const h of hosts) {
    const rows = ctx.terminals.filter((t) => t.hostId === h.id && !t.parentAgent && !t.stale)
    for (const t of rows) {
      if (
        ctx.alternate ||
        ctx.requestedCodex ||
        newSession ||
        p.terminalId ||
        !valid(t) ||
        !matchPath(t.path) ||
        (forced && forced !== t.tool)
      )
        continue
      if (ctx.terminals.filter((r) => r.historyRef === t.historyRef).length !== 1) continue
      candidates.push({
        id: t.historyRef,
        hostId: h.id,
        tool: t.tool,
        original: t,
        view: {
          kind: '原会话',
          project: nameOf(t.path),
          environment: h.name,
          tool: t.tool,
          tty: t.tty,
          title: short(t.historyTitle),
          note: short(t.note),
          ...(t.groupId && { groupTitle: short(t.groupTitle) }),
          recentUserGoal: purpose(history, t),
        },
      })
    }
    if (!existing.test(msg) || newSession || p.terminalId || ctx.alternate) {
      if (!p.terminalId) addNew(h, h.path)
      for (const t of rows) if (t.id === p.terminalId || valid(t)) addNew(h, t.path, t)
    }
  }
  const last = candidates.find((c) => c.id === ctx.previousRef)
  const keep =
    last &&
    /^(?:请|那|让|再|叫|帮我|麻烦|\s)*(?:它|这个会话|该会话|接着|继续|刚才的|上一个|告诉它)/.test(msg) &&
    !projectNames.size
  // A note is evidence for the manager. Only a directly addressed note
  // may exclude the other projects before the manager sees the choices.
  const named = candidates.filter((c) => {
    const note = c.original?.note
    if (!contains(msg, note)) return false
    const pos = msg.toLowerCase().indexOf(note.toLowerCase())
    return (
      /(?:让|叫|交给|转告|告诉|派给|发给|追问|问问|终端|会话)\s*$/.test(msg.slice(0, pos)) ||
      (pos === 0 && /^\s*(?:继续|接着|再补|重试)/.test(msg.slice(note.length)))
    )
  })
  ctx.choices = named.length ? named : keep ? [last] : candidates
  ctx.selectedHostId = ctx.choices[0]?.hostId || hosts[0]?.id
  ctx.selectedTool = ctx.choices[0]?.tool
  ctx.autoContinuation = !!(
    ctx.choices.some((x) => x.original) &&
    (existing.test(msg) || imperative.test(msg) || keep)
  )
}
export function selectChoice(ctx, local, d) {
  let list = ctx.choices
  if (local.plannerTool) list = list.filter((c) => c.tool === local.tool)
  let choice = list.find((x) => x.id === d.target)
  if (!choice && !d.target && list.length === 1) choice = list[0]
  if (!choice) return { intent: 'clarify', reply: '暂未派发。请描述一下你说的是哪个项目，或要继续哪件事。' }
  return {
    ...local,
    hostId: choice.hostId,
    tool: choice.tool,
    choice,
    complex: local.complex || d.complex,
    neon: true,
  }
}
