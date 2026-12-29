'use strict'
// Loaded only by the verified agy-powerline launcher, never via NODE_OPTIONS.
// Piggyback on the formatter's own stdin listener. No pipes, forwarding,
// stdout/stderr writes or reads from a terminal. Do not store the full payload.
const fs = require('node:fs')
const path = require('node:path')
const keys = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']

function select(quota, now) {
  const buckets = {}
  for (const key of keys) {
    const item = quota?.[key]
    const fraction = item?.remaining_fraction
    if (item?.disabled || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue
    const row = { remaining_fraction: fraction }
    const absolute = typeof item.reset_time === 'string' ? Date.parse(item.reset_time) : NaN
    const seconds = item.reset_in_seconds
    const time =
      Number.isFinite(absolute) && absolute > 0
        ? absolute
        : Number.isFinite(seconds) && seconds > 0
          ? now + seconds * 1000
          : NaN
    if (Number.isFinite(time) && time > 0 && time < now + 9 * 86400000)
      row.reset_time = new Date(time).toISOString()
    buckets[key] = row
  }
  return Object.keys(buckets).length ? { at: now, buckets } : null
}
function write(account, data) {
  const filename = path.join(__dirname, account + '.json')
  const temp = filename + '.' + process.pid + '.tmp'
  try {
    const meta = fs.lstatSync(__dirname)
    if (!meta.isDirectory() || meta.uid !== process.getuid() || meta.mode & 0o077) return
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
    try {
      fs.renameSync(temp, filename)
    } catch {
      try {
        fs.unlinkSync(temp)
      } catch {}
    }
  } catch {}
}
function attach() {
  const base = path.resolve(__dirname, '../../../..')
  const home = process.env.HOME
  if (!home || (process.env.AGY_LAUNCHER_HOME && process.env.AGY_LAUNCHER_HOME !== base)) return
  const account =
    home === base
      ? 'default'
      : home === path.join(base, '.local/share/agy-account-a/home')
        ? 'alternate'
        : ''
  if (!account || process.stdin.isTTY) return
  const input = process.stdin
  let size = 0
  const chunks = []
  // Only observe an existing read. Keep the original formatter in full
  // control of stream lifetime, including an input stream that never ends.
  function capture(chunk) {
    try {
      if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8')
      size += chunk.length
      if (size > 256 * 1024) {
        chunks.length = 0
        input.removeListener('data', capture)
        return
      }
      chunks.push(chunk)
      if (!chunk.toString('utf8').trimEnd().endsWith('}')) return
      const payload = JSON.parse(
        Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^\uFEFF/, '')
          .trim(),
      )
      input.removeListener('data', capture)
      chunks.length = 0
      const data = select(payload?.quota, Date.now())
      if (data) write(account, data)
    } catch {}
  }
  input.on('newListener', function listen(type) {
    if (type !== 'data') return
    input.removeListener('newListener', listen)
    input.on('data', capture)
  })
}
module.exports = { select }
if (
  require('node:worker_threads').isMainThread &&
  path.basename(process.argv[1] || '') === 'statusline.js'
) {
  try {
    attach()
  } catch {}
}
