import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { powerlineCommand } from './deck.mjs'
import { parseAgyUsage, query, validName } from './agy-quota.mjs'

const run = promisify(execFile)
const roles = ['default', 'alternate']
const verifyFor = 5 * 60000
const useFor = 3 * 60000
export function decodePowerline(data, now) {
  if (!data || !Number.isFinite(data.age) || data.age < 0 || data.age > useFor) return
  const groups = [
    ['gemini', 'Gemini'],
    ['3p', 'Claude and GPT'],
  ].map(([id, name]) => ({
    name,
    buckets: ['5h', 'weekly'].flatMap((window) => {
      const b = data.buckets?.[id + '-' + window]
      return b ? [{ window, remaining_fraction: b.remaining_fraction, reset_time: b.reset_time }] : []
    }),
  }))
  const rows = parseAgyUsage(
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } }),
  )
  if (rows.length) return { at: now - data.age, groups: rows }
}
async function read(host) {
  const [file, args] = powerlineCommand(host)
  const { stdout } = await run(file, args, {
    windowsHide: true,
    shell: false,
    timeout: 6500,
    maxBuffer: 16000,
  })
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1))
}
export class Powerline {
  constructor({ home, clock = Date.now, readSamples = read, login = query }) {
    Object.assign(this, { home, clock, readSamples, login })
    this.verified = new Map()
    this.samples = new Map()
    this.checks = new Map()
  }
  key(host, role) {
    return host.alias + '/' + role
  }
  async verify(host, role) {
    const key = this.key(host, role)
    if (this.checks.has(key)) return this.checks.get(key)
    const known = this.verified.get(key)
    if (known && this.clock() - known.checked < verifyFor) return known
    const job = Promise.resolve()
      .then(() => this.login({ home: this.home, account: role, host }, 'login'))
      .then((result) => {
        if (result.status === 'ok' && validName(result.name))
          this.verified.set(key, { ...result, checked: this.clock() })
        else this.verified.delete(key)
        return result
      })
      .finally(() => this.checks.delete(key))
    this.checks.set(key, job)
    return job
  }
  poll(host, force = false) {
    if (!host || this.pending) return this.pending
    const now = this.clock()
    if (this.last != null && now - this.last < (force ? 3000 : 12000)) return
    this.last = now
    this.pending = Promise.resolve()
      .then(() => this.readSamples(host))
      .then((data) =>
        Promise.all(
          roles.map(async (role) => {
            const sample = decodePowerline(data?.[role], this.clock())
            if (!sample) return
            const key = this.key(host, role)
            this.samples.set(key, sample)
            await this.verify(host, role)
          }),
        ),
      )
      .catch(() => {})
      .finally(() => {
        this.pending = null
      })
    return this.pending
  }
  get(host, role, name) {
    if (!host || !roles.includes(role) || !validName(name)) return
    const key = this.key(host, role),
      sample = this.samples.get(key),
      login = this.verified.get(key)
    const now = this.clock()
    if (
      !login ||
      !sample ||
      now - login.checked >= verifyFor ||
      now - sample.at >= useFor ||
      login.name.toLowerCase() !== name.toLowerCase()
    )
      return
    return sample
  }
}
