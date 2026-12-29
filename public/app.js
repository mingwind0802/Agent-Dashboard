const $ = (id) => document.getElementById(id)
const remotePage = globalThis.location?.hostname?.endsWith('.workers.dev') === true
const readOnly = () => remotePage && !db?.remote?.write
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
const icons = {
  chat: 'M20 11a8 8 0 0 1-8 8H5l-3 2 1.5-6A8.5 8.5 0 1 1 20 11ZM8 10h8M8 14h4',
  branch:
    'M5 3h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3l-4 3v-3H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM13 3v15M6 8h4M6 12h3',
  reply: 'm9 5-6 6 6 6M3 11h11c5 0 7 3 7 8',
  tasks: 'M9 4H5a2 2 0 0 0-2 2v13q0 2 2 2h14q2 0 2-2V6q0-2-2-2h-4M9 3h6v4H9ZM8 14l3 3 5-6',
  term: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM6 9l3 3-3 3m6 0h5',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2',
  settings:
    'm10 2 4 0 1 3 2 1 3-.5 2 3-2 2v3l2 2-2 3-3-.5-2 1-1 3h-4l-1-3-2-1-3 .5-2-3 2-2v-3l-2-2 2-3L7 6l2-1ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
  server:
    'M4 3h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM4 14h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1ZM7 6.5h1m-1 11h1',
  plus: 'M12 5v14M5 12h14',
  x: 'M6 6l12 12M6 18 18 6',
  arrowUp: 'M6 18 18 6M7 6h11v11',
  up: 'M12 20V4M5 11l7-7 7 7',
  down: 'M6 9l6 6 6-6',
  go: 'm9 6 6 6-6 6',
  menu: 'M4 5h16M4 12h16M4 19h16',
  external: 'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1ZM3 9h18M9 9v11',
  cpu: 'M5 5h14v14H5ZM9 9h6v6H9ZM9 2v3m6-3v3m4 4h3m-3 6h3M9 19v3m6-3v3M2 9h3m-3 6h3',
  flow: 'M9 2h6v6H9ZM3 16h6v6H3Zm12 0h6v6h-6ZM12 8v4m-6 4v-4h12v4',
  panel: 'M3 3h18v18H3ZM14 3v18M6 8h4m-4 4h3',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5ZM8.5 12l2.5 2.5 5-5',
  monitor: 'M3 4h18v13H3Zm6 17h6m-3 0v-4',
  refresh: 'M21 4v6h-6M3 20v-6h6M5 8a8.3 8.3 0 0 1 14-1l2 3M3 14l2 3a8.3 8.3 0 0 0 14-1',
  swap: 'M3 8h18l-5-5M21 16H3l5 5',
  gauge: 'M3 18a10 10 0 1 1 18 0H3Zm9-4 5-6M6 12l1 .5M12 6v1',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  folder: 'M3 5h6l2 3h10v12H3z',
  edit: 'M4 16 17 3l4 4L8 20H4ZM14 6l4 4',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l4 2',
}
const icon = (k) =>
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
  icons[k] +
  '"/></svg>'
for (const n of document.querySelectorAll('[data-i]')) n.innerHTML = icon(n.dataset.i)
const names = { chat: '全局项目经理', tasks: '任务视图', term: '会话列表', history: '会话历史' }
const labels = {
  queued: '排队中',
  starting: '正在分派',
  dispatchBlocked: '派发暂停',
  reviewBlocked: '审查暂停',
  reviewing: '审查中',
  fixing: '返工中',
  outdated: '已失效',
  planning: '规划中',
  review: '待确认方案',
  executing: '执行中',
  waiting: '等待输入',
  verify: '待核实',
  decision: '等你答复',
  done: '已交付',
  acceptance: '待验收',
  accepted: '已验收',
  stopped: '停止调度',
  error: '需要处理',
  observing: '观察中',
  sending: '正在追问',
  connected: '已连接',
  idle: '空闲',
  running: '运行中',
  online: '连接正常',
  offline: '未连接',
  unknown: '尚未检测',
  stale: '待重连',
}
const toolName = (k) =>
  ({ codex: 'Codex', antigravity: 'AGY', agy: 'AGY', opencode: 'OpenCode', shell: 'Shell' })[k] || k
const state = (k) => '<span class="state ' + esc(k) + '">' + esc(labels[k] || k) + '</span>'
const btn = (a, text, id = '', cls = 'linebtn') =>
  (remotePage && (desktopOnly.has(a) || (readOnly() && controlOnly.has(a)))) ? '' :
  '<button type="button" class="' +
  cls +
  '" data-a="' +
  a +
  '" data-id="' +
  esc(id) +
  '">' +
  text +
  '</button>'
const opt = (v, text, sel) =>
  '<option value="' + esc(v) + '" ' + (sel === v ? 'selected' : '') + '>' + esc(text) + '</option>'
const desktopOnly = new Set(['native','reviewConfig','settings','organize','renameTask','add','switchAccount',
  'quotaLogin','release','stop','allowFollow','track','historyRead','note','retryTask','host','remoteSettings'])
const controlOnly = new Set(['answerDecision','approve','acceptDelivery','askGroup','original','askTerminal',
  'newHere','pin','draftReview','replyMain','example'])
const clock = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
const date = (t) =>
  new Date(t).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' ' + clock(t)
const spin = '<span class="spin"></span>'
const compactInspector = globalThis.matchMedia?.('(max-width: 1080px)')
const expandedQuotas = new Set()
let db,
  page = 'chat',
  viewingProjects = false,
  transcriptScroll = 0,
  pendingMessage = null,
  workingDirectory = null,
  attachment = null,
  focus = '',
  reviewKey = '',
  activity = false,
  quotasOpen = !compactInspector?.matches,
  quotaPending = false,
  lastQuotaCards = '',
  localBusy = false,
  managerSaving = '',
  managerRevision = 0,
  sessionRows = [],
  currentServer = '',
  externalSnapshot = null,
  timer,
  lastFeed = '',
  detailId = '',
  seen = 0,
  seenPending = false,
  search = '',
  filter = 'all'
const host = (id) => db.hosts.find((h) => h.id === id)
const task = (id) => db.tasks.find((t) => t.id === id)
const defaultManager = { provider: 'agy', account: 'default', model: 'gemini-4-neon-high', effort: 'high' }
const effortLabels = {
  none: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: '超高',
  persistent: '持续',
}
const effortLabel = (id) => effortLabels[id] || id
const managerConfig = () => ({ ...defaultManager, ...db.settings.manager })
const accountRole = (account) => (account === 'alternate' ? '备用账号' : '默认账号')
const quotaRow = (provider, account) =>
  db.quotas?.accounts?.find(
    (q) => q.provider === provider && q.account === account && (provider !== 'codex' || q.period === 'week'),
  )
const agyAccountName = (account) => quotaRow('agy', account)?.name?.trim() || accountRole(account)
const agyLocation = (account) => (account === 'alternate' ? '本机 WSL' : 'Windows')
function agyAccountOption(a) {
  return agyAccountName(a.id) + ' · ' + agyLocation(a.id)
}
function syncManagerNames() {
  if (!modal.open || !$('settingsForm')) return
  const label = modal.querySelector('.manager-current small')
  if (label) label.textContent = managerName()
  if ($('managerProvider')?.value !== 'agy') return
  const accounts = managerCatalog.find((p) => p.id === 'agy')?.accounts
  for (const option of $('managerAccount')?.options || []) {
    const row = accounts?.find((a) => a.id === option.value)
    if (row && option.textContent !== agyAccountOption(row)) option.textContent = agyAccountOption(row)
  }
}
const otherAgyAccount = (account) => (account === 'alternate' ? 'default' : 'alternate')
const busy = () => !!(managerSaving || localBusy || db?.chatBusy)
let managerCatalog = []
const levelSuffix = /-(none|minimal|low|medium|high|xhigh|max)$/
const levelName = /\s*\((?:none|minimal|low|medium|high|xhigh|extra high|max)\)\s*$/i
const friendlyModelName = (name) => (name === 'gemini-4-neon' ? 'Gemini Neon' : name)
// AGY represents some effort levels as distinct model IDs. Preserve those
// identifiers and never synthesize an unsupported variant when switching levels.
function modelGroups(provider) {
  const groups = new Map()
  for (const model of provider.models || []) {
    const levels = model.efforts || []
    const suffix = provider.id === 'agy' && levels.length === 1 && model.id.match(levelSuffix)
    const split = !!suffix && levels[0] === suffix[1]
    const key = split ? model.id.slice(0, -suffix[0].length) : model.id
    if (!groups.has(key)) {
      const name = split
        ? (model.name || key).replace(levelName, '').replace(levelSuffix, '')
        : model.name || key
      groups.set(key, { id: key, name: friendlyModelName(name), variants: new Map() })
    }
    for (const level of levels) groups.get(key).variants.set(level, model.id)
  }
  return [...groups.values()]
}
function managerName() {
  const { provider, account, model, effort } = managerConfig()
  const entry = managerCatalog.find((p) => p.id === provider)
  const display = entry && modelGroups(entry).find((group) => group.variants.get(effort) === model)
  const name =
    display?.name || (provider === 'agy' ? friendlyModelName(model.replace(levelSuffix, '')) : model)
  return [
    '本机 ' + toolName(provider),
    provider === 'agy' ? agyAccountName(account) : '',
    name,
    '推理' + effortLabel(effort),
  ]
    .filter(Boolean)
    .join(' · ')
}
const managerUnavailable = () => db.managerStatus?.ok === false && !!db.managerStatus?.error
function accountSwitch() {
  const { provider, account } = managerConfig()
  if (provider !== 'agy') return ''
  const pending = managerSaving === 'account'
  const target = esc(agyAccountName(otherAgyAccount(account)))
  const hint = busy()
    ? pending
      ? '正在切换本机经理账号'
      : '请等待本轮处理完成'
    : '切换到本机 AGY ' + target + '，已派发的任务继续运行'
  return (
    '<button type="button" data-a="switchAccount" class="manager-swap" aria-label="切换账号，使用本机 AGY ' +
    target +
    '" title="' +
    hint +
    '" ' +
    (busy() ? 'disabled' : '') +
    '>' +
    (pending ? spin : icon('swap')) +
    '<span>' +
    (pending ? '切换中' : '切换账号') +
    '</span></button>'
  )
}
const quotaSlots = [
  ['agy', 'default'],
  ['agy', 'alternate'],
  ['codex', 'default'],
]
const quotaStatus = {
  loading: '读取中',
  signed_out: '未登录',
  mismatch: '账号不匹配',
  unavailable: '暂无数据',
  stale: '缓存数据',
}
function fraction(value) {
  if (!Number.isFinite(value) || value < 0 || value > 100) return ''
  if (value > 0 && value < 0.1) return '＜0.1%'
  if (value > 99.9 && value < 100) return '＞99.9%'
  return Math.round(value * 10) / 10 + '%'
}
function quotaReset(time, compact = false) {
  const ms = Date.parse(time)
  if (!Number.isFinite(ms)) return '暂无重置时间'
  const minutes = Math.ceil((ms - Date.now()) / 60000)
  if (minutes <= 0) return '已到重置时间，待刷新'
  const days = Math.floor(minutes / 1440),
    hours = Math.floor((minutes % 1440) / 60),
    mins = minutes % 60
  const duration = days
    ? days + '天' + (hours ? hours + '小时' : '')
    : (hours ? hours + '小时' : '') + (mins ? mins + '分' : '')
  const exact = date(time)
  return (
    '<time datetime="' +
    esc(time) +
    '" title="' +
    duration +
    '后重置">' +
    (compact ? esc(exact) + ' 重置' : duration + '后重置 · ' + esc(exact)) +
    '</time>'
  )
}
function quotaTone(remaining, stale, codex = false) {
  if (remaining == null) return 'empty-limit'
  if (stale) return 'cached'
  if (remaining <= 10) return 'low'
  if (remaining <= 30) return 'medium'
  return codex ? 'codex' : 'normal'
}
function quotaMeter(title, remaining, stale) {
  return (
    '<progress aria-label="' +
    esc(title) +
    (stale ? '上次剩余' : '剩余') +
    '" max="100" value="' +
    remaining +
    '"></progress>'
  )
}
function weeklyLimit(row, title, stale) {
  const value = fraction(row.weeklyRemaining)
  if (!value || Date.parse(row.weeklyResetAt) <= Date.now()) return ''
  return (
    '<div class="quota-week ' +
    quotaTone(row.weeklyRemaining, stale) +
    '"><b>' +
    (stale ? '上次周剩余' : '周剩余') +
    ' ' +
    value +
    '</b><span>' +
    quotaReset(row.weeklyResetAt, true) +
    '</span>' +
    quotaMeter(title + ' · 每周', row.weeklyRemaining, stale) +
    '</div>'
  )
}
function quotaGroup(group, name, cached) {
  const title = name + ' AGY · ' + group.name
  const value = fraction(group.remaining)
  const stale = cached || Date.parse(group.resetAt) <= Date.now()
  return (
    '<li class="' +
    quotaTone(value ? group.remaining : null, stale) +
    '"><div>' +
    esc(group.name) +
    '</div><b>' +
    (stale && value ? '上次 ' : '') +
    '5 小时 ' +
    (value || '暂无数据') +
    '</b>' +
    (value ? quotaMeter(title + ' · 5 小时', group.remaining, stale) : '') +
    '<small>' +
    quotaReset(group.resetAt) +
    '</small>' +
    weeklyLimit(group, title, cached) +
    '</li>'
  )
}
function quotaCard([provider, account]) {
  const user = managerConfig()
  const current = user.provider === provider && user.account === account
  const codex = provider === 'codex'
  const q = quotaRow(provider, account) || { status: db.quotas?.refreshing ? 'loading' : 'unavailable' }
  const key = provider + '-' + account
  const name = codex ? q.name?.trim() || 'Codex' : agyAccountName(account)
  const agy = ['AGY', q.groupName].filter(Boolean).join(' · ')
  const period = codex ? (name === 'Codex' ? '每周额度' : 'Codex · 每周额度') : agy + ' · 5 小时'
  const readable = q.status === 'ok' || q.status === 'stale'
  // The 5-hour window can expire while the confirmed weekly bucket still applies.
  const hasGroups =
    !codex &&
    (readable ||
      (q.status === 'unavailable' &&
        q.groupName &&
        q.remaining === null &&
        Date.parse(q.resetAt) <= Date.now()))
  const label = readable && fraction(q.remaining)
  const stale = q.status === 'stale' || (label && Date.parse(q.resetAt) <= Date.now())
  const status = quotaStatus[q.status] || '暂无数据'
  const update = Number.isFinite(Date.parse(q.updatedAt))
    ? '<time title="' + esc(date(q.updatedAt)) + ' 更新">' + esc(clock(q.updatedAt)) + ' 更新</time>'
    : ''
  const groups = hasGroups && Array.isArray(q.groups) ? q.groups.filter((g) => g.name !== q.groupName) : []
  const open = expandedQuotas.has(key)
  const color = quotaTone(label ? q.remaining : null, stale, codex)
  return (
    '<article class="quota-card ' +
    color +
    (current ? ' current' : '') +
    '" data-account="' +
    key +
    '">' +
    '<div class="quota-heading"><b title="' +
    esc(name) +
    '">' +
    esc(name) +
    '</b>' +
    (current ? '<span class="quota-now">当前</span>' : '') +
    (label
      ? '<strong>' + (stale ? '<small>上次 </small>' : '') + label + '</strong>'
      : '<span class="quota-state">' + esc(status) + '</span>') +
    '</div>' +
    '<div class="quota-meta"><small>' +
    esc(period) +
    '</small>' +
    update +
    '</div>' +
    (label
      ? quotaMeter(name + ' ' + period, q.remaining, stale) +
        '<div class="quota-reset">' +
        quotaReset(q.resetAt) +
        '</div>'
      : '') +
    (hasGroups ? weeklyLimit(q, name + ' ' + agy, q.status === 'stale') : '') +
    (q.detail ? '<div class="quota-note">' + esc(q.detail) + '</div>' : '') +
    (!codex && q.localSignedIn === false
      ? btn('quotaLogin', '登录本机 AGY' + icon('go'), account, 'quota-login')
      : '') +
    (groups.length
      ? '<button type="button" class="quota-groups" data-a="quotaGroups" data-id="' +
        key +
        '" aria-expanded="' +
        open +
        '">' +
        '模型明细 · ' +
        groups.length +
        icon('down') +
        '</button>'
      : '') +
    (open && groups.length
      ? '<ul>' + groups.map((g) => quotaGroup(g, name, q.status === 'stale')).join('') + '</ul>'
      : '') +
    '</article>'
  )
}
function drawQuotas() {
  const panel = $('quotas')
  panel.hidden = page !== 'chat' || !quotasOpen
  if (panel.hidden) return
  const loading = quotaPending || db.quotas?.refreshing
  const content =
    '<div class="row quota-top"><h3>剩余额度</h3><div class="spacer"></div>' +
    '<button type="button" data-a="quotaRefresh" class="quota-refresh" aria-label="刷新额度" ' +
    (loading ? 'aria-disabled="true">' + spin + '刷新中' : '>' + icon('refresh') + '刷新') +
    '</button>' +
    '<button type="button" data-a="quotas" aria-label="收起额度" class="iconbtn">' +
    icon('x') +
    '</button></div>' +
    quotaSlots.map(quotaCard).join('')
  if (content !== lastQuotaCards) {
    const active = panel.querySelector('button:focus')?.dataset
    panel.innerHTML = content
    lastQuotaCards = content
    if (active) {
      const key = active.id ? '[data-id="' + active.id + '"]' : ''
      panel.querySelector('[data-a="' + active.a + '"]' + key)?.focus({ preventScroll: true })
    }
  }
}
async function refreshQuotas() {
  if (quotaPending || db.quotas?.refreshing) return
  quotaPending = true
  drawQuotas()
  try {
    await api('quotaRefresh')
    await sync()
  } catch (e) {
    toast('额度刷新失败。' + e.message)
  } finally {
    quotaPending = false
    drawQuotas()
  }
}
compactInspector?.addEventListener('change', ({ matches }) => {
  quotasOpen = !matches
  if (db) draw()
})
const sessionKey = (t) => t.hostId + '/' + t.id
const terminals = () => db.terminals ?? sessionRows.filter((t) => t.external)
const terminal = (key) => terminals().find((t) => sessionKey(t) === key)
const sourceName = (t) =>
  ({ tmux: 'tmux', vscode: 'VS Code', ssh: host(t.hostId)?.kind === 'wsl' ? 'WSL' : 'SSH', wsl: 'WSL' })[
    t.source
  ] || '终端'
const project = (t) => t.path?.split('/').filter(Boolean).at(-1) || t.path || '未识别目录'
const ttyLabel = (t) => [t.tty, t.pid && 'PID ' + t.pid].filter(Boolean).join(' · ')
const processName = (t) =>
  t.tool === 'shell' && t.command ? t.command : toolName(t.tool) || t.command || 'Shell'
