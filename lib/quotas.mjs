import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validName, agyGroup, agyIdentity, readAgyQuota } from './agy-quota.mjs'
import { Powerline } from './powerline.mjs'
import { readCodexQuota } from './codex-quota.mjs'

const slots = ['default', 'alternate']
const equal = (a, b) => validName(a) && validName(b) && a.toLowerCase() === b.toLowerCase()
export function profiles(home) {
  try {
    const config = JSON.parse(readFileSync(join(home, 'account-labels.json'), 'utf8').replace(/^\uFEFF/, ''))
    return config && typeof config === 'object' ? config : {}
  } catch {
    return {}
  }
}
function names(config, login) {
  const labels = slots.map((id, i) =>
    validName(login[i]?.name) ? login[i].name : validName(config.agy?.[id]) ? config.agy[id] : '',
  )
  if (equal(labels[0], labels[1])) {
    const other = slots.map((k) => config.agy?.[k]).find((s) => validName(s) && !equal(s, labels[0]))
    for (const i of [0, 1]) if (!login[i]?.name) labels[i] = other || ''
  }
  return labels
}

const unavailable = { status: 'unavailable', remaining: null, resetAt: null }
function empty(provider, account, name, status = 'loading') {
  return {
    provider,
    account,
    name,
    period: provider === 'agy' ? '5h' : 'week',
    remaining: null,
    resetAt: null,
    status,
    updatedAt: null,
  }
}
const expired = (resetAt, now) => resetAt && Date.parse(resetAt) <= now
const refreshInterval = 180000
// A reset-less number may still be displayed on the board. It is not a
// verifiable active window for automatic model selection.
function dispatchWindow(window, now) {
  const { remaining, resetAt } = window || {}
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return null
  if (typeof resetAt !== 'string' || !(Date.parse(resetAt) > now)) return null
  return { remaining, resetAt: new Date(resetAt).toISOString() }
}

export class QuotaBoard {
  #codexPending
  #codexSample

