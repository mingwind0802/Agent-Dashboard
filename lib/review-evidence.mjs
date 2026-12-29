import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { redact } from './history.mjs'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const marker = '__AD_REVIEW__'
const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const reasons = {
  target: '无法核实审查目标的主机或项目目录。',
  baseline: '变更基线缺失或与当前项目不符，无法可靠审查。',
  history: '仓库分支、历史或工作区身份已变化，请重新核对基线。',
  index: '暂存区和工作区存在不同版本或未解决的冲突，无法确认审查范围。',
  dirty: '已有未提交文件或非 Git 文件被改写，缺少可复原的旧版本，无法隔离本次变更。',
  path: '涉及敏感路径、链接或特殊文件，未生成外发差异。',
  private: '变更中可能含有凭据或私密信息，未发送审查。',
  size: '审查范围过大，无法提供完整差异，请缩小范围。',
  binary: '变更包含二进制、非 UTF-8 或不可安全展示的内容，无法完整审查。',
  race: '采集期间项目发生了变化，请等待写入结束后重试。',
  read: '未能完整读取变更，请核对项目访问权限、Python 3 与 Git 环境。',
}
function fail(code) {
  const reason = typeof code === 'string' && Object.hasOwn(reasons, code) ? reasons[code] : reasons.read
  throw Object.assign(new Error(reason), { code: 'EVIDENCE' })
}

// Match the fixed Python reader transport in inventory.mjs. Neither the
// project path nor any revision or file data may be interpreted by a shell.
function command(host) {
  if (host?.kind === 'wsl' && host.alias === 'Ubuntu')
    return [win32.join(system, 'wsl.exe'), ['-d', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-']]
  if (
    host?.kind !== 'ssh' ||
    typeof host.alias !== 'string' ||
    host.alias.length > 255 ||
    !/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(host.alias)
  )
    fail('target')
  return [
    win32.join(system, 'OpenSSH', 'ssh.exe'),
    [
      '-T',
      '-a',
      '-x',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=9',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RemoteCommand=none',
      '--',
      host.alias,
      'exec python3 -I -S -',
    ],
  ]
}

function run(file, argv, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      argv,
      {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        maxBuffer: 1024 * 1024,
        timeout: 30000,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function snapshot(host, path, baseline, execute) {
  const [exe, argv] = command(host)
  if (
    typeof path !== 'string' ||
    path.length > 4096 ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.split('/').includes('..') ||
    /[\x00-\x1f\x7f]/.test(path)
  )
    fail('target')
  path = posix.normalize(path).replace(/\/$/, '')
  if (!path) fail('target')
  const scope = hash([host.kind, host.alias, path])
  if (baseline !== null) {
    if (!baseline || baseline.scope !== scope) fail('baseline')
    const { fingerprint, ...contents } = baseline
    if (fingerprint !== hash(contents)) fail('baseline')
  }
  let result
  try {
    const source = await readFile(new URL('./review_evidence.py', import.meta.url), 'utf8')
    const payload = Buffer.from(JSON.stringify({ path, baseline })).toString('base64')
    const stdout = await execute(exe, argv, source + '\nmain("' + payload + '")\n')
    const lines = stdout
      .trimEnd()
      .split(/\r?\n/)
      .filter((line) => line.startsWith(marker))
    if (lines.length !== 1) fail('read')
    result = JSON.parse(lines[0].slice(marker.length))
  } catch {
    fail('read')
  }
  if (result?.error) fail(result.error)
  if (
    !result ||
    !['git', 'directory'].includes(result.kind) ||
    !/^[0-9a-f]{64}$/.test(result.identity) ||
    !(result.kind === 'directory' ? result.head === '' : /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(result.head))
  )
    fail('read')
  return { result, scope }
}

export async function captureBaseline(host, path, execute = run) {
  const { result, scope } = await snapshot(host, path, null, execute)
  const { kind, head, identity, existing } = result
  if (
    !Array.isArray(existing) ||
    existing.length > 2048 ||
    existing.some(
      (record) =>
        !Array.isArray(record) ||
        record.length !== 3 ||
        !/^[0-9a-f]{64}$/.test(record[0]) ||
        !/^[0-9a-f]{64}$/.test(record[1]) ||
        !Number.isSafeInteger(record[2]),
    )
  )
    fail('read')
  const baseline = { scope, kind, head, identity, existing }
  return { ...baseline, fingerprint: hash(baseline) }
}

// Inspect the complete outbound patch, including removed lines, filenames
// and context. Reject it as a unit; never truncate or send a redacted patch.
const protectedPath =
  /(?:^|\/)(?:\.env(?:[.\-_][^/]*)?|\.ssh|\.aws|\.kube|\.gnupg|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.docker|\.codex|\.gemini|\.config|\.vscode|\.idea|id_(?:rsa|ed25519|ecdsa)[^/]*|[^/]*(?:credentials?|secrets?|private[-_]?key|api[-_]?keys?|passwords?|auth[-_]?tokens?)[^/]*|data|logs?|[^/]*\.(?:p12|pfx|pem|key|crt|cer|jks|keystore|sqlite[0-9]*|db|log|kdbx|ovpn))(?:\/|$)/i

function inspect(text) {
  if (typeof text !== 'string') fail('read')
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ufffd]/u.test(text)) fail('binary')
  if (
    redact(text) !== text ||
    /-----BEGIN [^-]*PRIVATE KEY-----|LS0tLS1CRUdJTi|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\b(?:sk-|gh[pousr]_|xox[baprs]-|github_pat_|glpat-|AIza)[\w-]{6,}/i.test(
      text,
    ) ||
    /(?:password|passwd|passphrase|secret|api[_-]?key|token|authorization|cookie|access[_-]?key|密码|密钥|令牌)["']?\s*[:=：]\s*\S/i.test(
      text,
    ) ||
    /\b(?:Basic|Bearer)\s+\S+|\w+:\/\/[^\s/@]+:[^\s/@]*@|(?:^[+-]?|\s)ssh-(?:rsa|ed25519)\s+/im.test(text)
  )
    fail('private')
  // Standalone commit IDs and checksums are common evidence, as are long
  // source paths. Credential assignments above always take precedence.
  for (const [value] of text.matchAll(/[A-Za-z0-9_+-]{32,}={0,2}/g)) {
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)) continue
    if (/[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value)) fail('private')
  }
}