const ready = (t) => !t.stale && t.path?.startsWith('/')
const canUseOriginal = (t) => !!(t?.bridgeReady && t.source === 'vscode' && t.historyRef && !t.stale)
const historyOrigin = (origin) => db.history?.sources?.find((s) => s.id === origin)
const originLabel = (origin) => historyOrigin(origin)?.name || origin || '未知来源'
const formatNumber = (n) => Number(n || 0).toLocaleString('zh-CN')
const stamp = (t) =>
  t && Number.isFinite(Date.parse(t))
    ? new Date(t).toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : ''
const terminalRequestValid = () => {
  if (attachment?.action === 'reply') return !!managerReply(attachment.ref)
  if (attachment?.action === 'original') {
    const t = terminal(attachment.key)
    return (
      canUseOriginal(t) &&
      t.hostId === attachment.hostId &&
      t.pid === attachment.pid &&
      t.historyRef === attachment.ref
    )
  }
  if (!workingDirectory) return true
  const current = terminal(workingDirectory.key)
  return (
    current &&
    ready(current) &&
    current.hostId === workingDirectory.hostId &&
    current.path === workingDirectory.path
  )
}
// Keep keyboard focus and the scroll position through background polling.
const rendered = new WeakMap()
function paint(el, html) {
  if (rendered.get(el) === html) return
  const active = el.querySelector('button:focus')?.dataset
  const top = el.scrollTop
  el.innerHTML = html
  rendered.set(el, html)
  el.scrollTop = top
  if (active)
    Array.from(el.querySelectorAll('button[data-a]'))
      .find((b) => b.dataset.a === active.a && b.dataset.id === active.id)
      ?.focus({ preventScroll: true })
}
const viewKey = (n) => n.taskId || n.groupId || n.terminals[0]?.memberKey || n.id
let order = new Map()
const folded = new Set()
try {
  const prefs = JSON.parse(localStorage.getItem('ad.taskView') || '{}')
  if (Array.isArray(prefs.folded)) for (const key of prefs.folded) folded.add(key)
} catch {}
function rememberView() {
  try {
    localStorage.setItem('ad.taskView', JSON.stringify({ folded: [...folded].slice(-250) }))
  } catch {}
}
let moreSessions = false,
  refreshing = false
const activeTasks = () => db.taskView || []
const children = () => activeTasks().flatMap((n) => n.terminals)
const taskTitle = (t) => activeTasks().find((n) => n.taskId === t.id)?.title || t.title
const sessionTitle = (r) =>
  children().find((t) => sessionKey(t) === sessionKey(r) && !!t.external === !!r.external)?.title ||
  r.historyTitle ||
  r.note ||
  r.title
// Use the server's classification for every view. Fall back only when the
// browser has reloaded the new bundle before the local service restarts.
const attention = (n) =>
  n.attention ??
  (task(n.taskId)?.connectionError || ['waiting', 'error'].includes(n.status)
    ? 'verify'
    : n.status === 'review'
      ? 'decision'
      : '')
function taskState(n) {
  if (n.status === 'done' && task(n.taskId)?.audit?.state === 'outdated') return 'outdated'
  if (['reviewBlocked', 'dispatchBlocked'].includes(n.status)) return n.status
  if (n.status === 'executing' && task(n.taskId)?.audit?.state === 'fixing') return 'fixing'
  if (n.status === 'done' && n.deliveryKey) return 'acceptance'
  if (n.status === 'done' && task(n.taskId)?.acceptedAt) return 'accepted'
  if (task(n.taskId)?.connectionError) return 'offline'
  if (attention(n) === 'verify' && n.status !== 'error') return 'verify'
  if (attention(n) === 'decision' && n.status !== 'review') return 'decision'
  return n.status
}
const priority = (n) => ({ decision: 0, verify: 1 })[attention(n)] ?? (n.questions?.length ? 2 : 3)
const byAttention = (a, b) => priority(a) - priority(b)
const byProgress = (a, b) => byAttention(a, b) || (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0)

// Compare snapshots locally. Keep only opaque fingerprints and status codes
// across visits. No prompts, terminal content, titles or dispatch targets.
const visitKey = 'ad.overview.v1'
let departure = null,
  away = false,
  returnRequested = false
try {
  const prior = JSON.parse(localStorage.getItem(visitKey) || 'null')
  if (Number.isFinite(prior?.at) && prior.at <= Date.now() && prior.rows && typeof prior.rows === 'object')
    departure = prior
} catch {}
function saveDeparture() {
  try {
    localStorage.setItem(visitKey, JSON.stringify(departure))
  } catch {}
}
function checkpoint(reason = 'away') {
  if (!db?.outcomes) return
  // Only an explicit read advances past an unread change. On the first
  // departure the original baseline may still exist solely in memory.
  if (reason === 'away' && departure && unreadChanges()) {
    if (departure.reason === 'first') {
      departure = { ...departure, reason }
      saveDeparture()
    }
    return
  }
  const rows = Object.create(null)
  for (const n of activeTasks()) if (n.trackKey) rows[n.trackKey] = [n.revision, taskState(n)]
  // An outcome is also remembered when we leave with no live tasks.
  for (const n of db.outcomes) rows[n.trackKey] = [n.revision, n.status]
  departure = { at: Date.now(), rows, reason }
  if (reason === 'first') return
  saveDeparture()
  if (db.sharing || db.remote?.write) {
    api('checkpoint', { rows, reason }).catch(() => {
      if (reason === 'read') toast('当前浏览器已读，未能同步到其他设备。')
    })
  }
}
function leave() {
  if (away || !db) return
  away = true
  if (page === 'chat' && !viewingProjects) transcriptScroll = $('stream').scrollTop
  checkpoint()
}
function changed(n) {
  if (!departure || !n.trackKey) return false
  const before = departure.rows[n.trackKey]
  if (before) return before[0] !== n.revision
  if (n.status === 'done' || n.status === 'stopped') return Date.parse(n.updated) >= departure.at
  return true
}
function visibleOutcomes() {
  const outcomes = (db.outcomes || [])
    .filter((n) => n.deliveryKey || changed(n))
    .map((n) => ({ ...n, title: task(n.taskId)?.title || n.taskId, terminals: [] }))
  return outcomes.sort(byProgress)
}
function noLongerListed() {
  if (!departure || !db.outcomes) return 0
  const current = new Set([...activeTasks(), ...db.outcomes].map((n) => n.trackKey))
  return Object.entries(departure.rows).filter(
    ([key, row]) => Array.isArray(row) && !['done', 'stopped'].includes(row[1]) && !current.has(key),
  ).length
}
function hasProjects() {
  return !!(activeTasks().length || visibleOutcomes().length || noLongerListed())
}
function unreadChanges() {
  return activeTasks().filter(changed).length + (db.outcomes || []).filter(changed).length + noLongerListed()
}
function showReturn() {
  const editing = document.activeElement === field && field.value.trim()
  if (modal.open || localBusy || page !== 'chat' || (returnRequested && (side || editing))) {
    returnRequested = false
    return
  }
  if (!hasProjects()) return
  returnRequested = false
  if (!seen && !viewingProjects) transcriptScroll = Number.MAX_SAFE_INTEGER
  viewingProjects = !!db.messages.length
  $('stream').scrollTop = 0
}
async function resumeOverview() {
  if (document.hidden || !away) return
  away = false
  returnRequested = true
  await sync()
}
function projectButton(n) {
  return (
    '<button type="button" class="project-info" data-a="' +
    (n.taskId ? 'detail' : 'groupInfo') +
    '" data-id="' +
    esc(n.taskId || n.id) +
    '" aria-label="查看项目详情 · ' +
    esc(n.title) +
    '" title="查看项目详情">' +
    icon('go') +
    '</button>'
  )
}
function drawProjectBar(nodes, delta) {
  const bar = $('focusBar')
  bar.hidden = !db.messages.length || (!hasProjects() && !viewingProjects)
  if (bar.hidden) return
  const flagged = nodes.filter(attention).sort(byProgress)
  const lead = flagged[0]
  paint(
    bar,
    (lead && !viewingProjects
      ? btn(
          lead.taskId ? 'detail' : 'groupInfo',
          '<b>' + esc(labels[taskState(lead)]) + '</b><span>' + esc(lead.title) + '</span>' + icon('go'),
          lead.taskId || lead.id,
          'attention-lead',
        ) + btn('attention', flagged.length + ' 项待处理', '', 'attention-link')
      : '') +
      btn(
        'overview',
        viewingProjects
          ? icon('chat') + '返回主对话'
          : icon('tasks') + '全部项目 · ' + (delta ? delta + ' 项变化' : nodes.length),
        '',
        'project-link',
      ),
  )
}
const uniq = (a) => [...new Set(a.filter(Boolean))]
const envNames = (n) =>
  uniq([n.hostId, ...n.terminals.map((t) => t.hostId)].map((id) => host(id)?.name)).join('、')
const taskMeta = (n) =>
  [
    envNames(n),
    n.path && project(n),
    uniq(n.terminals.map((t) => toolName(t.tool))).join(' / '),
    shortSelection(task(n.taskId)?.stages?.at(-1)?.selection),
    n.terminals.length > 1 && n.terminals.length + ' 个终端',
  ]
    .filter(Boolean)
    .join(' · ')
function shortSelection(selection) {
  if (!selection?.model || selection.blocked) return ''
  return (
    selection.model
      .split('-')
      .at(-1)
      .replace(/^./, (c) => c.toUpperCase()) +
    ' ' +
    selection.effort
  )
}
const childLabel = (t, n) =>
  [
    { plan: '规划', work: '执行', watch: '跟踪' }[t.role],
    shortSelection(task(n?.taskId)?.stages?.find((s) => s.id === t.id)?.selection) || toolName(t.tool),
    host(t.hostId)?.name,
    t.tty || t.historyRef || t.id.slice(0, 8),
  ]
    .filter(Boolean)
    .join(' · ')
const childBtn = (n, t, wide = false) => {
  const row = t.external && terminal(sessionKey(t))
  const question = wide && n.questions?.find((q) => q.ref === t.historyRef)
  const label = childLabel(t, n)
  const info = [
    row && sourceName(row),
    t.historyRef,
    row?.path,
    row && (canUseOriginal(row) ? '原窗口可用' : '只读'),
    !row && t.status === 'unknown' && '待核实',
  ]
    .filter(Boolean)
    .join(' · ')
  return btn(
    t.external ? 'external' : 'detail',
    icon('term') +
      '<span class="child-label" title="' +
      esc(uniq([t.title, row?.historyTitle, row?.note, label, info]).join(' · ')) +
      '">' +
      '<b>' +
      esc(t.title || '未命名会话') +
      '</b>' +
      '<span>' +
      esc(label) +
      '</span>' +
      (wide ? '<small>' + esc(info) + '</small>' : '') +
      (question ? '<span class="question-hint">可能需回复 · ' + esc(question.text) + '</span>' : '') +
      '</span>' +
      (wide ? icon('go') : ''),
    t.external ? sessionKey(t) : n.taskId,
    wide ? 'child-wide' : 'branch',
  )
}
function drawTree() {
  const all = activeTasks()
  const stable = all
    .slice()
    .sort((a, b) => (order.get(viewKey(a)) ?? Infinity) - (order.get(viewKey(b)) ?? Infinity))
  order = new Map(stable.map((n, i) => [viewKey(n), i]))
  const nodes = stable.sort(byAttention)
  $('treeCount').textContent = nodes.length
  const expandable = nodes.filter((n) => n.terminals.length)
  $('foldAll').disabled = !expandable.length
  $('foldAll').innerHTML = icon(expandable.some((n) => !folded.has(viewKey(n))) ? 'down' : 'go')
  const naming = $('naming')
  naming.hidden = !!db.naming && !db.naming.pending && !db.naming.failed
  naming.textContent = !db.naming
    ? '重启本机服务后即可使用 Codex 命名'
    : db.naming.pending
      ? 'Codex 正在批量生成中文名称…'
      : '部分名称待更新，可在任务视图重试'
  const offline = db.hosts.filter(
    (h) =>
      h.health === 'offline' ||
      Object.hasOwn(db.terminalErrors || {}, h.kind === 'wsl' ? 'wsl:' + h.alias : h.alias),
  )
  $('envCount').innerHTML = offline.length
    ? '<span class="warn">' + offline.length + ' 个异常</span>'
    : db.hosts.filter((h) => h.health === 'online').length + ' / ' + db.hosts.length
  const html =
    nodes
      .map((n) => {
        const open = !folded.has(viewKey(n))
        const status = taskState(n)
        const caption = labels[status] || status
        return (
          '<section><div class="task-head"><button class="trunk" data-a="' +
          (n.terminals.length ? 'foldTask' : 'detail') +
          '" data-id="' +
          esc(n.id) +
          '" ' +
          (n.terminals.length ? 'aria-expanded="' + open + '"' : '') +
          ' title="' +
          esc(n.title + ' · ' + caption + ' · ' + taskMeta(n)) +
          '">' +
          icon(open && n.terminals.length ? 'down' : 'go') +
          '<span>' +
          esc(n.title) +
          '</span>' +
          (attention(n)
            ? '<em>' + esc(caption) + '</em>'
            : '<i aria-label="' +
              esc(caption) +
              '" class="dot ' +
              (status === 'connected' ? 'online' : 'active') +
              '"></i>') +
          '</button>' +
          (n.terminals.length ? projectButton(n) : '') +
          '</div>' +
          (open && n.terminals.length
            ? '<div class="branches">' + n.terminals.map((t) => childBtn(n, t)).join('') + '</div>'
            : '') +
          '</section>'
        )
      })
      .join('') || '<div class="tree-empty">暂无当前任务<br>已连接的 AI 会话会自动显示。</div>'
  paint($('taskTree'), html)
}
function progressHint(n) {
  const hint =
    n.progress?.trim() ||
    {
      review: '请确认方案后再派发执行。',
      decision: '请查看并答复当前会话的问题。',
      verify: '尚未收到完整交付，请核对会话状态。',
      waiting: '打开详情查看需要补充的内容。',
      error: '打开详情查看错误信息。',
      offline: '连接中断，当前进度待核实。',
      queued: '等待调度。',
    }[taskState(n)] ||
    '暂无进展记录'
  return '<span class="project-progress">' + esc(hint) + '</span>'
}
function brief(n) {
  const time = stamp(n.updated)
  const updated = time
    ? '<time datetime="' +
      esc(n.updated) +
      '" title="' +
      esc(time) +
      '">' +
      esc(date(n.updated)) +
      ' 更新</time>'
    : '暂无更新时间'
  const meta = taskMeta(n)
  const was = departure?.rows[n.trackKey]?.[1]
  const label = changed(n)
    ? '<em class="delta">' +
      esc(
        n.status === 'done'
          ? '新交付'
          : !was
            ? '新增'
            : was !== taskState(n) && labels[was]
              ? '原为' + labels[was]
              : '有更新',
      ) +
      '</em>'
    : ''
  const cta =
    {
      review: '查看方案',
      decision: '查看问题',
      verify: '核对会话',
      done: '看报告',
      acceptance: '看报告',
      accepted: '看报告',
      offline: '核对连接',
    }[taskState(n)] || '详情'
  return btn(
    n.taskId ? 'detail' : 'groupInfo',
    '<span class="brief-copy"><b>' +
      esc(n.title) +
      label +
      '</b>' +
      progressHint(n) +
      (n.questions || [])
        .map((q) => '<span class="question-hint">可能需回复 · ' + esc(q.ref) + ' ' + esc(q.text) + '</span>')
        .join('') +
      '<small>' +
      updated +
      (meta ? '<span> · ' + esc(meta) + '</span>' : '') +
      '</small></span>' +
      state(taskState(n)) +
      '<span class="brief-open">' +
      cta +
      icon('go') +
      '</span>',
    n.taskId || n.id,
    'brief',
  )
}
function overview() {
  const nodes = activeTasks().slice().sort(byProgress)
  const decisions = nodes.filter((n) => attention(n) === 'decision')
  const verify = nodes.filter((n) => attention(n) === 'verify')
  const pending = decisions.length + verify.length
  const rest = nodes.filter((n) => !attention(n))
  const hints = rest.filter((n) => n.questions?.length)
  const updates = rest.filter((n) => !n.questions?.length && changed(n))
  const other = rest.filter((n) => !n.questions?.length && !changed(n))
  const reports = visibleOutcomes()
  const acceptance = reports.filter((n) => n.deliveryKey)
  const outcomes = reports.filter((n) => !n.deliveryKey)
  const missing = noLongerListed()
  const count = nodes.filter(changed).length + reports.filter(changed).length + missing
  const section = (heading, items, cls) =>
    items.length
      ? '<section class="overview-group ' +
        cls +
        '"><h3>' +
        heading +
        '<span>' +
        items.length +
        '</span></h3>' +
        items.map(brief).join('') +
        '</section>'
      : ''
  const delivered = reports.filter((n) => n.status === 'done' && changed(n)).length
  const completed = outcomes.filter((n) => n.status === 'done').length
  const briefLine =
    departure && (departure.reason !== 'first' || count)
      ? '<span class="since">' +
        (departure.reason === 'first'
          ? '本次打开后'
          : (departure.reason === 'read' ? '上次查看后' : '离开后') + ' · ' + esc(date(departure.at))) +
        '</span><strong>' +
        (count ? count + ' 项变化' : '暂无新进展') +
        '</strong>' +
        (delivered ? '<span>含 ' + delivered + ' 项新交付</span>' : '') +
        (count ? btn('markRead', '标为已读', '', 'read-changes') : '')
      : '<span class="since">首次查看 · 以下为当前进度</span>'
  return (
    '<div class="overview"><div class="manager-intro"><img src="dispatch.svg" alt="">' +
    '<div><h1>项目进度总览</h1><p>' +
    nodes.length +
    ' 个任务 · ' +
    children().length +
    ' 个关联终端' +
    (acceptance.length ? ' · ' + acceptance.length + ' 项待验收' : '') +
    '</p></div><div class="spacer"></div>' +
    (pending
      ? btn(
          'attention',
          '<span class="attention-total">' +
            pending +
            ' 项待处理</span>' +
            '<span class="attention-parts">待决策 ' +
            decisions.length +
            '　待核实 ' +
            verify.length +
            '</span>' +
            icon('go'),
          '',
          'attention-link',
        )
      : '<span class="no-decisions">' +
        (hints.length ? hints.length + ' 项可能需回复' : '暂无待决定事项') +
        '</span>') +
    '</div><div class="return-line" role="status">' +
    briefLine +
    '</div>' +
    section('待决策', decisions, 'decisions') +
    section('状态待核实', verify, 'checks') +
    section('交付待验收', acceptance, 'outcomes') +
    (missing
      ? '<div class="missing-work">' +
        missing +
        ' 项已不在当前列表。会话可能已关闭、重新分组或尚未同步。' +
        btn('refreshTasks', '重新扫描') +
        '</div>'
      : '') +
    section('会话提问线索', hints, 'hints') +
    section(
      completed === outcomes.length ? '新交付' : completed ? '交付与停止记录' : '已停止',
      outcomes,
      'outcomes',
    ) +
    section('进展更新', updates, 'updates') +
    section(pending || hints.length || updates.length ? '其他当前项目' : '当前项目', other, 'others') +
    '<div class="overview-tools">' +
    btn('page', icon('tasks') + '任务视图', 'tasks', 'project-link') +
    btn('organize', icon('flow') + '整理任务', '', 'project-link') +
    btn('example', icon('pulse') + '汇总任务进展', 'terminals', 'pill') +
    '</div>' +
    '</div>'
  )
}
function block(n) {
  const editable = n.terminals.some((t) => t.memberKey)
  const refs = uniq(n.terminals.map((t) => t.historyRef))
  return (
    '<section class="task-block"><div class="row"><h3>' +
    esc((n.taskId ? n.taskId + ' · ' : '') + n.title) +
    '</h3>' +
    state(taskState(n)) +
    '</div>' +
    (n.progress ? progressHint(n) : '') +
    '<div class="sub">' +
    esc([taskMeta(n), stamp(n.updated)].filter(Boolean).join(' · ')) +
    '</div>' +
    '<div class="task-children">' +
    n.terminals.map((t) => childBtn(n, t, true)).join('') +
    '</div><div class="row task-actions">' +
    (n.canRename ? btn('renameTask', icon('refresh') + '重新概括', n.id) : '') +
    (n.taskId ? btn('detail', '任务详情', n.taskId) : '') +
    (editable
      ? btn('organize', icon('edit') + (n.groupId ? '编辑分组' : '命名或归组'), n.groupId || n.id)
      : '') +
    (!n.taskId && refs.length && refs.length <= 10 ? btn('askGroup', '询问经理', n.id) : '') +
    '</div></section>'
  )
}
function organize(id) {
  const group = activeTasks().find((n) => id && (n.groupId === id || n.id === id))
  if (id && !group) throw Error('会话已变化，请刷新。')
  const eligible = activeTasks()
    .filter((n) => !n.groupId || n === group)
    .flatMap((n) => n.terminals)
    .filter((t) => t.memberKey)
  if (!eligible.length) {
    const groups = activeTasks().filter((n) => n.groupId)
    if (!id && groups.length === 1) return organize(groups[0].groupId)
    return show(
      '整理任务',
      groups.length
        ? '<p class="info">所有可整理的终端均已归组。选择一个任务编辑。</p>' + groups.map(brief).join('')
        : '<p class="info">当前没有可整理的终端。等待 AI 终端绑定到唯一的会话历史后，即可命名或归组。</p>',
    )
  }
  show(
    '整理任务',
    '<p class="info">把协作的终端放在同一任务下。只在本机记录分组，关闭的终端会自动隐藏。</p><label class="group-name">任务名称<input id="groupTitle" maxlength="80" placeholder="例如，重构登录流程" value="' +
      esc(group?.title?.slice(0, 80)) +
      '"></label><div class="group-options">' +
      eligible
        .map(
          (t) =>
            '<label><input type="checkbox" name="groupMember" value="' +
            esc(t.memberKey) +
            '" ' +
            (group?.terminals.includes(t) ? 'checked' : '') +
            '><span><b>' +
            esc(t.title) +
            '</b><small>' +
            esc([childLabel(t), t.historyRef].filter(Boolean).join(' · ')) +
            '</small></span></label>',
        )
        .join('') +
      '</div><div class="actions">' +
      (group?.groupId ? btn('ungroup', '解除分组', group.groupId, 'danger') : '') +
      '<div class="spacer"></div>' +
      btn('close', '取消') +
      btn('saveGroup', '保存任务', group?.groupId || '', 'primary') +
      '</div>',
  )
}
function sessionList() {
  const ids = new Set(
    children()
      .filter((t) => t.external)
      .map(sessionKey),
  )
  const native = sessionRows.filter(
    (t) =>
      !t.external &&
      host(t.hostId) &&
      !t.archived &&
      !['done', 'stopped', 'exited', 'closed', 'completed'].includes(t.status),
  )
  const matchesNative = (t) =>
    t.tmuxName &&
    native.some(
      (x) =>
        host(x.hostId)?.kind === host(t.hostId)?.kind &&
        host(x.hostId)?.alias === host(t.hostId)?.alias &&
        x.tmuxName === t.tmuxName,
    )
  return [
    ...terminals().filter(
      (t) =>
        !t.stale &&
        (ids.has(sessionKey(t)) ||
          (!t.parentAgent &&
            !matchesNative(t) &&
            (moreSessions || (t.source === 'tmux' && t.tool !== 'shell' && t.status === 'running')))),
    ),
    ...native.filter(
      (t) =>
        moreSessions ||
        (!t.conductor && t.tool !== 'shell' && ['running', 'waiting', 'starting'].includes(t.status)),
    ),
  ]
}
function taskList() {
  const current = activeTasks().slice().sort(byProgress),
    present = new Set(current.map((n) => n.taskId))
  const previous = db.tasks
    .filter((t) => !present.has(t.id))
    .map((t) => ({ ...t, taskId: t.id, terminals: [] }))
  const list =
    filter === 'past'
      ? previous
      : filter === 'done'
        ? previous.filter((t) => t.status === 'done')
        : filter === 'attention'
          ? current.filter(attention)
          : filter === 'active'
            ? current.filter((n) => !attention(n))
            : current
  const rows = list.filter((n) =>
    [
      n.id,
      n.title,
      n.path,
      taskMeta(n),
      ...n.terminals.flatMap((t) => {
        const row = terminal(sessionKey(t))
        return [childLabel(t), t.title, t.historyRef, row?.path, row?.historyTitle, row?.note]
      }),
    ]
      .join(' ')
      .toLowerCase()
      .includes(search),
  )
  return rows.length
    ? rows.map(block).join('')
    : empty(
        'tasks',
        search || filter !== 'all' ? '无匹配结果' : '暂无当前任务',
        '已连接的 AI 会话和经理派发的任务会显示在这里。',
        btn('page', '回到项目经理', 'chat'),
      )
}
const modal = $('modal'),
  field = $('message')