  constructor({
    home,
    db,
    disabled = false,
    config = profiles(home),
    clock = Date.now,
    readLogin = agyIdentity,
    readAgy = readAgyQuota,
    readCodex = readCodexQuota,
    powerline = config.powerline && !disabled ? new Powerline({ home, clock }) : null,
  }) {
    Object.assign(this, { home, db, config, clock, disabled, readLogin, readAgy, readCodex, powerline })
    const labels = names(config, [])
    this.data = [
      ...slots.map((k, i) => empty('agy', k, labels[i] || (i ? '备用账号' : '默认账号'))),
      empty('codex', 'default', 'Codex'),
    ]
    if (disabled) for (const row of this.data) row.status = 'unavailable'
  }
  remote() {
    if (!this.config.quotaSource) return
    return this.db.hosts.find(
      (h) =>
        h.kind === 'ssh' && h.alias === this.config.quotaSource && h.agyAlternate && h.health === 'online',
    )
  }
  apply(i, value) {
    const previous = this.data[i],
      now = this.clock()
    const name = validName(value.name) ? value.name : previous.name
    const row = empty(previous.provider, previous.account, name, value.status)
    if (i < 2) row.localSignedIn = value.localSignedIn ?? null
    if (value.detail) row.detail = value.detail
    if (value.status === 'ok') {
      row.updatedAt = new Date(now).toISOString()
      if (i < 2) row.groups = value.groups
      else Object.assign(row, { remaining: value.remaining, resetAt: value.resetAt })
    } else if (
      i === 2 &&
      value.status === 'unavailable' &&
      value.accountKey &&
      value.accountKey === this.codexIdentity &&
      previous.updatedAt &&
      now - Date.parse(previous.updatedAt) < 900000 &&
      !expired(previous.resetAt, now)
    ) {
      Object.assign(row, {
        status: 'stale',
        updatedAt: previous.updatedAt,
        remaining: previous.remaining,
        resetAt: previous.resetAt,
        detail: '暂时无法刷新，显示上次周额度',
      })
    } else if (
      i < 2 &&
      value.status === 'unavailable' &&
      (value.localSignedIn === true || value.serverVerified) &&
      value.name &&
      equal(previous.name, name) &&
      previous.groups &&
      (previous.localSignedIn === true || value.serverVerified) &&
      now - Date.parse(previous.updatedAt) < 900000
    ) {
      Object.assign(row, {
        status: 'stale',
        updatedAt: previous.updatedAt,
        groups: previous.groups,
        detail: '暂时无法刷新，显示上次额度',
      })
    }
    if (i === 2) {
      this.codexIdentity = value.accountKey
      // Never borrow a stale display row after a failure or account change.
      // A verified 5h-only response has no weekly balance for the display.
      this.#codexSample = {
        at: now,
        week: value.status === 'ok' ? dispatchWindow(value, now) : null,
        fiveHour: ['ok', 'unavailable'].includes(value.status) ? dispatchWindow(value.fiveHour, now) : null,
      }
    }
    this.data[i] = row
  }
  remoteRole(name) {
    const matches = slots.filter((k) => equal(this.config.remoteAccounts?.[k], name))
    return matches.length === 1 ? matches[0] : null
  }
  live(name) {
    return this.powerline?.get(this.remote(), this.remoteRole(name), name)
  }
  #refreshCodex() {
    this.#codexPending ??= Promise.resolve()
      .then(() => this.readCodex())
      .then((value) => this.apply(2, value ?? unavailable))
      .catch(() => this.apply(2, unavailable))
      .finally(() => {
        this.#codexPending = null
      })
    return this.#codexPending
  }
  #currentCodex() {
    const now = this.clock()
    const sample = this.#codexSample
    if (!sample || now < sample.at || now - sample.at >= refreshInterval) return null
    const week = dispatchWindow(sample.week, now)
    const fiveHour = dispatchWindow(sample.fiveHour, now)
    // A cached weekly balance cannot replace a short window that just reset.
    // Refresh once, without combining numbers from two different readings.
    if ((sample.week && !week) || (sample.fiveHour && !fiveHour)) return null
    return week || fiveHour ? { status: 'ok', fiveHour, week } : null
  }
  async sharedCodex() {
    if (this.disabled) return null
    if (!this.#codexPending) {
      const current = this.#currentCodex()
      if (current) return current
      const sample = this.#codexSample
      // Avoid immediately repeating a failed login or an unavailable read.
      if (sample && !sample.week && !sample.fiveHour) {
        const age = this.clock() - sample.at
        if (age >= 0 && age < 5000) return null
      }
    }
    // Allow up to 10 seconds for a cold local CLI read without waiting on AGY.
    // A timeout here leaves the same read running for the quota board.
    let timer
    try {
      await Promise.race([
        this.#refreshCodex(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 10000)
        }),
      ])
      return this.#codexPending ? null : this.#currentCodex()
    } finally {
      clearTimeout(timer)
    }
  }
  async update(indices) {
    const codex = indices.includes(2) && this.#refreshCodex()
    if (indices.length === 1 && indices[0] === 2) return codex
    const remote = this.remote()
    const login = await Promise.all(
      slots.map((k) =>
        Promise.resolve()
          .then(() => this.readLogin(this.home, k))
          .catch(() => unavailable),
      ),
    )
    const expected = names(this.config, login)
    await Promise.all([
      codex,
      ...slots.map(async (account, i) => {
        const name = expected[i]
        if (!indices.includes(i) && equal(name, this.data[i].name) && login[i].status !== 'signed_out') return
        if (!indices.includes(i) && equal(name, this.data[i].name) && this.data[i].localSignedIn === false)
          return
        const remoteAccount = this.remoteRole(name)
        // Hide numbers immediately when an account has changed.
        if (name && !equal(name, this.data[i].name)) this.data[i] = empty('agy', account, name)
        const sample = this.live(name)
        const model = this.db.settings.manager?.provider === 'agy' ? this.db.settings.manager.model : 'gemini'
        const selected = sample && agyGroup(sample.groups, model)
        if (
          sample &&
          this.clock() - sample.at < 45000 &&
          selected?.remaining != null &&
          !expired(selected.resetAt, this.clock())
        ) {
          const signed = login[i]?.status === 'ok' ? true : login[i]?.status === 'signed_out' ? false : null
          if (selected.weeklyRemaining != null && !expired(selected.weeklyResetAt, this.clock())) {
            this.apply(i, {
              status: 'ok',
              name,
              localSignedIn: signed,
              groups: sample.groups,
              detail: signed === false ? '状态栏同步 · 本机未登录' : '状态栏同步',
            })
            this.data[i].updatedAt = new Date(sample.at).toISOString()
            return
          }
          // Let snapshot overlay the short window. Keep the original weekly
          // timestamp so successive 5h updates cannot renew stale numbers.
          const previous = this.data[i]
          if (
            previous.status === 'ok' &&
            equal(previous.name, name) &&
            previous.localSignedIn === signed &&
            this.clock() - Date.parse(previous.updatedAt) < refreshInterval &&
            previous.groups?.some(
              (g) =>
                g.name === selected.name &&
                g.weeklyRemaining != null &&
                !expired(g.weeklyResetAt, this.clock()),
            )
          )
            return
        }
        try {
          const value = await this.readAgy({
            home: this.home,
            account,
            identity: login[i],
            expected: name,
            remote,
            remoteAccount,
            verify: this.powerline && remote ? (role) => this.powerline.verify(remote, role) : undefined,
          })
          if (value.detail?.startsWith('服务器额度') && this.remote() !== remote)
            return this.apply(i, unavailable)
          this.apply(i, value)
        } catch {
          this.apply(i, unavailable)
        }
      }),
    ])
  }
  refresh(force = false) {
    if (this.disabled) return
    this.powerline?.poll(this.remote(), force)
    if (this.pending) return this.pending
    const now = this.clock()
    // Ask for the new window once when the reset boundary is crossed. Avoid
    // polling an already expired response for every tab or UI tick.
    const crossed = this.data.some((r) =>
      [r, ...(r.groups || [])].some((g) =>
        [g.resetAt, g.weeklyResetAt].some(
          (stamp) => Date.parse(stamp) > this.last && Date.parse(stamp) <= now,
        ),
      ),
    )
    const full = this.last === undefined || now - this.last >= (force || crossed ? 5000 : refreshInterval)
    const indices = full ? [0, 1, 2] : this.data.flatMap((r, i) => (this.retryAt?.[i] <= now ? [i] : []))
    if (!indices.length) return
    if (full) {
      this.last = now
      this.retryCount = [0, 0, 0]
      this.retryAt = []
    }
    this.pending = this.update(indices)
      .catch(() => {
        for (const i of indices) this.apply(i, unavailable)
      })
      .finally(() => {
        for (const i of indices) {
          const r = this.data[i]
          const retry =
            ['unavailable', 'stale'].includes(r.status) ||
            (r.status === 'signed_out' && i < 2 && this.config.quotaSource)
          // Only refresh a missing balance. Other accounts retain their own
          // time and identity. Pause retries in hidden tabs with the UI poll.
          this.retryAt[i] =
            retry && this.retryCount[i] < 2 ? this.clock() + [14000, 42000][this.retryCount[i]++] : Infinity
        }
        this.pending = null
      })
    return this.pending
  }
  accountName(id) {
    const label = this.data.find((r) => r.provider === 'agy' && r.account === id)?.name
    return validName(label) ? label : ''
  }
  snapshot() {
    const model = this.db.settings.manager?.provider === 'agy' ? this.db.settings.manager.model : 'gemini'
    const now = this.clock()
    const accounts = this.data.map((source) => {
      const row = { ...source }
      const sample = source.provider === 'agy' && this.live(source.name)
      if (
        sample &&
        (source.status !== 'ok' || sample.at > Date.parse(source.updatedAt)) &&
        source.status !== 'mismatch'
      ) {
        const selected = agyGroup(sample.groups, model)
        if (selected?.remaining != null && !expired(selected.resetAt, now)) {
          const groups = sample.groups.map((g) => {
            const last = source.groups?.find((x) => x.name === g.name)
            return last && g.weeklyRemaining == null && now - Date.parse(source.updatedAt) < refreshInterval
              ? { ...g, weeklyRemaining: last.weeklyRemaining, weeklyResetAt: last.weeklyResetAt }
              : g
          })
          Object.assign(row, {
            groups,
            status: 'ok',
            updatedAt: new Date(sample.at).toISOString(),
            detail: row.localSignedIn === false ? '状态栏同步 · 本机未登录' : '状态栏同步',
          })
        }
      }
      if (row.detail?.startsWith('状态栏同步') && !sample && now - Date.parse(row.updatedAt) >= 180000) {
        row.status = 'stale'
        row.detail = '状态栏已暂停更新，显示上次额度'
      }
      const alias = this.config.shortNames?.[row.name]
      if (validName(alias) && alias !== row.name)
        row.detail = ['简称 ' + alias, row.detail].filter(Boolean).join(' · ')
      if (row.groups) {
        row.groups = row.groups.map((raw) => {
          const group = { ...raw }
          if (expired(group.resetAt, now)) group.remaining = null
          if (expired(group.weeklyResetAt, now)) group.weeklyRemaining = null
          return group
        })
        const group = agyGroup(row.groups, model)
        if (group) {
          const { name: groupName, ...numbers } = group
          Object.assign(row, { groupName, ...numbers })
        }
      }
      if (expired(row.resetAt, now)) {
        row.remaining = null
        row.status = 'unavailable'
        row.detail = '额度已到重置时间，等待更新'
      }
      return row
    })
    return { accounts, refreshing: !!this.pending }
  }
}
