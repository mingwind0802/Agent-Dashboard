'use strict'
const { randomBytes } = require('node:crypto')
const { stripVTControlCharacters } = require('node:util')
const protocol = 4
const maxTextLength = 2000
const id = () => randomBytes(16).toString('hex')
const aliasRx = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,180}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const tools = ['codex', 'antigravity', 'opencode']
const safeLabel =
  /^(?:bash|zsh|sh|fish|dash|cmd|powershell|pwsh|agy|antigravity|codex|opencode)(?:\.exe)?$/i
function conversation(raw, tool) {
  if (typeof raw !== 'string' || !tools.includes(tool)) return ''
  if (tool === 'opencode' && /^ses_[a-z0-9]{6,90}$/i.test(raw)) return raw
  return uuid.test(raw) ? raw.toLowerCase() : ''
}
function authority(uri) {
  if (!uri) return ''
  if (uri.scheme === 'file') return 'local'
  if (uri.scheme !== 'vscode-remote') return ''
  try {
    const value = decodeURIComponent(uri.authority)
    if (/^wsl\+Ubuntu$/i.test(value)) return 'Ubuntu'
    if (!value.startsWith('ssh-remote+')) return ''
    let name = value.slice('ssh-remote+'.length)
    if (/^7b(?:[0-9a-f]{2})+7d$/i.test(name) && name.length <= 4096) {
      name = JSON.parse(Buffer.from(name, 'hex').toString('utf8')).hostName
    }
    return typeof name === 'string' && aliasRx.test(name) ? name : ''
  } catch {
    return ''
  }
}
function environment(vscode) {
  if (!vscode.workspace.isTrusted) return
  const remote = vscode.env.remoteName
  if (!remote)
    return {
      alias: 'local',
      hostKind: 'windows',
      workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    }
  if (!['ssh-remote', 'wsl'].includes(remote)) return
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri)
  const source = folders.length ? folders : [vscode.workspace.workspaceFile].filter(Boolean)
  const names = [...new Set(source.map(authority))]
  if (names.length !== 1 || !names[0] || names[0] === 'local') return
  if (remote === 'wsl' && names[0] !== 'Ubuntu') return
  return { alias: names[0], hostKind: remote === 'wsl' ? 'wsl' : 'ssh', workspace: folders[0]?.path }
}

// Parse only direct launches of known programs. Never retain the command,
// its arguments, environment, history or the terminal's arbitrary title.
function invocation(command) {
  if (!command?.isTrusted || command.confidence !== 2 || typeof command.value !== 'string') return
  const line = command.value.trim()
  if (line.length > 4096 || /[\\\r\n\x00-\x1f\x7f;&|<>$\x60]/.test(line)) return
  const match = /^(?:\/[a-z0-9_./~-]+\/)?(agy|codex|opencode)(?:\.exe)?(?:\s+(.*))?$/i.exec(line)
  if (!match) return
  const tool = match[1].toLowerCase() === 'agy' ? 'antigravity' : match[1].toLowerCase()
  // The user-managed agy launcher uses a leading -a for its second profile.
  const raw = match[2] || ''
  const args = tool==='antigravity'?raw.replace(/^-a(?:\s+|$)/,''):raw
  const patterns = {
    codex: /^resume\s+([a-f0-9-]{36})$/i,
    antigravity: /^(?:-r|--resume|--conversation)(?:=|\s+)([a-f0-9-]{36})$/i,
    opencode: /^(?:-s|--session)(?:=|\s+)(ses_[a-z0-9]{6,90})$/i,
  }
  const conversationId = conversation(patterns[tool].exec(args)?.[1], tool)
  if (conversationId) return { tool, conversationId, resumed: true }
  // Do not read output of login, exec, plugins, MCP or other subcommands.
  if (!args || /^(?:--continue|-c)$/.test(args)) return { tool }
}
function evidence(chunk, tool) {
  // A conservative hint for the index. It never authorizes immediate sending.
  if (typeof chunk !== 'string' || chunk.length > 65536) return ''
  for (const line of stripVTControlCharacters(chunk).split(/[\r\n]/)) {
    const m = /^\s*(?:Conversation ID|Session ID|会话编号|会话 ID)\s*[:：]\s*([a-z0-9_-]{8,100})\s*$/i.exec(
      line,
    )
    if (m) return conversation(m[1], tool)
  }
  return ''
}
// Text is untrusted even when it came through a signed transport.
// Allow everyday prose, relative paths and common punctuation. Never inject
// terminal controls, shell metacharacters, multiline commands or key chords.
function safeText(value) {
  if (
    typeof value !== 'string' ||
    value.length > 4000 ||
    !/^[\p{L}\p{N}\p{M} \u3000\r\n\t，。！？、：；（）《》【】“”‘’…—·.,_:/%+-]+$/u.test(value)
  )
    return ''
  const line = value.trim().replace(/[\r\n\t]+/g, ' ')
  return line && line.length <= maxTextLength ? line : ''
}
const pid = (n) => Number.isSafeInteger(n) && n > 0
const automatic = (data) =>
  data?.verified === true &&
  ((data.tool === 'codex' && data.binding === 'codex-rollout') ||
    (data.tool === 'antigravity' && data.binding === 'agy-presence')) &&
  !!conversation(data.conversationId, data.tool) &&
  /^H[1-9]\d*$/.test(data.historyRef)
const fields = [
  'protocol',
  'windowId',
  'alias',
  'hostKind',
  'terminalId',
  'leaderPid',
  'activePid',
  'tool',
  'conversationId',
  'historyRef',
  'binding',
  'verified',
]
const sameTarget = (target, job) => !!target && !!job && fields.every((k) => target[k] === job[k])
function matches(row, target, job) {
  return !!(
    row &&
    !row.closed &&
    !row.blocked &&
    !row.conflict &&
    automatic(target) &&
    sameTarget(target, job) &&
    job.protocol === protocol &&
    safeText(job.text) &&
    safeText(job.text) === job.text &&
    pid(job.activePid) &&
    pid(job.leaderPid) &&
    job.terminalId === row.terminalId &&
    row.leaderPid === job.leaderPid &&
    row.activePid === job.activePid &&
    (!row.tool || row.tool === job.tool) &&
    (!row.conversationId || row.conversationId === job.conversationId)
  )
}
function terminalInfo(row, active, workspace) {
  const item = {
    terminalId: row.terminalId,
    leaderPid: row.leaderPid,
    active: !!active,
    executing: !!row.execution,
    blocked: !!row.blocked,
  }
  const name = row.term.name
  if (typeof name === 'string' && safeLabel.test(name)) item.title = name
  if (row.tool && !row.blocked) item.tool = row.tool
  if (row.conversationId && !row.conflict && !row.blocked) item.conversationId = row.conversationId
  if (typeof workspace === 'string' && workspace.length <= 1024) item.workspace = workspace
  return item
}
module.exports = {
  id,
  protocol,
  maxTextLength,
  tools,
  pid,
  authority,
  environment,
  conversation,
  invocation,
  evidence,
  safeText,
  matches,
  sameTarget,
  terminalInfo,
}