const toast = (text) => {
  clearTimeout(timer)
  $('toast').textContent = text
  $('toast').hidden = false
  timer = setTimeout(() => ($('toast').hidden = true), 3500)
}
const api = async (op, data = {}) => {
  const r = await fetch('/dispatch/api/' + op, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(op === 'checkpoint' && { keepalive: true }),
    ...(remotePage && { redirect: 'manual' }),
    body: JSON.stringify(data),
  })
  if (remotePage && (r.type === 'opaqueredirect' || (r.status === 403 && op === 'state'))) {
    remoteLocked('登录已过期或访问被拒绝，请重新验证。')
    throw Error('请重新验证身份。')
  }
  const body = await r.json().catch(() => {
    throw Error('连接中断，请先核对任务状态。')
  })
  if (remotePage && r.status === 401) {
    if (db) location.reload()
    else remoteLocked()
    throw Error(body.error)
  }
  if (r.status === 401) locked()
  if (!r.ok) throw Error(body.error || '请求失败')
  if (remotePage && body.confirmation && !data.confirmation) {
    if (!(await confirmRemote(body.target, data)))
      throw Object.assign(Error('已取消，没有提交操作。'), { cancelled: true })
    return api(op, { ...data, confirmation: body.confirmation })
  }
  return body
}
function remoteLocked(message = '') {
  if ($('remoteConfirm')?.open) $('remoteConfirm').close()
  if (message && db) {
    // A revoked identity must not leave an interactive copy of the desk behind.
    document.body.classList.add('access-ended')
  }
  show(
    '验证远程访问',
    message
      ? '<p class="info">' + esc(message) + '</p>' + btn('unlock', '重新登录', '', 'primary')
      : '<p class="notice">已通过 Cloudflare 身份验证。请在本机「远程访问」为此浏览器生成一次性配对码。</p>' +
          '<label>配对码<input id="pairCode" type="password" autocomplete="off" maxlength="32" spellcheck="false"></label>' +
          '<div class="actions">' +
          btn('remotePair', '授权此浏览器', '', 'primary') +
          '</div>',
  )
  modal.classList.add('pairing')
  modal.oncancel = (e) => e.preventDefault()
}
function remotePanel(s) {
  const config = s.config || {}
  const field = (key, label, hint) =>
    '<label>' +
    label +
    '<input id="cf-' +
    key +
    '" autocomplete="off" spellcheck="false" value="' +
    esc(config[key]) +
    '" placeholder="' +
    hint +
    '"></label>'
  const actions = {
    enable: '开启入口',
    disable: '关闭入口',
    invite: '生成配对码',
    pair: '完成配对',
    revoke: '撤销授权',
    send: '确认派单',
    approve: '批准方案',
    answerDecision: '答复原会话',
    acceptDelivery: '确认验收',
    sideAskRequest: '侧聊提问',
    askReplyRequest: '引用追问',
    sendRequest: '发送给经理',
  }
  const row = (item, pending) =>
    '<div class="row remote-row"><div><b>' +
    esc(item.name) +
    '</b>　<span class="tag">' +
    (item.write ? '可操控' : '只读') +
    '</span><small>' +
    (pending ? '待配对' : '已配对') +
    ' · ' +
    esc(date(item.expires)) +
    ' 到期' +
    (item.last ? ' · 最近访问 ' + esc(date(item.last)) : '') +
    '</small></div><div class="spacer"></div>' +
    btn('remoteRevoke', '撤销', item.id, 'danger') +
    '</div>'
  show(
    '远程访问',
    (s.issue ? '<div class="notice warn">' + esc(s.issue) + '</div>' : '') +
      (s.enabled
        ? '<div class="remote-address"><b>入口已开启</b><div>' +
          esc(config.origin) +
          '/dispatch/</div><small>仅允许 ' +
          esc(config.email) +
          ' · 本机回环端口 8766</small></div>' +
          '<div class="row remote-head"><h3>已授权浏览器及待用配对码</h3><div class="spacer"></div>' +
          btn('remoteSettings', icon('refresh') + '刷新') +
          '</div>' +
          s.devices.map((d) => row(d, false)).join('') +
          s.invites.map((d) => row(d, true)).join('') +
          (s.code
            ? '<div class="notice warn">配对码只显示一次，请用密码管理器带到家里。24 小时内有效，不要粘贴到聊天里。' +
              '<code class="remote-code">' +
              esc(s.code) +
              '</code></div>'
            : '') +
          (s.devices.length + s.invites.length < 2
            ? '<label>新浏览器名称<input id="pairName" maxlength="28" placeholder="例如，家里的笔记本" autocomplete="off"></label>' +
              '<label class="check"><input type="checkbox" id="pairWrite">允许对话、派单、答复、批准方案和验收</label>' +
              '<p class="sub">默认只读。最多两个浏览器，每次授权 30 天。请只给个人设备开启操控。</p>' +
              '<div class="actions">' +
              btn('remoteInvite', '生成一次性配对码', '', 'primary') +
              '</div>'
            : '') +
          '<div class="actions">' +
          btn('remoteDisable', '关闭入口并撤销所有授权', '', 'danger') +
          '</div>'
        : '<p class="notice">入口已关闭。请先在 Cloudflare 保护整个 Worker，仅放行本人邮箱并要求多因素验证。只将专用隧道连接到 127.0.0.1:8766。</p>' +
          field('origin', 'Worker 网址', 'https://agent-dashboard.example.workers.dev') +
          field('team', 'Zero Trust 团队短名', '仅填写 .cloudflareaccess.com 前的部分') +
          field('aud', 'Access 应用 AUD', '64 位十六进制应用标识') +
          field('email', '唯一允许的登录邮箱', '仅限本人邮箱') +
          '<label class="check"><input id="cf-check" type="checkbox">已核对 Access 访问策略，允许 Cloudflare 处理页面内容</label>' +
          '<div class="actions">' +
          btn('remoteEnable', '启用本机远程入口', '', 'primary') +
          '</div>') +
      (s.events.length
        ? '<details><summary>最近操作 · 仅在本机保存</summary>' +
          s.events
            .map(
              (e) =>
                '<p class="sub">' +
                esc(date(e.at)) +
                '　' +
                esc(actions[e.action] || '远程请求') +
                (e.id ? ' · ' + esc(s.devices.find((d) => d.id === e.id)?.name || e.id.slice(0, 6)) : '') +
                '</p>',
            )
            .join('') +
          '</details>'
        : ''),
  )
}
async function remoteAction(a, id, b) {
  if (b.disabled) return
  b.disabled = true
  try {
    if (remotePage) {
      if (a === 'remotePair') {
        const code = $('pairCode').value.trim()
        $('pairCode').value = ''
        await api('pair', { code })
      } else if (a === 'remoteLogout' && confirm('撤销此浏览器授权？下次需要重新配对。')) {
        await api('logout')
      } else return
      location.reload()
      return
    }
    let s
    if (a === 'remoteSettings') s = await api('remoteStatus')
    if (a === 'remoteEnable') {
      if (!$('cf-check').checked) throw Error('请先核对 Cloudflare Access 和多因素验证设置。')
      const config = Object.fromEntries(
        ['origin', 'team', 'aud', 'email'].map((k) => [k, $('cf-' + k).value.trim()]),
      )
      s = await api('remoteConfigure', { ...config, enabled: true })
    }
    if (a === 'remoteDisable' && confirm('关闭远程入口并撤销全部配对码与授权？已派发的工作仍会继续。'))
      s = await api('remoteConfigure', { enabled: false })
    if (a === 'remoteInvite')
      s = await api('remoteInvite', { name: $('pairName').value, write: $('pairWrite').checked })
    if (a === 'remoteRevoke' && confirm('撤销此浏览器或配对码？已提交的任务不会停止。'))
      s = await api('remoteRevoke', { id })
    if (s) remotePanel(s)
  } finally {
    b.disabled = false
  }
}
function confirmRemote(target, data) {
  const action = {
    new: '新建任务',
    follow: '追问原会话',
    original: '向原终端派单',
    approve: '批准方案并执行',
    answerDecision: '答复原会话',
    acceptDelivery: '记录验收',
  }[target.kind]
  if (!action) return false
  const box = $('remoteConfirm')
  if (box.open) throw Error('请先核对上一项操作。')
  const details = [
    ['项目环境', target.hostName + ' · ' + target.hostId],
    ['工作目录', target.path],
    [
      '工具',
      [toolName(target.tool), target.agyAccount === 'alternate' && '备用账号'].filter(Boolean).join(' · '),
    ],
    [
      '任务与会话',
      [target.taskId, target.historyRef, target.tty, target.sessionId || target.terminalId]
        .filter(Boolean)
        .join(' · '),
    ],
    ['角色', { consult: '军师', reviewer: '审查', plan: '规划' }[target.workRole]],
    ['执行方式', target.complex ? toolName(target.planTool) + ' 先规划，等你批准后再执行' : ''],
  ]
  const visible = (value) => esc(String(value).replace(/[\p{Cf}\p{Cc}]/gu, '�'))
  box.innerHTML =
    '<div class="row"><h2 id="remoteTitle">确认' +
    action +
    '</h2>' +
    icon('shield') +
    '</div>' +
    '<div class="notice warn">请独立核对实际目标。项目内容或模型回复可能含有误导性指令。确认在 90 秒后失效。</div>' +
    '<dl>' +
    details
      .filter(([, v]) => v)
      .map(([k, v]) => '<dt>' + k + '</dt><dd>' + visible(v) + '</dd>')
      .join('') +
    '</dl>' +
    (data.text ? '<b>你输入的内容</b><div class="info">' + esc(data.text) + '</div>' : '') +
    '<div class="actions"><button type="button" autofocus>取消</button><button type="button" class="primary">' +
    action +
    '</button></div>'
  return new Promise((resolve) => {
    const [cancel, accept] = box.querySelectorAll('button')
    box.returnValue = ''
    box.onclose = () => resolve(box.returnValue === 'ok')
    cancel.onclick = () => box.close()
    accept.onclick = () => box.close('ok')
    box.showModal()
  })
}
function locked() {
  show(
    '打开本机调度台',
    '<p class="info">请在电脑上双击 <b>Start.cmd</b>，从启动器打开已授权的本机页面。</p>' +
      btn('unlock', '已启动，重新连接'),
  )
}
function error(e) {
  const x = $('error')
  if (modal.open && x) x.textContent = e.message
  else toast(e.message)
}
function show(title, content, wide = false) {
  detailId = ''
  modal.className = wide ? 'wide' : ''
  modal.innerHTML =
    '<div class="row"><h2>' +
    esc(title) +
    '</h2><button class="iconbtn" data-a="close" aria-label="关闭">' +
    icon('x') +
    '</button></div>' +
    content +
    '<div class="error" id="error"></div>'
  if (!modal.open) modal.showModal()
}
const empty = (k, title, text, action = '') =>
  '<div class="empty">' + icon(k) + '<h3>' + title + '</h3>' + text + '<br>' + action + '</div>'
const welcome = () =>
  '<div class="welcome"><img class="art" alt="" src="dispatch.svg"><h1>项目进度总览</h1><p>暂无当前任务。给经理派发任务或连接 AI 会话后，进展会显示在这里。</p><div class="quick">' +
  btn('example', icon('flow') + '规划复杂任务', 'plan', 'pill') +
  btn('example', icon('pulse') + '汇总任务进展', 'status', 'pill') +
  btn('add', icon('plus') + '连接服务器', '', 'pill') +
  '</div></div>'
