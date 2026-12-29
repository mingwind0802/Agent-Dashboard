import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'

import { agyCommand } from './neon.mjs'
import { remoteAgyUsage } from './deck.mjs'

const run = promisify(execFile)
export const validName = (s) => typeof s === 'string' && /^[\w][\w.+-]{0,63}$/.test(s)
const shortName = (raw) =>
  stripVTControlCharacters(raw).match(/(?:^|\n)\s*Signed in as\s+([\w.+-]{1,64})(?=@|[\s(]|$)/i)?.[1]
const unavailable = { status: 'unavailable', remaining: null, resetAt: null }
function value(buckets, window) {
  const matches = buckets.filter((b) => b?.window === window)
  const b = matches.length === 1 ? matches[0] : null
  const pct = b?.remaining_fraction
  if (!Number.isFinite(pct) || pct < 0 || pct > 1) return { remaining: null, resetAt: null }
  const reset = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN
  return {
    remaining: Math.round(pct * 10000) / 100,
    resetAt: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
  }
}
export function parseAgyUsage(raw) {
  let data
  try {
    data = JSON.parse(raw.trim())
  } catch {
    return []
  }
  if (
    data.status !== 'SUCCESS' ||
    data.command?.name !== 'usage' ||
    !Array.isArray(data.command.data?.groups)
  )
    return []
  const result = []
  for (const item of data.command.data.groups.slice(0, 10)) {
    if (!Array.isArray(item?.buckets)) continue
    const name = /^Gemini\b/i.test(item.name)
      ? 'Gemini'
      : /^Claude and GPT\b/i.test(item.name)
        ? 'Claude / GPT'
        : /^Claude\b/i.test(item.name)
          ? 'Claude'
          : /^GPT\b/i.test(item.name)
            ? 'GPT'
            : '其他模型'
    const short = value(item.buckets, '5h'),
      week = value(item.buckets, 'weekly')
    if (short.remaining === null && week.remaining === null) continue
    result.push({ name, ...short, weeklyRemaining: week.remaining, weeklyResetAt: week.resetAt })
  }
  return result
}
export function agyGroup(groups, model) {
  const match = /^(?:claude|gpt|o[134])\b/i.test(model) ? /Claude|GPT/ : /Gemini/
  return groups.find((g) => match.test(g.name)) || null
}
export async function query({ home, account, host }, op) {
  const args = ['--no-server', ...(op === 'login' ? ['login', '--status'] : ['usage', '--json'])]
  const [exe, argv] = host ? remoteAgyUsage(host, account, op) : agyCommand(home, account, args)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { stdout, stderr } = await run(exe, argv, {
        cwd: home,
        timeout: 13000,
        windowsHide: true,
        shell: false,
        maxBuffer: 160 * 1024,
      })
      if (op === 'login') {
        const name = shortName(stdout + '\n' + stderr)
        return validName(name) ? { status: 'ok', name } : unavailable
      }
      const groups = parseAgyUsage(stdout)
      if (groups.length) return { status: 'ok', groups }
    } catch (e) {
      const error = String(e.stdout || '') + ' ' + String(e.stderr || '')
      if (/not signed in|not logged in|not authenticated|please log in/i.test(error))
        return { status: 'signed_out' }
      if (e.code === 'ENOENT' || e.code === 127 || e.code === 255) break
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 550 * (attempt + 1)))
  }
  return unavailable
}
export async function agyIdentity(home, account, read = query) {
  return await read({ home, account }, 'login')
}

// Account roles can be reversed on the server. Check the remote identity
// independently and never use a fallback for an unrecognised login.
export async function readAgyQuota(
  { home, account, expected, remote, remoteAccount, identity, verify },
  read = query,
) {
  const opts = { home, account }
  const login = identity || (await agyIdentity(home, account, read))
  const signedIn = login.status === 'ok' && validName(login.name)
  const name = signedIn ? login.name : expected
  const base = { name, localSignedIn: signedIn ? true : login.status === 'signed_out' ? false : null }
  if (signedIn) {
    const usage = await read(opts, 'usage')
    if (usage.status === 'ok') return { ...base, ...usage }
    if (usage.status === 'signed_out') base.localSignedIn = false
  }
  const missing = {
    ...base,
    ...unavailable,
    status: base.localSignedIn === false ? 'signed_out' : 'unavailable',
  }
  if (
    !remote ||
    !['default', 'alternate'].includes(remoteAccount) ||
    !validName(expected) ||
    name?.toLowerCase() !== expected.toLowerCase()
  )
    return missing
  const remoteOpts = { home, account: remoteAccount, host: remote }
  const found = verify ? await verify(remoteAccount) : await read(remoteOpts, 'login')
  if (found.status === 'ok' && found.name?.toLowerCase() !== expected.toLowerCase())
    return { ...base, status: 'mismatch', detail: '服务器账号与预期不符' }
  if (found.status === 'ok') {
    const usage = await read(remoteOpts, 'usage')
    if (usage.status === 'unavailable')
      return { ...missing, status: 'unavailable', serverVerified: true, detail: '服务器额度暂不可用' }
    if (usage.status === 'ok')
      return {
        ...base,
        ...usage,
        detail: base.localSignedIn === false ? '服务器额度 · 本机未登录' : '服务器额度 · 本机暂不可用',
      }
  }
  return {
    ...missing,
    detail: base.localSignedIn === false ? '本机未登录，服务器额度暂不可用' : '暂时无法核实额度',
  }
}