export function assertReviewSafe(text, files = []) {
  if (!Array.isArray(files)) fail('read')
  for (const name of files) {
    if (
      typeof name !== 'string' ||
      !name ||
      name.startsWith('/') ||
      name.includes('\\') ||
      name.split('/').some((part) => !part || part === '..' || part === '.' || part === '.git') ||
      /[\r\n\t]/.test(name) ||
      protectedPath.test(name)
    )
      fail('path')
    inspect(name)
  }
  inspect(text)
}

export async function collectEvidence(host, path, baseline, execute = run) {
  if (!baseline) fail('baseline')
  const { result } = await snapshot(host, path, baseline, execute)
  const { kind, identity, head, diff, files } = result
  if (kind !== baseline.kind || identity !== baseline.identity) fail('history')
  if (
    typeof diff !== 'string' ||
    !Array.isArray(files) ||
    !!files.length !== !!diff ||
    new Set(files).size !== files.length
  )
    fail('read')
  if (files.length > 40 || Buffer.byteLength(diff) > 65536) fail('size')
  assertReviewSafe(diff, files)
  const headers = diff.split('\n').filter((line) => line.startsWith('diff --git '))
  if (
    headers.length !== files.length ||
    files.some((name, index) => headers[index] !== 'diff --git a/' + name + ' b/' + name)
  )
    fail('read')
  const version = hash([baseline.fingerprint, head, diff, files])
  return { version, diff, files, head, baseHead: baseline.head }
}