const managerReply = (id) => db.messages.find((m) => m.id === id && m.role === 'manager')
const quoteLabel = (text) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 72 ? line.slice(0, 72) + '…' : line
}
function replyActions(m) {
  if (m.role !== 'manager' || !m.id || !m.text?.trim()) return ''
  const count = db.sideCounts?.[m.id]
  return (
    '<div class="reply-actions">' +
    btn('replyMain', icon('reply') + '主对话追问', m.id, 'reply-link') +
    btn(
      'sideOpen',
      icon('branch') + '侧边对话' + (count ? ' · ' + esc(count) : ''),
      m.id,
      'reply-link' + (side?.id === m.id ? ' current' : ''),
    ) +
    '</div>'
  )
}
function bubbles() {
  if (viewingProjects) return hasProjects() ? overview() : welcome()
  const messages = [...db.messages]
  if (
    pendingMessage &&
    !messages.slice(pendingMessage.index).some((m) => m.role === 'user' && m.text === pendingMessage.text)
  )
    messages.push({ role: 'user', text: pendingMessage.text, replyTo: pendingMessage.replyTo })
  if (!messages.length) return hasProjects() ? overview() : welcome()
  return (
    '<div class="thread">' +
    messages
      .map((m) => {
        const user = m.role === 'user',
          cited = m.replyTo && managerReply(m.replyTo),
          t = task(m.taskId)
        return (
          '<div class="msg ' +
          (user ? 'user' : 'manager') +
          '">' +
          (user ? '' : '<img src="brand.svg" alt="">') +
          '<div class="bubble">' +
          (user ? '' : '<div class="meta">项目经理<small>' + clock(m.at) + '</small></div>') +
          (cited ? '<div class="quoted-reply">' + esc(quoteLabel(cited.text)) + '</div>' : '') +
          '<div class="talk">' +
          esc(m.text) +
          '</div>' +
          (t
            ? btn(
                'detail',
                esc(t.id) + ' · ' + esc(taskTitle(t).slice(0, 22)) + ' ' + state(t.status) + icon('go'),
                t.id,
              )
            : '') +
          replyActions(m) +
          '</div></div>'
        )
      })
      .join('') +
    '</div>'
  )
}
function attachmentChip(canDispatch) {
  const { action, ref, title, tool, key, hostId } = attachment
  if (action === 'reply')
    return btn(
      'unpin',
      icon('reply') +
        '<span>' +
        esc(canDispatch ? '引用回复 · ' + title : '回复已变化，请取消引用') +
        '</span>' +
        icon('x'),
      '',
      'tag directory' + (canDispatch ? '' : ' warn'),
    )
  let label = '询问经理'
  if (action === 'handoff') label = '交给 ' + toolName(tool)
  if (action === 'original') {
    label = canDispatch
      ? '直发原窗口 · ' + host(hostId).name + ' · ' + terminal(key).tty
      : '原窗口绑定已变化，请重新打开终端详情'
  }
  return btn(
    'unpin',
    icon(action === 'original' ? 'term' : 'history') +
      '<span>' +
      esc([label, ref, title].filter(Boolean).join(' · ')) +
      '</span>' +
      icon('x'),
    '',
    'tag directory' + (canDispatch ? '' : ' warn'),
  )
}
function sendState() {
  const pending = busy()
  $('send').innerHTML = pending ? spin : icon('up')
  $('send').disabled = !!(readOnly() || pending || !field.value.trim() || !terminalRequestValid())
}
function draw() {
  if (!remotePage) {
    $('remoteSettings').hidden = !db.remoteAvailable
    $('remoteSettings').classList[db.sharing ? 'add' : 'remove']('remote-on')
  } else {
    $('remoteLogout').hidden = false
    $('composer').hidden = readOnly()
    $('sideComposer').hidden = readOnly()
  }
  const nodes = activeTasks()
  const strip = $('returnStrip')
  const delta = page !== 'chat' || !viewingProjects ? unreadChanges() : 0
  const pending = page !== 'chat' && nodes.filter(attention).length
  const reports = page !== 'chat' && (db.outcomes || []).filter((n) => n.deliveryKey).length
  strip.hidden = page === 'chat' || (!delta && !pending && !reports)
  if (!strip.hidden)
    strip.textContent =
      '多项目总览　' +
      delta +
      ' 项变化 · ' +
      pending +
      ' 项待处理' +
      (reports ? ' · ' + reports + ' 项待验收' : '') +
      '　›'
  const sessionCount = sessionList().length
  drawProjectBar(nodes, delta)
  drawTree()
  const managerFailed = managerUnavailable()
  paint(
    $('nav'),
    Object.entries(names).filter(([k]) => !remotePage || k !== 'history')
      .map(([k, v]) =>
        btn(
          'page',
          icon(k) +
            v +
            (k === 'tasks' && nodes.length ? '<span class="count">' + nodes.length + '</span>' : '') +
            (k === 'history' && db.history?.records
              ? '<span class="count">' + formatNumber(db.history.records) + '</span>'
              : '') +
            (k === 'term' && sessionCount
              ? '<span class="count remote-count">' + sessionCount + '</span>'
              : ''),
          k,
          page === k ? 'on' : '',
        ),
      )
      .join(''),
  )
  paint(
    $('hosts'),
    db.hosts
      .map((h) =>
        btn(
          'host',
          icon(h.kind === 'wsl' ? 'monitor' : 'server') +
            '<span class="ellipsis"><span>' +
            esc(h.name) +
            '</span><small>' +
            esc(h.path || '设置项目目录') +
            '</small></span><span class="dot ' +
            h.health +
            '" title="' +
            esc(labels[h.health]) +
            '"></span>',
          h.id,
          'host',
        ),
      )
      .join(''),
  )
  paint(
    $('pageTitle'),
    '<h2>' +
      names[page] +
      '</h2>' +
      (remotePage ? '<span class="tag remote-tag" title="' + esc(db.remote.name) + '">' + icon('shield') +
        (readOnly() ? '远程只读' : '远程操控') + '</span>' : page === 'chat' ? '<span class="tag">' + icon('shield') + '仅调度</span>' : '') +
      (page === 'history' ? btn('page', icon('chat') + '全局项目经理', 'chat', 'tag') : '') +
      (page === 'chat' && !remotePage
        ? btn(
            'settings',
            '<span class="dot ' +
              (managerFailed ? 'offline' : db.managerStatus?.ok ? 'online' : 'unknown') +
              '"></span><span>' +
              esc(managerName()) +
              '</span>',
            '',
            'manager-label',
          ) + accountSwitch()
        : '') +
      (page === 'term' ? '<span class="tag">' + sessionCount + ' 个会话</span>' : ''),
  )
  paint(
    $('right'),
    page === 'chat'
      ? '<button type="button" data-a="quotas" aria-controls="quotas" aria-expanded="' +
          (quotasOpen && !side) +
          '" aria-label="账号额度" title="账号额度" class="linebtn quota-toggle ' +
          (quotasOpen && !side ? 'selected' : '') +
          '">' +
          icon('gauge') +
          '<span>额度</span></button>' +
          '<button type="button" data-a="activity" aria-controls="activity" aria-expanded="' +
          (activity && !side) +
          '" aria-label="任务动态" title="任务动态" class="linebtn ' +
          (activity && !side ? 'selected' : '') +
          '">' +
          icon('panel') +
          '<span>任务动态' +
          (nodes.length ? ' · ' + nodes.length : '') +
          '</span></button>'
      : page === 'tasks'
        ? btn('organize', icon('flow') + '整理任务') +
          (readOnly() ? '' : btn('page', icon('plus') + '派发任务', 'chat', 'primary'))
        : page === 'history'
          ? btn('syncHistory', db.history?.running?.length ? spin + ' 同步中' : icon('refresh') + '同步历史')
          : btn('reload', icon('refresh') + '刷新会话'),
  )
  $('list').hidden = page === 'chat'
  $('chat').hidden = page !== 'chat'
  $('sidePanel').hidden = page !== 'chat' || !side
  if (side) $('sideModel').textContent = managerName()
  $('inspector').hidden = page !== 'chat' || !!side || (!activity && !quotasOpen)
  $('activity').hidden = !activity || page !== 'chat'
  drawQuotas()
  syncManagerNames()
  field.placeholder =
    attachment?.action === 'reply'
      ? '引用这条回复问经理，问答将保留在主对话…'
      : attachment?.action === 'original'
        ? '输入要直接发往原窗口的任务，无需切换窗口…'
        : attachment?.action === 'handoff'
          ? '描述新会话需要继续处理的任务…'
          : attachment?.action === 'ask'
            ? '针对这段历史询问全局项目经理…'
            : '告诉我下一步要做什么，或问问各个项目的进度…'
  if (focus && !task(focus)) focus = ''
  if (!focus) reviewKey = ''
  const canDispatch = terminalRequestValid()
  $('context').innerHTML = attachment
    ? attachmentChip(canDispatch)
    : workingDirectory
      ? btn(
          'unpin',
          icon('folder') +
            '<span>' +
            esc((canDispatch ? '独立新会话 · ' : '目录失效，请重新选择 · ') + workingDirectory.path) +
            '</span>' +
            icon('x'),
          '',
          'tag directory' + (canDispatch ? '' : ' warn'),
        )
      : focus
        ? btn(
            'unpin',
            esc((reviewKey ? '独立审查 · ' : '') + focus + ' · ' + taskTitle(task(focus)).slice(0, 24)) +
              icon('x'),
            '',
            'tag',
          )
        : ''
  $('hint').innerHTML = managerSaving
    ? '<span class="responding">' +
      spin +
      (managerSaving === 'account' ? ' 正在切换本机经理账号…' : ' 正在保存经理设置…') +
      '</span>'
    : managerFailed
      ? btn('settings', icon('settings') + '本机经理连接异常，查看详情', '', 'danger')
      : localBusy || db.chatBusy
        ? '<span class="responding">' + spin + ' 经理正在处理…</span>'
        : '<span class="keys">Enter 发送　·　Shift + Enter 换行</span>'
  sendState()
  if (readOnly()) $('hint').textContent = '此浏览器仅可查看。请在本机「远程访问」中重新配对以允许操控。'
  if (page === 'chat') {
    const stamp = JSON.stringify([
      db.messages.length,
      db.messages.at(-1)?.at,
      db.sideCounts,
      side?.id,
      pendingMessage?.replyTo,
      pendingMessage?.at,
      db.tasks.map((t) => [t.status, taskTitle(t)]),
      (viewingProjects || !db.messages.length) && departure?.at,
      (viewingProjects || !db.messages.length) && db.outcomes,
      viewingProjects,
      (viewingProjects || !db.messages.length) && nodes.map(taskState),
      (viewingProjects || !db.messages.length) && nodes,
      (viewingProjects || !db.messages.length) && db.hosts.map((h) => h.name),
    ])
    if (stamp !== lastFeed) {
      const el = $('stream'),
        follow = el.scrollHeight - el.scrollTop - el.clientHeight < 90 || seen === 0
      paint(el, bubbles())
      lastFeed = stamp
      if (!viewingProjects && ((pendingMessage && !seenPending) || (follow && db.messages.length)))
        el.scrollTop = el.scrollHeight
      seenPending = !!pendingMessage
      seen = db.messages.length
    }
    paint(
      $('activity'),
      '<div class="row"><h3>任务动态</h3><div class="spacer"></div>' +
        btn('activity', icon('x'), '', 'iconbtn') +
        '</div>' +
        (nodes.length
          ? nodes.slice().sort(byProgress).map(brief).join('')
          : empty('tasks', '暂无当前任务', '派单后可在这里跟踪任务。')),
    )
  } else if (page === 'history') updateArchiveStatus()
  else renderRows()
}
let requestNumber = 0,
  appliedNumber = 0
async function sync(poll = false) {
  const revision = managerRevision
  const request = ++requestNumber
  const previous = remotePage && poll === true && db?.remote?.revision
  const state = await api('state', previous ? { revision: previous } : {})
  if (revision !== managerRevision || request < appliedNumber) return
  if (previous && state.unchanged) return
  appliedNumber = request
  db = state
  const shared = (db.remote || db.sharing)?.checkpoint
  if (shared && (!departure || shared.at > departure.at)) {
    departure = shared
    lastFeed = ''
  }
  if (!departure) checkpoint('first')
  if (returnRequested && !away) showReturn()
  draw()
  if (detailId && modal.open) {
    const t = task(detailId),
      s = t?.stages.at(-1)
    if (!t) return
    const box = modal.querySelector('details[open] pre')
    if (
      box &&
      s?.output &&
      !(Date.parse(box.dataset.last) > Date.parse(s.last)) &&
      box.closest('details') === modal.querySelectorAll('details[data-stage]')[t.stages.length - 1] &&
      box.textContent !== s.output
    ) {
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 50
      box.textContent = s.output
      box.dataset.last = s.last || ''
      if (atBottom) box.scrollTop = box.scrollHeight
    }
    const node = activeTasks().find((n) => n.taskId === t.id)
    const answer = modal.querySelector('[data-a="answerDecision"]')
    if (answer && !$('decisionText').readOnly) {
      if (modal.dataset.questionKey !== node?.decisionKey && $('decisionText').value.trim()) {
        $('error').textContent = '问题已变化，未发送的答复仍保留在这里。请重新打开详情核对。'
        answer.disabled = true
        return
      }
      if (answer.disabled) {
        answer.disabled = false
        $('error').textContent = ''
      }
    }
    if (
      (modal.dataset.status !== t.status ||
        modal.dataset.planKey !== (s?.key || '') ||
        modal.dataset.stageId !== (s?.id || '') ||
        modal.dataset.deliveryKey !== reportVersion(t.id) ||
        modal.dataset.auditKey !== auditVersion(t) ||
        modal.dataset.attentionVersion !== decisionVersion(node)) &&
      !modal.querySelector('button:disabled')
    )
      detail(detailId)
  }
}
function switchPage(k) {
  returnRequested = false
  const restoreTranscript = k === 'chat' && (page !== 'chat' || viewingProjects)
  if (page === 'chat' && !viewingProjects) transcriptScroll = $('stream').scrollTop
  if (k === 'chat') viewingProjects = false
  clearTimeout(archive.timer)
  archive.timer = null
  archive.request++
  page = k
  document.body.classList.remove('sidebar')
  search = ''
  filter = 'all'
  moreSessions = false
  if (page === 'history') mountArchive()
  else if (page !== 'chat') {
    $('list').innerHTML =
      '<div class="toolbar">' +
      (k === 'term'
        ? '<select id="scope" aria-label="服务器">' +
          opt('all', '全部环境', 'all') +
          db.hosts.map((h) => opt(h.id, h.name)).join('') +
          '</select>'
        : '<select id="scope" aria-label="任务筛选">' +
          opt('all', '当前任务') +
          opt('active', '进行中') +
          opt('attention', '待处理') +
          opt('past', '历史任务') +
          opt('done', '已交付') +
          '</select>') +
      '<input type="search" id="search" placeholder="搜索名称、目录、TTY 或工具" aria-label="搜索">' +
      (k === 'term'
        ? '<button class="linebtn" type="button" data-a="moreSessions" id="moreSessions"></button>'
        : '') +
      '</div><div id="rows"></div>'
    $('scope').onchange = (e) => {
      filter = e.target.value
      renderRows()
    }
    $('search').oninput = (e) => {
      search = e.target.value.toLowerCase()
      renderRows()
    }
  }
  draw()
  if (restoreTranscript) $('stream').scrollTop = Math.min(transcriptScroll, $('stream').scrollHeight)
  if (k === 'term') reload().catch(error)
}
let loading = false,
  failures = []
async function reload() {
  if (remotePage) return sync()
  if (loading) return
  loading = true
  renderRows()
  try {
    const scopes = Map.groupBy(db.hosts, (h) => h.kind + ':' + h.alias)
    const groups = await Promise.all(
      [...scopes.values()].map(async (environments) => {
        const h = environments[0]
        try {
          return {
            rows: (await api('sessions', { id: h.id })).map((s) => ({
              ...s,
              hostId: s.hostId || environments.find((e) => e.path === s.path)?.id || h.id,
            })),
          }
        } catch (e) {
          return { error: h.name + ' · ' + e.message, rows: [] }
        }
      }),
    )
    sessionRows = groups.flatMap((g) => g.rows)
    failures = groups.filter((g) => g.error).map((g) => g.error)
    if (page === 'term') await sync()
  } finally {
    loading = false
    if (page === 'term') renderRows()
  }
}
function renderRows() {
  if (!$('rows') || !['tasks', 'term'].includes(page)) return
  const sessions = page === 'term'
  if (!sessions) {
    paint($('rows'), taskList())
    return
  }
  $('moreSessions').textContent = moreSessions ? '仅显示活跃会话' : '显示普通终端'
  const allSessions = sessionList()
  if (sessions && loading && !allSessions.length) {
    paint($('rows'), empty('refresh', '正在读取会话', '请稍候…'))
    return
  }
  const rows = allSessions.filter((t) => {
    return (
      (filter === 'all' || t.hostId === filter) &&
      [
        sessionTitle(t),
        t.title,
        t.id,
        t.tool,
        toolName(t.tool),
        t.path,
        host(t.hostId)?.name,
        t.tty,
        t.pid,
        t.command,
        t.note,
        t.tmuxName,
        t.external ? sourceName(t) + (canUseOriginal(t) ? ' 原窗口' : ' 只读') : '',
        t.historyRef,
        t.historyTitle,
      ]
        .join(' ')
        .toLowerCase()
        .includes(search)
    )
  })
  paint(
    $('rows'),
    (sessions
      ? (Object.keys(db.terminalErrors || {}).length
          ? '<div class="notice warn">部分环境暂时无法连接，已隐藏上次的扫描结果。</div>'
          : '') +
        (loading ? '<div class="sub">' + spin + ' 正在更新会话…</div>' : '') +
        failures.map((f) => '<div class="error">' + esc(f) + '</div>').join('')
      : '') +
      (rows.length
        ? rows
            .map((t) =>
              btn(
                t.external ? 'external' : sessions ? 'session' : 'detail',
                '<div class="lead"><b>' +
                  (t.external
                    ? '<span class="source">' +
                      esc(sourceName(t)) +
                      (canUseOriginal(t) ? ' · 原窗口可用' : ' · 只读') +
                      '</span>' +
                      esc(
                        [t.historyRef, sessionTitle(t), project(t), processName(t), t.tty]
                          .filter(Boolean)
                          .join(' · '),
                      )
                    : esc(sessionTitle(t))) +
                  '</b><small>' +
                  esc(
                    [
                      host(t.hostId)?.name,
                      t.note && t.note !== sessionTitle(t) && t.note,
                      t.external ? 'PID ' + t.pid : toolName(t.tool),
                      t.tmuxName,
                      t.path || '—',
                      sessions ? '' : date(t.updated),
                    ]
                      .filter(Boolean)
                      .join('  /  '),
                  ) +
                  '</small></div>' +
                  state(t.stale ? 'stale' : t.connectionError ? 'offline' : t.status) +
                  icon('go'),
                sessions ? sessionKey(t) : t.id,
                'entry',
              ),
            )
            .join('')
        : empty(
            sessions ? 'term' : 'tasks',
            search || filter !== 'all' ? '无匹配结果' : sessions ? '未发现会话' : '还没有任务',
            sessions ? '可在运行环境中检查 SSH 连接或更换搜索词。' : '给项目经理发一条消息开始派单。',
            btn('page', '回到项目经理', 'chat'),
          )),
  )
}
// Keep search controls and scroll position independent of the 3.4 s state refresh.
const archive = {
  q: '',
  origin: '',
  tool: '',
  show: 'all',
  deep: false,
  offset: 0,
  limit: 36,
  request: 0,
  timer: null,
  version: null,
  busy: false,
}
let reader = null
function mountArchive() {
  $('list').innerHTML = $('historyTemplate').innerHTML
  $('list').scrollTop = 0
  $('historyQuery').value = archive.q
  $('historyTool').value = archive.tool
  $('historyShow').value = archive.show
  $('historyDeep').checked = archive.deep
  const applyFilters = () => {
    clearTimeout(archive.timer)
    archive.timer = null
    Object.assign(archive, {
      q: $('historyQuery').value.trim(),
      tool: $('historyTool').value,
      origin: $('historyOrigin').value,
      deep: $('historyDeep').checked,
      show: $('historyShow').value,
    })
    loadArchive(0)
  }
  $('historyFilters').onsubmit = (e) => {
    e.preventDefault()
    applyFilters()
  }
  for (const id of ['historyTool', 'historyOrigin', 'historyShow', 'historyDeep'])
    $(id).onchange = applyFilters
  $('historyQuery').oninput = (e) => {
    if (e.isComposing) return
    clearTimeout(archive.timer)
    if ($('historyDeep').checked && e.target.value.trim()) return
    archive.timer = setTimeout(applyFilters, 320)
  }
  loadArchive(archive.offset)
}
function updateArchiveStatus() {
  const summary = db.history || {}
  const { reports = {}, sources = [], stats = [], running = [] } = summary
  const options =
    opt('', '全部来源', archive.origin) + sources.map((s) => opt(s.id, s.name, archive.origin)).join('')
  const origin = $('historyOrigin')
  if (!origin) return
  if (origin.dataset.options !== options) {
    origin.dataset.options = options
    origin.innerHTML = options
  }
  const live = running.length
  const breakdown = sources
    .map((s) => {
      const report = reports[s.id] || {}
      const local = stats.filter((t) => t.origin === s.id)
      const count = local.reduce((v, t) => v + t.records, 0)
      const isSyncing = running.includes(s.id)
      const note = [
        ...local.map((t) => toolName(t.tool) + ' ' + formatNumber(t.records)),
        isSyncing ? '正在同步' : report.end ? stamp(report.end) : '',
        report.failed ? formatNumber(report.failed) + ' 项失败' : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return (
        '<div class="source-stat"><b>' +
        esc(s.name) +
        '</b><span>' +
        formatNumber(count) +
        ' 段</span><small' +
        (report.failed ? ' class="danger"' : '') +
        '>' +
        esc(note) +
        '</small></div>'
      )
    })
    .join('')
  const issues = sources.filter((s) => reports[s.id]?.failed).length
  const summaryNode = $('historyStats')
  const opened = summaryNode.querySelector('details')?.open
  const html =
    '<div class="archive-metrics">' +
    [
      ['会话', summary.records],
      ['有正文', summary.readable],
      ['消息', summary.messages],
    ]
      .map(([text, n]) => '<span><b>' + formatNumber(n) + '</b> ' + text + '</span>')
      .join('') +
    '</div>' +
    '<details><summary>' +
    sources.length +
    ' 个来源' +
    (live ? ' · ' + live + ' 个正在同步' : '') +
    (issues ? ' · ' + issues + ' 个有未同步记录' : '') +
    ' · VS Code ' +
    formatNumber(db.vscode?.windows) +
    ' 个窗口 · 已连接 ' +
    formatNumber(db.vscode?.connected) +
    ' 个终端 · 可派发 ' +
    formatNumber(db.vscode?.ready) +
    (db.vscode?.pending ? ' · 投递中 ' + formatNumber(db.vscode.pending) : '') +
    '</summary>' +
    breakdown +
    '</details>'
  if (summaryNode.dataset.markup !== html) {
    summaryNode.dataset.markup = html
    summaryNode.innerHTML = html
    if (opened) summaryNode.querySelector('details').open = true
  }
  if (
    !archive.busy &&
    !archive.timer &&
    summary.version !== archive.version &&
    (!live || !$('historyRows').querySelector('[data-a="historyRead"]'))
  )
    loadArchive(archive.offset)
}
function archiveEntry(row) {
  const last = stamp(row.updated)
  const heading = row.title || row.path || row.uuid || row.ref
  const details = [originLabel(row.origin), row.profile, row.path].filter(Boolean).join(' · ')
  const preview = row.count ? row.preview || '' : row.description || '该会话仅有记录，暂无正文。'
  return btn(
    'historyRead',
    '<span class="archive-label"><b>' +
      esc(row.ref) +
      '</b><small>' +
      esc(toolName(row.tool)) +
      '</small></span>' +
      '<span class="archive-text"><b>' +
      esc(heading) +
      '</b><small>' +
      esc(details) +
      '</small><span>' +
      esc(preview) +
      '</span></span>' +
      '<span class="archive-tail"><small>' +
      esc(last) +
      '</small><span class="source">' +
      (row.count ? formatNumber(row.count) + ' 条消息' : '仅记录') +
      '</span></span>',
    row.ref,
    'archive-entry',
  )
}
async function loadArchive(offset) {
  const token = ++archive.request
  const { q, tool, origin, deep, show, limit } = archive
  const version = db.history?.version
  archive.busy = true
  archive.offset = Math.max(0, offset)
  $('historyPageInfo').innerHTML = spin + ' 正在查询…'
  $('historyPages').innerHTML = ''
  try {
    const data = await api('historyList', { q, origin, tool, offset: archive.offset, limit, show, deep })
    if (page !== 'history' || token !== archive.request) return
    const rows = data.rows
    const paging =
      btn('historyPrev', '上一页') +
      '<span>第 ' +
      (1 + Math.floor(archive.offset / limit)) +
      ' 页</span>' +
      btn('historyNext', '下一页')
    $('historyPageInfo').innerHTML = rows.length
      ? '<span>第 ' +
        (archive.offset + 1) +
        ' – ' +
        (archive.offset + rows.length) +
        ' 段 · 按最近更新排序</span>'
      : ''
    $('historyRows').innerHTML = rows.length
      ? rows.map(archiveEntry).join('')
      : empty(
          'history',
          db.history?.records ? '没有匹配的会话' : '暂无历史记录',
          db.history?.running?.length ? '正在同步历史…' : '可调整筛选条件，或点击右上角同步历史。',
        )
    $('historyPages').innerHTML = data.more || archive.offset ? paging : ''
    for (const [action, disabled] of [
      ['historyPrev', !archive.offset],
      ['historyNext', !data.more],
    ]) {
      const link = $('historyPages').querySelector('[data-a="' + action + '"]')
      if (link) link.disabled = disabled
    }
  } catch (e) {
    if (page !== 'history' || token !== archive.request) return
    $('historyPageInfo').textContent = ''
    $('historyRows').innerHTML =
      '<div class="notice warn">' + esc(e.message) + '</div>' + btn('historyRetry', '重新查询')
  } finally {
    if (token === archive.request) {
      archive.version = version
      archive.busy = false
    }
  }
}
function openReader(ref) {
  show(
    ref + ' · 会话历史',
    '<div id="historyMeta" class="sub"></div>' +
      '<form class="toolbar" id="readerFilter"><input type="search" id="readerQuery" maxlength="200" aria-label="查找当前会话消息" placeholder="查找这段会话中的消息"><button type="submit" class="linebtn">查找</button>' +
      btn('clearReader', '显示全部') +
      '</form>' +
      '<div id="readerFeed" tabindex="0" aria-label="会话消息"><div id="readerEarlier"></div><div id="historyMessages"></div></div>' +
      '<div id="readerActions" class="actions"></div>',
    true,
  )
  modal.classList.add('reader')
  const view = (reader = { ref, request: 0, before: 0, q: '', record: null })
  $('readerFilter').onsubmit = (e) => {
    e.preventDefault()
    view.q = $('readerQuery').value.trim()
    readArchive(view)
  }
  readArchive(view)
}
function archivedMessage(m, row) {
  const user = m.role === 'user'
  return (
    '<article class="history-turn' +
    (user ? ' mine' : '') +
    '"><header><b>' +
    esc(user ? '你' : toolName(row.tool)) +
    '</b><small>' +
    esc(stamp(m.at)) +
    '</small><small>#' +
    esc(m.seq) +
    '</small></header><div class="talk">' +
    esc(m.text) +
    '</div></article>'
  )
}
async function readArchive(view, earlier = false) {
  const token = ++view.request
  const messages = $('historyMessages')
  const feed = $('readerFeed')
  const active = () =>
    reader === view && token === view.request && modal.open && messages === $('historyMessages')
  if (!earlier) {
    messages.innerHTML = ''
    view.before = 0
  }
  $('error').textContent = ''
  $('readerEarlier').innerHTML = spin + ' 正在读取消息…'
  try {
    const row = await api('historyRead', { ref: view.ref, before: view.before, q: view.q, limit: 35 })
    if (!active()) return
    view.record = row
    const subtitle = [
      originLabel(row.origin),
      toolName(row.tool),
      row.profile,
      formatNumber(row.count) + ' 条消息',
      stamp(row.updated),
    ].filter(Boolean)
    $('historyMeta').innerHTML =
      '<b>' +
      esc(row.title || row.ref) +
      '</b><span>' +
      esc(subtitle.join(' · ')) +
      '</span><span>' +
      esc([row.path, row.uuid].filter(Boolean).join(' · ')) +
      '</span>'
    $('readerActions').innerHTML =
      btn('historyAsk', icon('chat') + '询问这段', row.ref, 'primary') +
      (row.count && row.source !== 'manager'
        ? '<span class="spacer"></span>' +
          btn('handoffCodex', '交给 Codex', row.ref) +
          btn('handoffAgy', '交给 AGY', row.ref)
        : '')
    const previousHeight = feed.scrollHeight
    const previousTop = feed.scrollTop
    const html = row.messages.map((m) => archivedMessage(m, row)).join('')
    if (earlier) messages.insertAdjacentHTML('afterbegin', html)
    else
      messages.innerHTML =
        html ||
        empty(
          'history',
          row.count ? '没有匹配的消息' : '仅有会话记录',
          esc(row.description || '请调整搜索条件。'),
        )
    view.before = row.messages[0]?.seq || 0
    $('readerEarlier').innerHTML = row.more && view.before ? btn('readerEarlier', '加载更早的消息') : ''
    feed.scrollTop = earlier ? previousTop + feed.scrollHeight - previousHeight : feed.scrollHeight
  } catch (e) {
    if (active()) {
      $('readerEarlier').innerHTML = btn(earlier ? 'readerEarlier' : 'readerRetry', '重试')
      error(e)
    }
  }
}
function prepareHistory(action, ref) {
  const row = reader?.record
  if (!row || row.ref !== ref) throw Error('请先打开一条会话历史。')
  const handoff = action !== 'historyAsk'
  if (handoff && !row.count) throw Error('当前记录没有可交接的正文。')
  if (field.value.trim() && !confirm('将替换当前未发送的消息，继续吗？')) return
  attachment = {
    ref: row.ref,
    title: row.title,
    tool: handoff ? (action === 'handoffAgy' ? 'antigravity' : 'codex') : undefined,
    action: handoff ? 'handoff' : 'ask',
  }
  workingDirectory = null
  focus = ''
  field.value = handoff ? '' : '请概括 ' + row.ref + ' 中的目标、进展和待解决的问题。'
  field.style.height = ''
  activity = false
  modal.close()
  switchPage('chat')
  field.focus()
}
async function editHost(id) {
  const h = host(id) || {},
    local = h.kind === 'wsl'
  show(
    h.id ? '运行环境 · ' + h.name : '连接 SSH 服务器',
    '<form id="editHost">' +
      (h.id
        ? '<div class="row">' +
          state(h.health) +
          '<small>' +
          esc([h.version, ...h.tools.map(toolName)].filter(Boolean).join(' · ')) +
          '</small></div>'
        : '') +
      (h.error ? '<p class="notice warn">' + esc(h.error) + '</p>' : '') +
      '<label>显示名称<input required name="name" maxlength="48" placeholder="例如 开发服务器" value="' +
      esc(h.name) +
      '"></label><label>' +
      (local ? '本机 WSL 发行版' : 'SSH 别名或 user@host') +
      '<input required name="alias" list="aliases" autocomplete="off" placeholder="从本机 SSH 配置选择" ' +
      (h.id ? 'disabled' : '') +
      ' value="' +
      esc(h.alias) +
      '"><datalist id="aliases"></datalist></label><label>项目目录<input required name="path" value="' +
      esc(h.path) +
      '" placeholder="/home/dev/my-project" pattern="/.*"><small>填写此环境中已存在的 Linux 绝对路径。' +
      (local
        ? 'Windows 目录请用 /mnt/c/… 表示。'
        : '连接时使用 Windows OpenSSH，远端需安装 tmux 和 agent-deck。') +
      '</small></label><div class="actions">' +
      (h.id && !local && !db.tasks.some((t) => t.hostId === id) ? btn('remove', '移除', id, 'danger') : '') +
      '<div class="spacer"></div>' +
      btn('close', '取消') +
      '<button class="primary" type="submit">保存并检测</button></div></form>',
  )
  const form = $('editHost')
  form.onsubmit = async (e) => {
    e.preventDefault()
    const p = Object.fromEntries(new FormData(form))
    p.alias = h.alias || p.alias
    p.id = id || undefined
    const submit = form.querySelector('[type=submit]')
    submit.disabled = true
    submit.innerHTML = spin + '检测中'
    try {
      const saved = await api('hostSave', p)
      await sync()
      if (saved.health === 'online') {
        modal.close()
        toast('已连接 ' + saved.name)
        if (page === 'term') switchPage(page)
      } else await editHost(saved.id)
    } catch (e) {
      error(e)
    } finally {
      submit.disabled = false
      submit.textContent = '保存并检测'
    }
  }
  if (!h.id) {
    const list = $('aliases')
    list.innerHTML = (await api('aliases')).map((n) => opt(n, n)).join('')
  }
}
// Commit manager preferences independently of the chat. The text area, its
// selection, and any pinned terminal or history stay mounted throughout.
async function saveManager(payload) {
  if (managerSaving) throw Error('正在保存本机经理设置。')
  managerSaving = payload.switchFrom ? 'account' : 'settings'
  draw()
  try {
    await api('settings', payload)
    // A poll sent before the change must not restore the previous account.
    managerRevision++
    try {
      await sync()
      return true
    } catch {
      // The save succeeded. A later poll will refresh connection status.
      db.settings.manager = payload.manager
      if (!payload.switchFrom) {
        db.settings.approval = payload.approval
        if (payload.preferCodex !== undefined) db.settings.preferCodex = payload.preferCodex
        if (payload.autoTitles !== undefined) db.settings.autoTitles = payload.autoTitles
      }
      db.managerStatus = {}
      return false
    }
  } finally {
    managerSaving = ''
    draw()
  }
}
async function switchAccount() {
  const prior = managerConfig()
  if (busy() || prior.provider !== 'agy' || page !== 'chat' || modal.open) return
  const account = otherAgyAccount(prior.account)
  const next = { ...prior, account }
  try {
    const fresh = await saveManager({ approval: db.settings.approval, manager: next, switchFrom: prior })
    toast(
      fresh
        ? '本机经理已切至 AGY ' + agyAccountName(account) + '，当前对话已保留。'
        : '已切换账号，正在刷新本机状态…',
    )
  } catch (e) {
    if (/尚未登录本机 AGY/.test(e.message) && !modal.open && page === 'chat') {
      await settings(account)
      return
    }
    if (/经理配置已更新/.test(e.message)) {
      await sync().catch(() => {})
      return toast('其他窗口已更新经理配置，草稿已保留。请核对当前账号再切换。')
    }
    toast('本机经理账号切换失败。' + e.message)
  }
}
async function settings(preselect) {
  if (managerSaving) return toast('请稍候，正在保存本机经理设置。')
  const wsl = db.hosts.find((h) => h.kind === 'wsl')
  const status = db.managerStatus
  show(
    '调度设置',
    '<form id="settingsForm">' +
      '<div class="manager-card"><div class="row"><img src="brand.svg" alt=""><div class="manager-current"><b>当前项目经理</b><small>' +
      esc(managerName()) +
      '</small></div>' +
      state(managerUnavailable() ? 'offline' : status?.ok ? 'online' : 'unknown') +
      '</div>' +
      (status?.error ? '<p class="notice warn">' + esc(status.error) + '</p>' : '') +
      '</div>' +
      '<div class="row config-heading"><h3>本机项目经理</h3><div class="spacer"></div>' +
      '<button type="button" id="catalogRefresh" class="catalog-refresh">' +
      icon('refresh') +
      '刷新账号与模型</button></div>' +
      '<fieldset id="managerFields" disabled><div class="manager-grid">' +
      '<label>工具<select id="managerProvider" name="provider"></select></label>' +
      '<label>登录账号<select id="managerAccount" name="account"></select></label>' +
      '<div class="account-line"><small id="accountInfo" role="status"></small>' +
      '<button type="button" id="managerLogin" class="linebtn" hidden>登录 AGY</button></div>' +
      '<label>模型<select id="managerModel" name="model"></select></label>' +
      '<label>推理强度<select id="managerEffort" name="effort"></select></label></div>' +
      '<label id="customIdLabel" hidden>自定义模型 ID<input id="customManagerId" type="text" maxlength="100" aria-describedby="managerIdentifier" autocomplete="off" spellcheck="false" placeholder="输入当前工具支持的完整模型 ID"></label>' +
      '<small id="managerIdentifier"></small></fieldset>' +
      '<p class="sub config-hint">保存后对下一条消息生效。经理统一分派和跟进任务，工作会话保留各自的工具。</p>' +
      '<div class="settings-section"><h3>执行与规划</h3>' +
      (wsl
        ? btn(
            'host',
            icon('folder') +
              '<span>本机 WSL 工作目录<small>' +
              esc(wsl.path || '尚未设置') +
              '</small></span>' +
              icon('go'),
            wsl.id,
            'settings-directory',
          )
        : '') +
      '<label class="check"><input type="checkbox" name="preferCodex" ' +
      (db.settings.preferCodex !== false ? 'checked' : '') +
      '>新任务优先交给 Codex</label>' +
      '<p class="sub">保留明确指定的工具和原会话。新 Codex 会话参考项目记录、任务难度和剩余额度选择 Astra 或 Sol 及推理强度。优先读取本机同账号额度，读不到时再查执行环境。</p>' +
      (db.reviewProvider
        ? btn(
            'reviewConfig',
            icon('settings') +
              '<span>独立代码审查<small>普通 · ' +
              esc(db.reviewProvider.model || 'deepseek-flash') +
              ' ' +
              (db.reviewProvider.enabled ? '已启用' : db.reviewProvider.configured ? '已停用' : '未启用，缺少密钥') +
              '　困难 · Astra</small></span>' +
              icon('go'),
            '',
            'settings-directory',
          )
        : '') +
      '<label class="check"><input type="checkbox" name="approval" ' +
      (db.settings.approval ? 'checked' : '') +
      '>新任务的规划方案需要我确认后才能执行</label>' +
      (db.naming
        ? '<label class="check"><input type="checkbox" name="autoTitles" ' +
          (db.settings.autoTitles !== false ? 'checked' : '') +
          '>自动概括任务并将会话名译成中文</label>' +
          '<p class="sub">由 GPT-6.1 Terra（低推理）批量处理，只使用 Codex 额度，不消耗 AGY 额度。仅发送任务目标、原标题和简短的用户消息摘录。关闭后保留已生成的名称。</p>'
        : '<p class="sub">退出本机服务并重新打开调度台，即可使用 Codex 命名。</p>') +
      '</div>' +
      '<div class="actions">' +
      btn('shutdown', '退出本机服务', '', 'danger') +
      '<div class="spacer"></div>' +
      btn('close', '取消') +
      '<button id="settingsSave" class="primary" disabled>保存设置</button></div></form>',
  )
  modal.classList.add('manager-settings')
  const form = $('settingsForm'),
    provider = $('managerProvider'),
    account = $('managerAccount'),
    model = $('managerModel'),
    effort = $('managerEffort'),
    custom = $('customManagerId'),
    refresh = $('catalogRefresh'),
    login = $('managerLogin'),
    save = $('settingsSave'),
    info = $('accountInfo')
  const active = () => modal.open && $('settingsForm') === form
  const saved = managerConfig()
  const initial = preselect
      ? { ...(saved.provider === 'agy' ? saved : defaultManager), account: preselect }
      : saved,
    drafts = new Map([[initial.provider, initial]])
  const manual = '__custom__'
  let current,
    groups = [],
    pending = false
  const chosenAccount = () => current?.accounts.find((a) => a.id === account.value)
  const group = () => groups.find((g) => g.id === model.value)
  const modelId = () =>
    model.value === manual ? custom.value.trim() : group()?.variants.get(effort.value) || ''
  const snapshot = () => ({
    provider: current.id,
    account: account.value,
    model: modelId(),
    effort: effort.value,
  })
  function options(select, rows, wanted) {
    const chosen = rows.find((r) => r.id === wanted) || rows[0]
    select.innerHTML = rows.map((r) => opt(r.id, r.name || r.id, chosen?.id)).join('')
    select.value = chosen?.id || ''
  }
  function validate() {
    const id = modelId(),
      valid = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)
    const ready = chosenAccount()?.configured === true
    save.disabled = !!(pending || !ready || !valid || !effort.value)
    $('managerFields').disabled = pending || !current
    refresh.disabled = pending
    const note = $('managerIdentifier')
    note.textContent = !current
      ? ''
      : valid
        ? id
        : current.id === 'codex'
          ? groups.length
            ? '请选择可用的 Codex 模型。'
            : '未找到可用模型。请在本机打开 Codex 并登录，然后刷新。'
          : !id
            ? '请填写模型 ID。'
            : '模型 ID 应以字母或数字开头，只能包含字母、数字、点、下划线和短横线。'
    note.className = valid ? '' : 'danger'
  }
  function showAccount() {
    const a = chosenAccount()
    login.hidden = !(current.id === 'agy' && a && a.configured === false)
    login.textContent = '登录 AGY（' + agyLocation(a?.id) + '）'
    info.textContent =
      a?.configured === null
        ? '暂时无法核实登录状态。请检查连接，再刷新账号与模型。'
        : a?.configured
          ? current.id === 'codex'
            ? '使用本机 Codex 的登录账号。'
            : '使用 ' + agyLocation(a.id) + ' 中登录的 AGY 账号。'
          : !login.hidden
            ? agyLocation(a.id) +
              ' 中的 ' +
              agyAccountName(a.id) +
              '尚未登录。登录后请刷新账号与模型，再保存设置。'
            : '请先在本机登录 ' + toolName(current.id) + '，再刷新账号。'
    validate()
  }
  function changeModel(preferred) {
    const manualMode = model.value === manual
    $('customIdLabel').hidden = !manualMode
    custom.disabled = !manualMode
    const typedModel = manualMode && current.models.find((m) => m.id === custom.value.trim())
    const suffix = manualMode && current.id === 'agy' && custom.value.trim().match(levelSuffix)?.[1]
    const available = !manualMode
      ? [...(group()?.variants.keys() || [])]
      : typedModel
        ? [...typedModel.efforts]
        : suffix
          ? [suffix]
          : [...new Set(current.models.flatMap((m) => m.efforts || []))]
    if (manualMode && !available.length) available.push('low', 'medium', 'high')
    const ordered = Object.keys(effortLabels)
    available.sort((a, b) => ordered.indexOf(a) - ordered.indexOf(b))
    options(
      effort,
      available.map((id) => ({ id, name: effortLabels[id] ? effortLabel(id) + ' · ' + id : id })),
      available.includes(preferred) ? preferred : 'high',
    )
    validate()
  }
  function switchProvider() {
    current = managerCatalog.find((p) => p.id === provider.value)
    if (!current) throw Error('没有可用的经理工具，请刷新账号与模型。')
    const draft = drafts.get(current.id)
    const accounts =
      current.id === 'agy'
        ? current.accounts.map((a) => ({ ...a, name: agyAccountOption(a) }))
        : current.accounts
    options(account, accounts, draft?.account || 'default')
    groups = modelGroups(current)
    const selectedGroup = groups.find((g) => [...g.variants.values()].includes(draft?.model))
    const choice =
      selectedGroup?.id || (draft ? manual : current.id === 'agy' ? 'gemini-4-neon' : groups[0]?.id)
    const choices = [...groups]
    if (current.id === 'agy') choices.push({ id: manual, name: '自定义模型 ID…' })
    else if (draft && !selectedGroup) choices.unshift({ id: '', name: '请选择可用模型' })
    options(model, choices, choice)
    custom.value = !selectedGroup && draft ? draft.model : ''
    changeModel(draft?.effort || 'high')
    showAccount()
  }
  provider.onchange = () => {
    if (current) drafts.set(current.id, snapshot())
    switchProvider()
  }
  account.onchange = showAccount
  model.onchange = () => changeModel(effort.value)
  custom.oninput = model.onchange
  effort.onchange = validate
  async function loadCatalog() {
    if (pending) return
    const wanted = current?.id || provider.value || initial.provider
    if (current) drafts.set(current.id, snapshot())
    pending = true
    validate()
    info.textContent = '正在读取本机账号与模型…'
    $('error').textContent = ''
    try {
      const data = await api('managerCatalog')
      if (!active()) return
      const providers = data.providers?.filter((p) => ['agy', 'codex'].includes(p.id))
      if (!providers?.length) throw Error('没有可用的经理工具。')
      managerCatalog = providers
      options(provider, managerCatalog, wanted)
      switchProvider()
    } catch (e) {
      if (active()) {
        info.textContent = '无法刷新账号及模型，请重试。'
        current = null
        login.hidden = true
        error(e)
      }
    } finally {
      pending = false
      if (active()) validate()
    }
  }
  refresh.onclick = loadCatalog
  login.onclick = async () => {
    if (pending || login.hidden || current?.id !== 'agy' || !chosenAccount()) return
    pending = true
    validate()
    $('error').textContent = ''
    try {
      const result = await api('managerLogin', { provider: 'agy', account: account.value })
      if (active())
        info.textContent = result?.already
          ? '此账号已登录。请刷新账号与模型。'
          : '已打开 AGY 登录流程。完成后刷新账号与模型，再保存设置。'
    } catch (e) {
      if (active()) error(e)
    } finally {
      pending = false
      if (active()) validate()
    }
  }
  form.onsubmit = async (e) => {
    e.preventDefault()
    validate()
    if (save.disabled) return
    const config = snapshot()
    pending = true
    validate()
    $('error').textContent = ''
    try {
      const autoTitles = e.target.elements.autoTitles?.checked
      const preferCodex = e.target.elements.preferCodex?.checked
      const fresh = await saveManager({
        approval: e.target.elements.approval.checked,
        manager: config,
        ...(autoTitles !== undefined && { autoTitles }),
        ...(preferCodex !== undefined && { preferCodex }),
      })
      if (active()) modal.close()
      toast(fresh ? '设置已保存' : '设置已保存，正在刷新本机状态…')
    } catch (e) {
      error(e)
      if (active()) $('error').scrollIntoView?.({ block: 'nearest' })
    } finally {
      pending = false
      if (active()) validate()
    }
  }
  await loadCatalog()
  if (preselect && active() && !login.hidden) login.focus()
}
const decisionVersion = (node) => node?.decisionKey || (node?.attention ? node.revision || '' : '')
const reportVersion = (id) => db.outcomes?.find((n) => n.taskId === id)?.deliveryKey || ''
const auditVersion = (t) =>
  [
    t.dispatchIssue?.key,
    t.audit?.key,
    t.audit?.state,
    t.audit?.selection?.model,
    t.audit?.rounds?.length,
    t.stages.at(-1)?.selection?.at,
  ].join('/')
const defaultReviewEndpoint = 'https://api.deepseek.com/chat/completions'
const reviewProtocols = {
  openai: { name: 'OpenAI Chat Completions', suffix: '/chat/completions' },
  responses: { name: 'OpenAI Responses', suffix: '/responses' },
  anthropic: { name: 'Anthropic Messages', suffix: '/messages' },
}
const reviewSuffix = /\/(?:chat\/completions|responses|messages)$/
const reviewSecret = /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|AIza|eyJ)[\w-]{6,}/i
// Show the exact destination before saving. The server revalidates it and
// owns the binding between that destination and the protected credential.
function reviewDestination(value, protocol) {
  const raw = value.trim()
  if (!Object.hasOwn(reviewProtocols, protocol) || value.length > 1024 || reviewSecret.test(raw)) return ''
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\@?#\x00-\x1f\x7f]/.test(raw)) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname)) return ''
    if (url.username || url.password || !/^\/[a-zA-Z0-9._~+/-]*$/.test(url.pathname)) return ''
    const path = url.pathname.replace(/\/+$/, '')
    const suffix = reviewProtocols[protocol].suffix
    const endpoint = url.origin + (reviewSuffix.test(path)
      ? path.replace(reviewSuffix, suffix)
      : path + (path.endsWith('/v1') ? '' : '/v1') + suffix)
    return endpoint.length <= 1024 && !reviewSecret.test(endpoint) ? endpoint : ''
  } catch {
    return ''
  }
}
function reviewDraft() {
  const client = $('reviewClient').value
  const protocol = $('reviewProtocol').value
  const endpoint = reviewDestination($('reviewEndpoint').value, protocol)
  return { client, protocol, endpoint, model: $('reviewModel').value.trim(), enabled: $('enableReview').checked }
}
function sameReviewTarget(draft, provider) {
  return draft.protocol === (provider?.protocol || 'openai') &&
    draft.endpoint === (provider?.endpoint || defaultReviewEndpoint)
}
function reviewClientIssue({client, protocol}) {
  if (!['direct', 'opencode'].includes(client)) return '请选择调用方式。'
  if (client === 'opencode' && protocol !== 'openai')
    return '本机 OpenCode CLI 仅支持 OpenAI Chat Completions，请更换协议或选择直接调用。'
  return ''
}
function reviewTestHint(draft, provider) {
  const issue = reviewClientIssue(draft)
  if (issue) return issue
  if (!provider?.configured) return '请先保存密钥，无需启用普通审查。'
  if (draft.client !== (provider.client || 'direct') || !sameReviewTarget(draft, provider) ||
    draft.model !== (provider.model || 'deepseek-flash') ||
    $('reviewApiKey').value.trim()) return '设置有改动，请先保存再测试。'
  return ''
}
function reviewConfig(id, saved = false) {
  const provider = db.reviewProvider || {}
  const client = provider.client || 'direct'
  const protocol = provider.protocol || 'openai'
  show(
    '独立代码审查',
    '<div class="review-config"><div class="review-intro"><b>普通审查</b>由下方模型独立检查小范围、低风险的代码改动，例如修改按钮文案。复杂或高风险改动（如登录权限、并发控制）交给 Astra 深审。未通过时最多自动返工 3 次。</div>' +
      '<div class="review-target"><label>调用方式<select id="reviewClient">' +
      opt('direct', '直接调用', client) + opt('opencode', '本机 OpenCode CLI', client) +
      '</select></label><label>接口协议<select id="reviewProtocol">' +
      Object.entries(reviewProtocols).map(([value, entry]) => opt(value, entry.name, protocol)).join('') +
      '</select></label>' +
      '<label>接口地址<input id="reviewEndpoint" type="url" spellcheck="false" autocomplete="off" maxlength="1024" placeholder="https://api.deepseek.com"></label></div>' +
      '<div class="sub"><span id="reviewClientHint"></span> HTTPS 基础地址自动补 <code id="reviewSuffix"></code>，已有 /v1 或完整路径不会重复。仅本机回环地址可用 HTTP。</div>' +
      '<div class="review-credentials">' +
      '<label>普通审查模型（填写网关的模型 ID）<input id="reviewModel" spellcheck="false" autocomplete="off" maxlength="160" placeholder="deepseek-flash"></label>' +
      '<label>API 密钥<input id="reviewApiKey" type="password" spellcheck="false" autocomplete="new-password" maxlength="512"></label>' +
      '</div><div class="sub" id="reviewCredentialHint" aria-live="polite"></div>' +
      '<div class="review-enable"><label class="check"><input id="enableReview" type="checkbox">启用普通审查</label>' +
      '<span id="reviewState" class="sub" aria-live="polite"></span></div>' +
      '<div class="sub">启用后，执行会话交付代码时自动送审。关闭后，普通任务暂停在审查环节，Astra 深审不受影响。</div>' +
      '<div class="review-summary"><b>送审地址</b><span>本机直连</span><p id="reviewDestination" aria-live="polite"></p>' +
      '<p class="sub">普通审查会将受管项目（含 VS Code 直发）的任务目标、追加要求、文件名和代码差异发送到此地址。敏感信息可能漏检，调用可能产生费用。</p>' +
      '<div class="review-test"><button type="button" class="linebtn" id="reviewTest" data-a="reviewTest">测试连接</button>' +
      '<span class="sub" id="reviewTestStatus" role="status"></span></div></div>' +
      '<div class="actions task-footer">' +
      (provider.configured ? btn('clearReview', '移除密钥', id, 'danger') : '') +
      '<div class="spacer"></div>' +
      btn('backReview', saved ? (id ? '返回任务' : '返回设置') : '取消', id) +
      btn('saveReview', '<span id="reviewSaveLabel">保存审查设置</span>', id, 'primary') +
      '</div></div>',
    true,
  )
  modal.scrollTop = 0
  const invocation = $('reviewClient')
  const address = $('reviewEndpoint')
  const select = $('reviewProtocol')
  const key = $('reviewApiKey')
  const enabled = $('enableReview')
  address.value = provider.endpoint || defaultReviewEndpoint
  invocation.value = client
  select.value = protocol
  enabled.checked = !!provider.enabled
  $('reviewModel').value = provider.model || 'deepseek-flash'
  key.value = ''
  let cleared = false
  const update = (commit = false) => {
    const draft = reviewDraft()
    const reusable = provider.configured && sameReviewTarget(draft, provider)
    // Editing a URL can pass through many temporary values. Bind a newly
    // typed key to its effective destination and only reset on a real change.
    if (commit && key.value && draft.endpoint !== key.dataset.endpoint) {
      key.value = ''
      cleared = true
    }
    if (!key.value) key.dataset.endpoint = draft.endpoint
    key.disabled = !draft.endpoint
    key.placeholder = reusable ? '留空沿用已保存的密钥' : '请输入此地址的密钥'
    $('reviewClientHint').textContent = draft.client === 'opencode'
      ? '本机 OpenCode CLI 仅支持 OpenAI Chat Completions。'
      : '按网关文档选择协议。DeepSeek 可选 OpenAI Chat Completions。'
    $('reviewSuffix').textContent = '/v1' + (reviewProtocols[draft.protocol]?.suffix || '')
    $('reviewCredentialHint').textContent = cleared
      ? '送审目标已变化，刚输入的密钥已清空。请核对地址后重新输入。'
      : '密钥由 Windows 加密保存在本机。更换接口协议或送审地址须重新输入密钥。'
    $('reviewDestination').textContent = draft.endpoint || '地址无效，请检查协议、路径和凭据。'
    const hint = reviewTestHint(draft, provider)
    let state
    if (!draft.enabled) {
      if (provider.enabled) state = '保存后暂停普通审查。'
      else state = !hint ? '密钥已保存，普通审查未启用。' : '未启用，可以先保存设置。'
    } else if (!reusable && !key.value.trim()) state = '请填写密钥后保存。'
    else if (!provider.enabled || hint) state = '保存后启用本页设置。'
    else state = saved ? '设置已保存，普通审查已启用。' : '已启用普通审查。'
    $('reviewState').textContent = state
    $('reviewSaveLabel').textContent = draft.enabled ? '保存并启用' : provider.enabled ? '保存并停用' : '仅保存设置'
    $('reviewTest').disabled = !!hint || !!$('reviewTest').dataset.pending
    $('reviewTestStatus').textContent = hint || '只发送示例请求，不含项目内容，不改变启用状态。'
    $('reviewTestStatus').dataset.state = reviewClientIssue(draft) ? 'failed' : ''
  }
  address.oninput = () => update(/[@?#\\]/.test(address.value))
  address.onchange = () => update(true)
  select.onchange = () => {
    const { endpoint } = reviewDraft()
    if (endpoint && reviewSuffix.test(address.value.trim().replace(/\/+$/, ''))) address.value = endpoint
    update(true)
  }
  key.oninput = () => {
    cleared = false
    update()
  }
  $('reviewModel').oninput = enabled.onchange = invocation.onchange = () => update()
  update()
}
function selectionLine(v) {
  if (!v) return ''
  const difficulty = { simple: '简单', medium: '常规', hard: '困难', extreme: '极难' }[v.difficulty]
  const strength = { low: '低', medium: '中', high: '高', xhigh: '极高', max: 'max ', ultra: 'ultra ' }[
    v.effort
  ]
  const source =
    v.quota?.source === 'local' ? '本机同账号 · ' : v.quota?.source === 'target' ? '执行环境 · ' : ''
  const quota = [
    ['5 小时', v.quota?.fiveHour],
    ['本周', v.quota?.week],
  ]
    .filter(([, value]) => Number.isFinite(value))
    .map(([name, value]) => name + '剩余 ' + value + '%')
    .join('　')
  return (
    '<div class="selection"><b>' +
    esc([v.model, strength && strength + '推理', difficulty].filter(Boolean).join(' · ')) +
    '</b>' +
    '<div>' +
    esc(v.reason || '') +
    '</div>' +
    (quota ? '<div>派发时 · ' + source + esc(quota) + '</div>' : '') +
    '</div>'
  )
}
function auditPanel(t) {
  if (t.dispatchIssue) return '<div class="notice warn">' + esc(t.dispatchIssue.reason) + '</div>'
  const a = t.audit
  if (!a) return ''
  const heading = {
    working: '交付后独立审查',
    reviewing: '正在独立审查',
    blocked: '独立审查暂停',
    passed: '独立审查通过',
    fixing: '已打回原会话',
    unchanged: '未发现工作区变化',
    outdated: '旧交付已失效',
  }[a.state]
  return (
    '<section class="review-summary"><b>' +
    esc(heading || '独立审查') +
    '</b><span>' +
    esc((a.fileCount != null ? a.fileCount + ' 个文件 · ' : '') + '返工 ' + a.repairs + ' / ' + a.limit) +
    '</span>' +
    (a.reason ? '<p class="warn">' + esc(a.reason) + '</p>' : '') +
    (a.selection ? selectionLine(a.selection) : '') +
    (a.rounds || [])
      .map(
        (r, i) =>
          '<details ' +
          (i === a.rounds.length - 1 ? 'open' : '') +
          '><summary>第 ' +
          (i + 1) +
          ' 轮 · ' +
          (r.verdict === 'pass' ? '通过' : '未通过') +
          ' · ' +
          esc(r.selection?.model) +
          ' · ' +
          esc(r.version.slice(0, 10)) +
          '</summary>' +
          '<p>' +
          esc(r.summary) +
          '</p>' +
          r.findings
            .map(
              (f) =>
                '<p><b>' +
                esc(f.file) +
                (f.line === 0 ? ' · 文件变更' : ' #' + esc(f.line)) +
                '</b><br>' +
                esc(f.issue) +
                '<br>' +
                esc(f.fix) +
                '</p>',
            )
            .join('') +
          '</details>',
      )
      .join('') +
    '</section>'
  )
}
function detail(id, snapshot) {
  const t = task(id)
  if (!t) return
  const node = activeTasks().find((n) => n.taskId === id)
  const report = reportVersion(id)
  const role = t.vscodeDirect
    ? 'VS Code 原会话 · ' + t.historyRef
    : { reviewer: '独立代码审查', consult: '独立军师' }[t.workRole] || '执行会话'
  const draft =
    node?.decisionKey && detailId === id && modal.dataset.questionKey === node.decisionKey
      ? $('decisionText')?.value || ''
      : ''
  const last = t.stages.at(-1)
  const fresh =
    snapshot &&
    last?.id === snapshot.id &&
    last?.at === snapshot.at &&
    !(Date.parse(last?.last) > Date.parse(snapshot.last))
  const fault = (fresh ? snapshot.connectionError : t.connectionError) || t.error
  const stages = t.stages
    .map((stage, i) => {
      const s = fresh && stage === last ? { ...stage, last: snapshot.last, output: snapshot.output } : stage
      return (
        '<details data-stage="true" ' +
        (i === t.stages.length - 1 ? 'open' : '') +
        '><summary>' +
        { plan: '规划会话', work: role, watch: '已有会话' }[s.role] +
        ' · ' +
        esc(toolName(s.tool)) +
        ' · ' +
        esc(node?.terminals.find((c) => c.id === s.id)?.title || s.id?.slice(0, 10) || '创建中') +
        '</summary><div class="sub">' +
        esc(s.id) +
        ' ' +
        (s.last ? ' · 最近查询 ' + clock(s.last) : '') +
        '</div>' +
        selectionLine(s.selection) +
        (s.result
          ? '<p class="info">' + esc(s.result) + '</p>'
          : '<pre data-last="' + esc(s.last || '') + '">' + esc(s.output ||
            (remotePage ? node?.progress || '远程仅显示进展和交付结果。' : '暂未获取到输出')) + '</pre>') +
        (s.id && t.hostId === 'local' ? btn('native', icon('term') + '进入本机终端', s.id) : '') +
        '</details>'
      )
    })
    .join('')
  show(
    id + ' · ' + taskTitle(t),
    '<div class="row">' +
      state(node ? taskState(node) : taskState({ ...t, taskId: id, deliveryKey: report })) +
      '<small>' +
      esc(host(t.hostId).name) +
      ' · ' +
      esc(t.path) +
      '</small></div><div class="info">' +
      esc(t.goal) +
      '</div>' +
      (fault ? '<div class="notice warn">' + esc(fault) + '</div>' : '') +
      auditPanel(t) +
      (node?.decisionKey && !readOnly()
        ? '<div class="decision-note"><label for="decisionText">' +
          esc(node.question) +
          '</label>' +
          '<textarea id="decisionText" rows="2" maxlength="1000" placeholder="仅答复这次提问，保留主对话草稿"></textarea>' +
          btn('answerDecision', '答复原会话 · ' + esc(id), id, 'primary') +
          '</div>'
        : node?.attention === 'decision'
          ? '<div class="decision-note">' + progressHint(node) + '</div>'
          : '') +
      (t.status === 'done'
        ? '<p class="sub">' +
          (t.acceptedAt
            ? '已于 ' + esc(stamp(t.acceptedAt)) + ' 记录验收。'
            : report
              ? '请核对测试证据和审查结果。确认验收只记在本机，不会合并、推送或发布。'
              : '已收到交付报告。验证范围和独立审查结果以实际证据为准。') +
          '</p>'
        : '') +
      stages +
      '<details><summary>调度记录</summary>' +
      t.events.map((v) => '<p class="sub">' + clock(v.at) + '　' + esc(v.text) + '</p>').join('') +
      '</details><div class="actions task-footer">' +
      (!['done', 'stopped'].includes(t.status) ? btn('stop', '停止调度', id, 'danger') : '') +
      (t.held ? btn('release', '解除目录占用', id) : '') +
      '<div class="spacer"></div>' +
      (t.status === 'reviewBlocked' && (t.audit?.code === 'CONFIG' || t.audit?.code === 'PROVIDER')
        ? btn('reviewConfig', '配置普通审查', id)
        : '') +
      (['reviewBlocked', 'dispatchBlocked'].includes(t.status)
        ? btn(
            'retryTask',
            t.status === 'dispatchBlocked'
              ? '重新派发'
              : t.audit.code === 'LIMIT'
                ? '再允许一轮返工'
                : t.audit.code === 'STALE'
                  ? '审查当前版本'
                  : '重试审查',
            id,
            'primary',
          )
        : '') +
      (!node?.decisionKey && !['reviewBlocked', 'dispatchBlocked', 'reviewing'].includes(t.status)
        ? btn('sync', icon('refresh') + '只读更新', id)
        : '') +
      (t.status === 'review' ? btn('approve', '确认并派发', id, 'primary') : '') +
      (report && !t.workRole && !t.audit ? btn('draftReview', '起草独立审查', id) : '') +
      (report ? btn('acceptDelivery', '确认验收', id, 'primary') : '') +
      (t.linked &&
      !t.canFollow &&
      t.status === 'observing' &&
      ['codex', 'opencode', 'antigravity'].includes(t.tool)
        ? btn('allowFollow', '授权追问', id)
        : '') +
      (node?.decisionKey || ['reviewBlocked', 'dispatchBlocked', 'reviewing'].includes(t.status)
        ? ''
        : btn(
            'pin',
            (t.linked && !t.canFollow) || ['error', 'stopped', 'queued'].includes(t.status)
              ? '询问进度'
              : '追问会话',
            id,
            'primary',
          )) +
      '</div>',
    true,
  )
  detailId = id
  modal.dataset.status = t.status
  modal.dataset.planKey = last?.key || ''
  modal.dataset.stageId = last?.id || ''
  modal.dataset.attentionVersion = decisionVersion(node)
  modal.dataset.questionKey = node?.decisionKey || ''
  modal.dataset.deliveryKey = report
  modal.dataset.auditKey = auditVersion(t)
  if (node?.decisionKey && !readOnly()) $('decisionText').value = draft
}
async function session(row) {
  if (!row || !host(row.hostId)) throw Error('会话已失效，请刷新重试。')
  if (remotePage) {
    externalSnapshot = row
    const n = activeTasks().find(n => n.terminals.some(t => t.external && sessionKey(t) === sessionKey(row)))
    return show(sessionTitle(row) || '会话详情',
      '<p class="sub">' + esc([host(row.hostId).name, row.tty, row.historyRef, row.path].filter(Boolean).join(' · ')) +
      '</p><p class="info">' + esc(n?.progress || '暂无已核实的进展。') +
      '</p><div class="notice">原始终端只在本机可见。远程派单会先展示实际目标，待你确认后提交。</div><div class="actions">' +
      (ready(row) ? btn('newHere','在此目录新建任务',sessionKey(row)) : '') +
      (canUseOriginal(row) ? btn('original','向原窗口派单',sessionKey(row)) : '') +
      btn('askTerminal','询问经理',sessionKey(row),'primary') + '</div>')
  }
  currentServer = row.hostId
  const linked = db.tasks.find(
    (t) =>
      host(t.hostId)?.alias === host(row.hostId)?.alias &&
      host(t.hostId)?.kind === host(row.hostId)?.kind &&
      t.status !== 'stopped' &&
      t.stages.some((s) => s.id === row.id),
  )
  if (row.external) {
    externalSnapshot = row
    const source = sourceName(row)
    const stale = row.stale
    const original = canUseOriginal(row)
    const bridgeHelp = original
      ? '已绑定原会话。派发前记录代码基线，交付后独立审查，有问题时交回此终端。'
      : row.source === 'vscode'
        ? row.historyRef
          ? 'VS Code 连接尚未就绪，暂时无法向原窗口派单。'
          : '未绑定会话历史，暂时无法向原窗口派单。'
        : ''
    const previous = row.historyRef
      ? btn(
          'historyRead',
          icon('history') +
            '<span>' +
            esc(
              [row.historyRef, row.historyTitle, formatNumber(row.historyCount) + ' 条消息']
                .filter(Boolean)
                .join(' · '),
            ) +
            '</span>' +
            icon('go'),
          row.historyRef,
          'linebtn prior-thread',
        )
      : ''
    const details = [
      host(row.hostId).name,
      source,
      ttyLabel(row),
      row.tmuxName,
      row.parentAgent && toolName(row.parentAgent) + ' 的子终端',
      row.startedAt && '启动于 ' + date(row.startedAt),
    ]
      .filter(Boolean)
      .join(' · ')
    show(
      (sessionTitle(row) || project(row)) + ' · ' + processName(row),
      '<div class="row">' +
        state(stale ? 'stale' : row.status) +
        '<small>' +
        esc(details) +
        '</small></div>' +
        '<div class="info">' +
        esc(row.path || '未识别工作目录') +
        '</div>' +
        '<div class="row"><input style="flex:1;min-width:0" id="terminalNote" aria-label="终端备注" maxlength="80" placeholder="备注这个终端在做什么，方便下次查找" value="' +
        esc(row.note) +
        '">' +
        btn('note', '保存备注', sessionKey(row)) +
        '</div>' +
        previous +
        '<div class="notice' +
        (stale ? ' warn' : '') +
        '">' +
        (stale
          ? '与服务器的连接中断，当前显示上次发现的终端。'
          : row.source === 'tmux'
            ? '只读快照。请在原终端中操作。'
            : (row.historyRef
                ? '此处显示进程信息和绑定的会话记录，无法读取原终端的滚屏内容。'
                : '仅查看进程和工作目录，无法读取原终端的滚屏内容。') + bridgeHelp) +
        '</div>' +
        (stale
          ? ''
          : '<pre id="live">正在获取终端信息…</pre><div class="actions">' +
            btn('external', icon('refresh') + '刷新', sessionKey(row)) +
            '<div class="spacer"></div>' +
            (ready(row) ? btn('newHere', '在此目录新建任务', sessionKey(row)) : '') +
            (original ? btn('original', '向原窗口派单', sessionKey(row)) : '') +
            btn('askTerminal', '询问经理', sessionKey(row), 'primary') +
            '</div>'),
      true,
    )
    if (stale) return
  } else
    show(
      sessionTitle(row),
      '<div class="sub">' +
        esc(host(row.hostId).name) +
        ' · ' +
        esc(toolName(row.tool)) +
        ' · ' +
        esc(row.path) +
        '</div><pre id="live">正在获取终端快照…</pre><div class="actions">' +
        (row.hostId === 'local' ? btn('native', '进入本机终端', row.id) : '') +
        (linked ? btn('detail', '查看任务', linked.id) : btn('track', '关联为只读任务', row.id, 'primary')) +
        '</div>',
      true,
    )
  const preview = $('live')
  try {
    preview.textContent = (await api('output', { hostId: row.hostId, id: row.id })).text || '暂无终端输出'
    preview.scrollTop = preview.scrollHeight
  } catch (e) {
    preview.textContent = e.message
  }
}
// Side drafts are tab-local. Only completed rounds are persisted, keyed to
// the selected manager reply. Never use the main composer's target or text.
let side = null
const sideDrafts = new Map()
const sideInput = $('sideInput')
function sideControls() {
  if (!side) return
  const blocked = side.loading || !!side.pending
  $('sideSend').disabled = !!blocked || !side.ready || !sideInput.value.trim()
  $('sideSend').innerHTML = side.pending ? spin : icon('up')
  $('sideClear').hidden = remotePage || !side.rounds.length
  $('sideClear').disabled = blocked
  $('sideStatus').hidden = !side.error
  $('sideStatus').innerHTML = side.error
    ? esc(side.error) + btn('sideReload', '重新读取', '', 'reply-link')
    : ''
}
function renderSide(scroll = true) {
  const feed = $('sideStream')
  const { rounds, pending, loading, more } = side
  const earlier = more ? btn('sideEarlier', '查看更早的问答', '', 'reply-link') : ''
  const transcript = rounds
    .map(
      (r) =>
        '<div class="side-question">' +
        esc(r.question) +
        '</div>' +
        '<div class="side-answer"><b>项目经理</b><small>' +
        date(r.at) +
        '</small>' +
        '<div class="talk">' +
        esc(r.answer) +
        '</div></div>',
    )
    .join('')
  const waiting = pending
    ? '<div class="side-question">' +
      esc(pending) +
      '</div><div class="responding">' +
      spin +
      ' 正在回答…</div>'
    : ''
  paint(
    feed,
    earlier + transcript + waiting ||
      (loading
        ? '<div class="sub">正在读取对话…</div>'
        : '<div class="side-empty">可以从这些问题开始</div>' +
          ['这项进展有哪些验证依据？', '目前最大的阻碍是什么？', '哪些事情需要我决定？']
            .map((q) => btn('sideExample', q, q, 'side-suggestion'))
            .join('')),
  )
  if (scroll) feed.scrollTop = feed.scrollHeight
  sideControls()
}
async function loadSide(current, earlier = false) {
  if (current.pending || current.loading) return
  current.loading = true
  current.error = ''
  const feed = $('sideStream')
  const height = feed.scrollHeight
  const top = feed.scrollTop
  if (side === current) renderSide(!earlier)
  try {
    const snapshot = await api('sideRead', {
      id: current.id,
      before: earlier ? current.rounds[0]?.seq : undefined,
    })
    if (earlier) {
      if (snapshot.version !== current.version) throw Error('对话已更新，请重新读取。')
      snapshot.rounds.push(...current.rounds)
    }
    Object.assign(current, snapshot, { ready: true })
  } catch (e) {
    current.error = e.message
    current.ready = false
  } finally {
    current.loading = false
    if (side === current) {
      renderSide(!earlier)
      if (earlier) feed.scrollTop = top + feed.scrollHeight - height
    }
  }
}
async function openSide(id) {
  const source = managerReply(id)
  if (!source) throw Error('这条回复已变化，请刷新。')
  if (!sideDrafts.has(id)) sideDrafts.set(id, { id, draft: '', rounds: [], ready: false })
  side = sideDrafts.get(id)
  $('sideQuote').open = false
  $('sideLabel').textContent =
    '引用回复 · ' + date(source.at) + (source.text.length > 5000 ? ' · 长文节选提问' : '')
  $('sideExcerpt').textContent = quoteLabel(source.text)
  $('sideOriginal').textContent = source.text
  sideInput.value = side.draft
  draw()
  renderSide()
  sideInput.focus({ preventScroll: true })
  if (!side.pending) await loadSide(side)
}
function closeSide() {
  const id = side?.id
  side = null
  draw()
  if (id)
    Array.from($('stream').querySelectorAll?.('[data-a="sideOpen"]') || [])
      .find((button) => button.dataset.id === id)
      ?.focus({ preventScroll: true })
}
sideInput.oninput = () => {
  if (!side) return
  side.draft = sideInput.value
  sideControls()
}
sideInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    $('sideComposer').requestSubmit()
  }
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.isComposing && side && page === 'chat' && !modal.open) closeSide()
})
$('sideComposer').onsubmit = async (event) => {
  event.preventDefault()
  const current = side
  const question = sideInput.value.trim()
  if (!question || !current?.ready || current.pending || current.loading) return
  current.pending = question
  current.draft = current.error = sideInput.value = ''
  renderSide()
  sideInput.focus()
  try {
    const result = await api('sideAsk', { id: current.id, version: current.version, question })
    Object.assign(current, result)
    db.sideCounts ||= {}
    db.sideCounts[current.id] = (db.sideCounts[current.id] || 0) + 1
    draw()
  } catch (e) {
    current.error = e.message
    current.draft = current.draft ? question + '\n' + current.draft : question
    if (side === current) sideInput.value = current.draft
  } finally {
    current.pending = ''
    if (side === current) renderSide()
  }
}
async function act(a, id, b) {
  if (a.startsWith('remote')) return remoteAction(a, id, b)
  if (remotePage && (desktopOnly.has(a) || (readOnly() && controlOnly.has(a)))) return
  if (remotePage && a === 'refreshTasks') return sync()
  if (remotePage && ['reviewConfig', 'backReview', 'saveReview', 'clearReview', 'reviewTest'].includes(a)) return
  if (a === 'reviewConfig') return reviewConfig(id)
  if (a === 'backReview') return id ? detail(id) : settings()
  if (a === 'reviewTest') {
    const button = $('reviewTest')
    const status = $('reviewTestStatus')
    if (!modal.open || !button || button.dataset.pending) return
    const hint = reviewTestHint(reviewDraft(), db.reviewProvider)
    if (hint) throw Error(hint)
    const active = () => modal.open && $('reviewTest') === button
    button.dataset.pending = 'true'
    button.disabled = true
    status.dataset.state = ''
    status.textContent = '正在用已保存的配置测试连接…'
    try {
      const result = await api('reviewTest')
      if (!active() || reviewTestHint(reviewDraft(), db.reviewProvider)) return
      if (!result?.ok || (result.client && result.client !== $('reviewClient').value) ||
          result.protocol !== $('reviewProtocol').value ||
          result.model !== $('reviewModel').value.trim() || !Number.isFinite(result.elapsedMs))
        throw Error('未能确认测试结果，请核对已保存的设置。')
      status.dataset.state = 'ok'
      status.textContent = '连接成功 · ' + result.model + ' · ' + Math.round(result.elapsedMs) + ' ms'
    } catch (e) {
      if (!active() || reviewTestHint(reviewDraft(), db.reviewProvider)) return
      status.dataset.state = 'failed'
      status.textContent = '连接测试失败。' + e.message
    } finally {
      delete button.dataset.pending
      if (active()) button.disabled = !!reviewTestHint(reviewDraft(), db.reviewProvider)
    }
    return
  }
  if (a === 'saveReview' || a === 'clearReview') {
    if (b.disabled) return
    const clear = a === 'clearReview'
    if (clear && !confirm('移除本机保存的审查密钥并暂停普通审查？')) return
    b.disabled = true
    const input = $('reviewApiKey')
    try {
      const draft = reviewDraft()
      if (!clear && reviewClientIssue(draft)) throw Error(reviewClientIssue(draft))
      if (!clear && !draft.endpoint) throw Error('请填写有效的送审地址。')
      if (!clear && !draft.model) throw Error('请填写普通审查模型名。')
      if (!clear && input.value.trim() && draft.endpoint !== input.dataset.endpoint) {
        input.value = ''
        input.dataset.endpoint = draft.endpoint
        throw Error('送审目标已变化。请核对地址后重新输入密钥。')
      }
      if (!clear && !input.value.trim()) {
        if (db.reviewProvider?.configured && !sameReviewTarget(draft, db.reviewProvider))
          throw Error('送审目标已变化。请重新输入此地址的密钥，或先移除旧密钥。')
        if (draft.enabled && !db.reviewProvider?.configured)
          throw Error('启用普通审查需要 API 密钥。也可取消勾选，仅保存设置。')
      }
      const payload = {
        key: clear ? '' : input.value.trim(),
        clear,
        ...(clear ? { enabled: false } : draft),
      }
      input.value = ''
      await api('reviewSettings', payload)
      await sync()
      if (modal.open && $('reviewApiKey') === input) {
        if (!clear && db.reviewProvider?.configured && (!id || !payload.enabled)) reviewConfig(id, true)
        else if (id) detail(id)
        else modal.close()
      }
      toast(clear ? '已移除密钥，普通审查已暂停。' : !payload.enabled
        ? '设置已保存，普通审查未启用。'
        : id ? '已启用普通审查。请核对报告后重试审查。' : '已启用普通审查，可测试连接。')
    } finally {
      b.disabled = false
    }
    return
  }
  if (a === 'retryTask') {
    const t = task(id)
    if (b.disabled || !modal.open || detailId !== id || modal.dataset.auditKey !== auditVersion(t)) return
    const confirmCurrent = ['LIMIT', 'STALE', 'INCOMPLETE', 'UNCHANGED'].includes(t.audit?.code)
    if (
      confirmCurrent &&
      !confirm(
        t.audit.code === 'LIMIT'
          ? '重新审查并在未通过时再允许一次自动返工？'
          : '已核对工作区的变化，确认审查当前版本并在未通过时交回原会话？',
      )
    )
      return
    b.disabled = true
    try {
      await api('retryTask', { id, key: t.dispatchIssue?.key || t.audit?.key, confirmCurrent })
      await sync()
      if (modal.open && detailId === id) detail(id)
    } finally {
      b.disabled = false
    }
    return
  }
  if (a === 'returnProjects') {
    switchPage('chat')
    showReturn()
    draw()
    return
  }
  if (a === 'acceptDelivery') {
    const key = modal.dataset.deliveryKey
    if (b.disabled || !modal.open || detailId !== id || !key || key !== reportVersion(id)) return
    b.disabled = true
    try {
      await api('acceptDelivery', { id, key })
      if (modal.open && detailId === id && modal.dataset.deliveryKey === key) modal.close()
      toast('已记录验收，未执行合并或发布。')
      await sync()
    } finally {
      b.disabled = false
    }
    return
  }
  if (a === 'answerDecision') {
    if (b.disabled || !modal.open || detailId !== id || busy()) return
    const text = $('decisionText').value.trim()
    if (!text) throw Error('请先写下你的答复。')
    const key = modal.dataset.questionKey
    if (!key || key !== activeTasks().find((n) => n.taskId === id)?.decisionKey)
      throw Error('问题已变化，请重新打开详情核对。')
    const input = $('decisionText')
    input.readOnly = b.disabled = true
    let result
    try {
      result = await api('answerDecision', { id, key, text })
    } catch (e) {
      input.readOnly = false
      b.disabled = false
      if (e.cancelled) return toast(e.message)
      // A missing HTTP receipt cannot prove the worker didn't receive it.
      throw Error(e.message + ' 请先核对原会话，不要重复提交。')
    }
    if (modal.open && detailId === id && modal.dataset.questionKey === key) modal.close()
    toast(result.pending ? '答复已提交，等待回执。' : '答复已送达原会话。')
    await sync()
    return
  }
  if (a === 'markRead') {
    checkpoint('read')
    lastFeed = ''
    draw()
    return
  }
  if (a === 'overview') {
    returnRequested = false
    if (!viewingProjects) transcriptScroll = $('stream').scrollTop
    viewingProjects = !viewingProjects
    draw()
    $('stream').scrollTop = viewingProjects ? 0 : Math.min(transcriptScroll, $('stream').scrollHeight)
    return
  }
  if (a === 'replyMain') {
    const source = managerReply(id)
    if (!source) throw Error('这条回复已变化，请刷新。')
    if (
      (workingDirectory || focus || attachment) &&
      !confirm('用这条回复替换当前引用或派单目标？输入的草稿会保留。')
    )
      return
    workingDirectory = null
    focus = ''
    attachment = { action: 'reply', ref: id, title: quoteLabel(source.text) }
    draw()
    field.focus()
    return
  }
  if (a === 'sideOpen') return openSide(id)
  if (a === 'sideClose') return closeSide()
  if (a === 'sideReload' && side) return loadSide(side)
  if (a === 'sideEarlier' && side?.more) return loadSide(side, true)
  if (a === 'sideExample' && side) {
    if (!sideInput.value.trim()) {
      sideInput.value = id
      sideInput.oninput()
    }
    sideInput.focus()
    return
  }
  if (a === 'sideClear' && side) {
    const current = side
    if (current.pending || current.loading || !confirm('清空这条回复的侧边对话？主对话和其他侧聊会保留。'))
      return
    current.loading = true
    sideControls()
    try {
      const result = await api('sideClear', { id: current.id, version: current.version })
      Object.assign(current, result, { error: '', ready: true })
      if (db.sideCounts) delete db.sideCounts[current.id]
      draw()
    } finally {
      current.loading = false
      if (current === side) renderSide()
    }
    return
  }
  if (a === 'refreshTasks') {
    if (refreshing) return
    refreshing = true
    b.disabled = true
    try {
      const res = await api('refreshTasks')
      await sync()
      toast(
        res.errors
          ? '已更新，' + res.errors + ' 个环境暂时无法连接'
          : '任务已更新 · ' + activeTasks().length + ' 个任务',
      )
    } finally {
      refreshing = false
      b.disabled = false
    }
  }
  if (a === 'foldTask') {
    const n = activeTasks().find((n) => n.id === id)
    if (!n) return
    const key = viewKey(n)
    if (folded.has(key)) folded.delete(key)
    else folded.add(key)
    rememberView()
    drawTree()
  }
  if (a === 'foldAll') {
    const keys = activeTasks()
      .filter((n) => n.terminals.length)
      .map(viewKey)
    const close = keys.some((k) => !folded.has(k))
    for (const key of keys) close ? folded.add(key) : folded.delete(key)
    rememberView()
    drawTree()
  }
  if (a === 'attention') {
    switchPage('tasks')
    $('scope').value = filter = 'attention'
    renderRows()
    $('list').scrollTop = 0
  }
  if (a === 'renameTask') {
    if (db.naming?.pending) return toast('Codex 正在整理名称，请稍后再试。')
    if (!confirm('用 Codex 额度重新概括任务并翻译关联会话名？手动设置的名称会保留。')) return
    await api('renameTask', { id })
    if (modal.open) modal.close()
    await sync()
  }
  if (a === 'moreSessions') {
    moreSessions = !moreSessions
    draw()
  }
  if (a === 'organize') organize(id)
  if (a === 'groupInfo') {
    const node = activeTasks().find((n) => n.id === id)
    if (!node) throw Error('该组已没有在线终端。')
    show('关联终端', block(node), true)
  }
  if (a === 'askGroup') {
    const node = activeTasks().find((n) => n.id === id)
    const refs = uniq(node?.terminals.map((t) => t.historyRef) || [])
    if (!refs.length || refs.length > 10) throw Error('会话已变化，请刷新。')
    if (field.value.trim() && !confirm('将替换当前未发送的消息，继续吗？')) return
    focus = ''
    attachment = null
    workingDirectory = null
    if (modal.open) modal.close()
    field.value = '汇总 ' + refs.join('、') + ' 的任务进展，分别列出已完成的工作、阻塞和下一步。'
    switchPage('chat')
    field.focus()
  }
  if (a === 'saveGroup' || a === 'ungroup') {
    b.disabled = true
    try {
      if (a === 'saveGroup') {
        const options = [...modal.querySelectorAll('input[name="groupMember"]')]
        const members = options.filter((i) => i.checked).map((i) => i.value)
        if (!members.length) throw Error('请选择至少一个终端。')
        await api('taskGroupSave', {
          id,
          title: $('groupTitle').value.trim(),
          members,
          visible: options.map((i) => i.value),
        })
      } else await api('taskGroupRemove', { id })
      modal.close()
      await sync()
      toast(a === 'saveGroup' ? '任务已保存' : '已解除分组，终端和历史均保留')
    } finally {
      b.disabled = false
    }
  }
  if (a === 'menu') document.body.classList.toggle('sidebar')
  if (a === 'close') modal.close()
  if (a === 'page') switchPage(id)
  if (a === 'native') window.top.location.href = id ? '/s/' + encodeURIComponent(id) : '/#fleet'
  if (a === 'add' || a === 'host') await editHost(id)
  if (a === 'switchAccount') await switchAccount()
  if (a === 'settings') await settings()
  if (a === 'quotas') {
    quotasOpen = !!side || !quotasOpen
    side = null
    if (quotasOpen && compactInspector?.matches) activity = false
    draw()
    if (quotasOpen) {
      $('inspector').scrollTop = 0
      $('quotas').querySelector('[data-a="quotaRefresh"]')?.focus({ preventScroll: true })
    } else $('right').querySelector('[data-a="quotas"]')?.focus({ preventScroll: true })
  }
  if (a === 'quotaRefresh') await refreshQuotas()
  if (a === 'quotaLogin' && ['default', 'alternate'].includes(id)) await settings(id)
  if (a === 'quotaGroups') {
    if (expandedQuotas.has(id)) expandedQuotas.delete(id)
    else expandedQuotas.add(id)
    drawQuotas()
  }
  if (a === 'activity') {
    activity = !!side || !activity
    side = null
    if (activity && compactInspector?.matches) quotasOpen = false
    draw()
    $('inspector').scrollTop = activity ? $('activity').offsetTop : 0
  }
  if (a === 'reload') await reload()
  if (a === 'syncHistory') {
    if (db.history?.running?.length) return toast('历史正在同步。')
    b.disabled = true
    try {
      await api('historySync')
      toast('已开始同步各环境的会话历史。')
      await sync()
    } finally {
      b.disabled = false
    }
  }
  if (a === 'historyRead') openReader(id)
  if (a === 'historyAsk' || a === 'handoffCodex' || a === 'handoffAgy') prepareHistory(a, id)
  if (a === 'readerEarlier' || a === 'readerRetry') await readArchive(reader, a === 'readerEarlier')
  if (a === 'clearReader') {
    $('readerQuery').value = ''
    reader.q = ''
    await readArchive(reader)
  }
  if (a === 'resetHistory') {
    Object.assign(archive, { q: '', origin: '', tool: '', show: 'all', deep: false, offset: 0 })
    switchPage('history')
  }
  if (a === 'historyNext' || a === 'historyPrev' || a === 'historyRetry') {
    $('list').scrollTop = 0
    await loadArchive(
      archive.offset + (a === 'historyPrev' ? -archive.limit : a === 'historyNext' ? archive.limit : 0),
    )
  }
  if (a === 'unlock') location.reload()
  if (
    a === 'shutdown' &&
    confirm('退出后将暂停巡检与自动交接，已经启动的远程任务会继续运行。确定退出本机服务？')
  ) {
    await api('shutdown')
    location.replace('about:blank')
    return
  }
  if (a === 'example') {
    if (field.value.trim() && !confirm('将替换当前未发送的消息，继续吗？')) return
    focus = ''
    workingDirectory = null
    attachment = null
    field.value =
      id === 'terminals'
        ? '汇总当前任务和各个会话的进展，哪些已经完成，哪些需要我处理？'
        : id === 'status'
          ? '现在哪些任务需要我处理？'
          : '先制定独立规划，再交给新的会话执行。任务目标是'
    draw()
    field.focus()
  }
  if (a === 'detail') detail(id)
  if (a === 'session') await session(sessionRows.find((t) => sessionKey(t) === id))
  if (a === 'external') await session(terminal(id))
  if (a === 'note') {
    const row = terminal(id)
    if (!row) throw Error('终端已关闭')
    await api('terminalNote', { hostId: row.hostId, id: row.id, note: $('terminalNote').value })
    await sync()
    toast('终端备注已更新')
    modal.close()
  }
  if (a === 'askTerminal' || a === 'newHere' || a === 'original') {
    const row = terminal(id)
    if (!row || !host(row.hostId) || row.stale) throw Error('终端已关闭或暂时无法连接，请刷新重试。')
    if (
      !externalSnapshot ||
      sessionKey(externalSnapshot) !== id ||
      row.path !== externalSnapshot.path ||
      row.pid !== externalSnapshot.pid ||
      row.historyRef !== externalSnapshot.historyRef
    )
      throw Error('终端的进程或目录已变化，请先刷新终端信息。')
    const creating = a === 'newHere'
    const original = a === 'original'
    if (original && !canUseOriginal(row))
      throw Error('请确认原窗口仍在运行，会话历史已绑定，且 VS Code 客户端已连接。')
    if (creating && !ready(row)) throw Error('无法确认当前工作目录。')
    if (!creating && !original && field.value.trim() && !confirm('将替换当前未发送的消息，继续吗？')) return
    const collision = terminals().some(
      (other) => other !== row && other.hostId === row.hostId && other.tty === row.tty,
    )
    workingDirectory = creating ? { key: id, path: row.path, hostId: row.hostId } : null
    attachment =
      !creating && row.historyRef
        ? {
            ref: row.historyRef,
            title: sessionTitle(row) || project(row),
            key: id,
            pid: row.pid,
            hostId: row.hostId,
            tool: row.tool,
            action: original ? 'original' : 'ask',
          }
        : null
    focus = ''
    field.value =
      creating || original
        ? field.value
        : '查看 ' +
          host(row.hostId).name +
          ' ' +
          row.tty +
          (collision ? '（PID ' + row.pid + '）' : '') +
          ' 的进展'
    modal.close()
    activity = false
    switchPage('chat')
    field.focus()
  }
  if (a === 'track') {
    const t = await api('track', { hostId: currentServer, id })
    await sync()
    detail(t.id)
  }
  if (a === 'remove' && confirm('仅移除此环境的本地配置，保留服务器和会话。继续吗？')) {
    await api('hostRemove', { id })
    modal.close()
    await sync()
    if (page === 'term') switchPage('term')
  }
  if (a === 'pin' || a === 'draftReview') {
    if (a === 'draftReview' && (!reportVersion(id) || modal.dataset.deliveryKey !== reportVersion(id))) return
    if (field.value.trim() && !confirm('将替换当前未发送的消息，继续吗？')) return
    workingDirectory = null
    attachment = null
    focus = id
    reviewKey = a === 'draftReview' ? modal.dataset.deliveryKey : ''
    modal.close()
    switchPage('chat')
    field.value =
      a === 'draftReview'
        ? id + ' 另开一个 Codex 代码审查会话，核对本次交付的实际差异、验收条件和测试缺口。'
        : (task(id).linked && !task(id).canFollow) || ['error', 'stopped', 'queued'].includes(task(id).status)
          ? '查看 ' + id + ' 的进度'
          : '追问 ' + id + '，'
    field.oninput()
    field.focus()
  }
  if (a === 'unpin') {
    workingDirectory = null
    attachment = null
    focus = ''
    draw()
  }
  if (['approve', 'stop', 'release', 'sync', 'allowFollow'].includes(a)) {
    if (
      a === 'allowFollow' &&
      !confirm('确认允许项目经理将你后续的追问发送到此会话？该工具可能根据追问修改项目。')
    )
      return
    if (a === 'stop' && !confirm('停止后续调度，已启动的远端进程仍会继续。确认吗？')) return
    const checkedTerminal = a === 'release' && task(id)?.vscodeDirect
    if (a === 'release' && !confirm(checkedTerminal
      ? '请核对原 VS Code 终端，确认没有任务继续写入，也没有未提交的文字。解除后允许该终端接收新派单，目录排队任务可以启动。不会重发原消息。'
      : '请先核对原会话已结束。解除后，该目录的排队任务可以启动。')) return
    b.disabled = true
    const caption = b.innerHTML
    b.innerHTML = spin
    try {
      const snapshot = await api(a, {
        id,
        ...(a === 'approve' && { planKey: modal.dataset.planKey }),
        ...(checkedTerminal && { checkedTerminal: true }),
      })
      await sync()
      if (modal.open && detailId === id) detail(id, a === 'sync' ? snapshot : undefined)
    } finally {
      b.innerHTML = caption
      b.disabled = false
    }
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-a]')
  if (b) act(b.dataset.a, b.dataset.id || '', b).catch(error)
})
field.oninput = () => {
  field.style.height = 'auto'
  field.style.height = field.scrollHeight + 'px'
  sendState()
}
field.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing && !e.shiftKey) {
    e.preventDefault()
    $('composer').requestSubmit()
  }
})
$('composer').onsubmit = async (e) => {
  e.preventDefault()
  const text = field.value.trim()
  if (!text || busy() || !terminalRequestValid()) return
  returnRequested = false
  const p = { text }
  if (focus) p.taskId = focus
  if (focus && reviewKey) {
    if (reviewKey !== reportVersion(focus)) return toast('交付已变化，请从最新报告重新起草审查。')
    p.reviewKey = reviewKey
  }
  const attached = attachment
  const replyTo = attached?.action === 'reply' ? attached.ref : undefined
  if (replyTo && text.length > 2000) return toast('引用追问最多 2000 字，请缩短问题。')
  viewingProjects = false
  if (attached && !replyTo) {
    p.historyRef = attached.ref
    p.historyAction = attached.action
    if (attached.action === 'handoff') p.tool = attached.tool
    if (attached.action === 'original') {
      const row = terminal(attached.key)
      p.hostId = row.hostId
      p.tool = row.tool
      p.originalTerminal = row.id
      p.originalPid = attached.pid
    }
  }
  const directory = workingDirectory
  if (directory) {
    p.hostId = directory.hostId
    p.terminalId = terminal(directory.key).id
    p.terminalPath = directory.path
  }
  workingDirectory = null
  attachment = null
  field.value = ''
  field.style.height = ''
  localBusy = true
  focus = ''
  pendingMessage = { text, at: Date.now(), index: db.messages.length, replyTo }
  draw()
  try {
    if (replyTo) await api('askReply', { id: replyTo, question: text })
    else await api('send', p)
    await sync().catch(() => toast('消息已提交，暂时无法更新进展。请不要重复发送。'))
  } catch (e) {
    if (!field.value && !workingDirectory && !focus && !attachment) {
      field.value = text
      workingDirectory = directory
      attachment = attached
      focus = p.taskId || ''
      reviewKey = p.reviewKey || ''
    }
    error(e)
  } finally {
    localBusy = false
    pendingMessage = null
    draw()
    if (page === 'chat' && !modal.open && !side) field.focus()
  }
}
async function boot() {
  if (remotePage) document.body.classList.add('remote-page')
  const key = new URLSearchParams(location.hash.slice(1)).get('key')
  if (key && !remotePage) {
    history.replaceState({}, '', location.pathname)
    await api('auth', { key })
  }
  returnRequested = true
  await sync()
  const onReturn = () => resumeOverview().catch(() => toast('暂时无法更新进展，正在重试…'))
  // Visible windows can lose focus to another monitor, the address bar
  // or a native dialog. Only page lifecycle events mean the user left.
  document.addEventListener('visibilitychange', () => (document.hidden ? leave() : onReturn()))
  window.addEventListener('pagehide', leave)
  window.addEventListener('pageshow', onReturn)
  let polling = false
  setInterval(async () => {
    if (document.hidden || (remotePage && polling)) return
    polling = true
    try {
      await sync(true)
    } catch (e) {
      if (!modal.open) toast('未连接到本机服务，正在重试…')
    } finally {
      polling = false
    }
  }, remotePage ? 6500 : 3400)
}
boot().catch((e) => {
  if (!modal.open) toast(e.message)
})
