import { projectHost } from './project-host.mjs'

// Account changes are exact local controls. A model decision or quoted
// instruction inside a history record can never authorize them.
const id = /^H[1-9]\d{0,11}$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const label = (account) => (account === 'alternate' ? '备用账号' : '默认账号')
const accountOf = (name) => (/备用|副|第二|二号|小号|-a/.test(name) ? 'alternate' : 'default')
export function parseAccountSwitch(input, previousRef) {
  const s = input
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/^(?:请|帮我|麻烦|现在|给我|\s)+/, '')
    .replace(/[。!，,.\s]+$/, '')
    .replace(/\s/g, '')
  const cancel = /^取消(h[1-9]\d{0,11})(?:的)?(?:换号|切换账号)$/.exec(s)
  if (cancel) return { kind: 'cancel', ref: cancel[1].toUpperCase() }
  const who = /^(?:把|将|给|让)?(h[1-9]\d{0,11}|刚才的会话|这个会话|原会话|它)(?:的agy)?[,，]?/.exec(s)
  const rest = who
    ? s.slice(who[0].length)
    : s.replace(/^(?:把|将|给|让)?(?:本机)?(?:项目)?经理(?:的)?(?:agy)?[,，]?/, '')
  const change =
    /^(?:切换|切|换|换回|切回|切换回|换成|切成|改用|改成|改为|使用|用)(?:到|为)?(agy-a|agy|(?:备用|副|第二个?|默认|主|原来(?:的)?)(?:账号|帐号|号)|小号|二号)(?:继续|恢复原会话|接着聊|恢复|接着做|吧)?(并?重试(?:上一条)?)?$/.exec(
      rest,
    )
  if (change && rest.includes('恢复原会话') && (change[2] || (!who && s !== rest))) return { kind: 'explain' }
  if ((who || rest.includes('恢复原会话')) && change && !change[2]) {
    const ref = who?.[1].startsWith('h') ? who[1].toUpperCase() : previousRef
    return { kind: 'worker', ref, account: accountOf(change[1]) }
  }
  const toggle = /^(?:换号|切号|换个号|切换账号|换个账号)(并?重试(?:上一条)?)?$/.exec(rest)
  if (!who && (change || toggle) && !['agy', 'agy-a'].includes(change?.[1]))
    return {
      kind: 'manager',
      account: change ? accountOf(change[1]) : undefined,
      retry: !!(toggle?.[1] || change?.[2]),
    }
  if (!who && /^(?:重试上一条|重试刚才的消息)$/.test(rest)) return { kind: 'retry' }
  if (
    /(?:换号|切号|换个号|切换账号|(?:切|换)(?:换)?(?:成|到|回|为)?(?:主号|备用号|副号|默认号|agy-a))/.test(
      s,
    ) &&
    !/实现|开发|设计|增加|加入|优化|支持|测试|功能|修复|代码/.test(s)
  )
    return { kind: 'explain' }
}

export async function changeManager(engine, action) {
  const { manager, db } = engine
  const config = manager.config
  if (config?.provider !== 'agy') throw Error('本机经理当前使用 Codex。请先在调度设置中选用 AGY。')
  const next = action.account || (config.account === 'alternate' ? 'default' : 'alternate')
  if (next !== config.account) {
    await manager.change({ ...config, account: next }, config)
    db.settings.manager = manager.config
    engine.save()
  }
  engine.notify(
    '本机经理正在使用 AGY ' + (manager.accountName?.(next) || label(next)) + '。对话和原有任务已保留。',
  )
}

function workerTarget(engine, ref) {
  if (!id.test(ref)) throw Error('还没有锁定具体的 AGY 会话。请告诉我会话编号，例如“H15 换到备用号”。')
  const row = engine.history.get(ref)
  if (
    !row ||
    row.ref !== ref ||
    !row.origin.startsWith('ssh:') ||
    row.tool !== 'agy' ||
    row.profile !== 'antigravity-cli' ||
    !uuid.test(row.uuid) ||
    !row.count ||
    ['manager', 'subagent'].includes(row.source) ||
    !row.path?.startsWith('/') ||
    /[\x00-\x1f\x7f]/.test(row.path) ||
    row.path.split('/').includes('..')
  )
    throw Error('只能恢复已同步到原目录、有正文的服务器 AGY 主会话。')
  const hosts = engine.db.hosts.filter((h) => h.kind === 'ssh' && row.origin === 'ssh:' + h.alias)
  const host = projectHost(hosts, row.path)
  if (!host || !host.agyAlternate || host.health !== 'online' || !host.tools?.includes('antigravity'))
    throw Error('尚未在原服务器确认两套 AGY 启动方式，请先检查连接。')
  return { ref, hostId: host.id, alias: host.alias, path: row.path, conversationId: row.uuid }
}

export async function switchWorker(engine, action) {
  const { ref, account } = action
  const existing = engine.swaps.get(ref)
  if (action.kind === 'cancel') {
    if (!existing) throw Error('没有找到等待切换的请求。')
    if (existing.busy) throw Error('正在核对或启动恢复会话，请稍候核对结果。')
    engine.swaps.delete(ref)
    return engine.notify(ref + ' 已取消换号等待，原进程保持不变。')
  }
  if (existing) throw Error('这段会话已有换号请求。')
  const target = workerTarget(engine, ref)
  if (engine.occupied(target)) throw Error('项目目录仍有调度任务，等它完成后再换号。')
  if (
    [...(engine.bridge?.jobs?.values() || [])].some((job) => job.historyRef === ref) ||
    [...(engine.bridge?.replies?.values() || [])].some((job) => job.ref === ref)
  )
    throw Error('这段会话尚有未核对的投递，请等回执后再换号。')
  const job = {
    ...target,
    account,
    requestedAt: engine.db.messages.findLast((m) => m.role === 'user')?.id,
    expires: Date.now() + 10 * 60000,
  }
  engine.swaps.set(ref, job)
  await resumeWorker(engine, job)
}

// Only the pre-launch, still-locked case is retryable. No task text is sent.
export async function resumeWorker(engine, job) {
  const { ref, account, hostId, path, conversationId } = job
  if (job.busy || engine.swaps.get(ref) !== job) return
  job.busy = true
  try {
    if (job.expires < Date.now()) throw Error('等待原会话退出已超过 10 分钟，已停止等待。')
    const target = workerTarget(engine, ref)
    if (Object.keys(target).some((k) => target[k] !== job[k])) throw Error('会话来源、目录或编号已变化。')
    if (engine.occupied(job)) throw Error('项目目录已被新的调度任务占用。')
    const info = await engine.deck.resumeAgy(engine.host(hostId), {
      path,
      conversationId,
      agyAccount: account,
      title: 'Resume-' + ref + '-' + Date.now(),
    })
    if (
      !info?.id ||
      info.tool !== 'antigravity' ||
      info.conversationId !== conversationId ||
      info.agyAccount !== account ||
      info.archived ||
      info.conductor ||
      (info.path && info.path !== path) ||
      engine.db.tasks.some((t) => t.stages.some((s) => s.id === info.id))
    )
      throw Error('新会话身份未确认，请先核对原服务器。')
    engine.swaps.delete(ref)
    const previous = engine.db.tasks.find(
      (t) =>
        t.resumedRef === ref &&
        t.stages.at(-1)?.conversationId === conversationId &&
        t.hostId === hostId &&
        t.status !== 'stopped',
    )
    const stage = {
      id: info.id,
      ...(info.tmuxName && { tmuxName: info.tmuxName }),
      role: 'watch',
      tool: info.tool,
      conversationId,
      at: new Date().toISOString(),
    }
    const params = {
      hostId,
      linked: true,
      canFollow: true,
      complex: false,
      status: 'observing',
      tool: info.tool,
      path,
      agyAccount: account,
      resumedRef: ref,
      goal: '继续 ' + ref,
      title: 'AGY · ' + ref,
      stages: [stage],
    }
    let task
    // A delivered task still owns its report, audit baseline and acceptance
    // key. Start a fresh watch for the resumed process instead of reusing them.
    if (
      previous &&
      previous.status !== 'done' &&
      !previous.audit &&
      !previous.deliveryPending &&
      !previous.acceptedAt
    ) {
      previous.stages.at(-1).detached = true
      task = Object.assign(previous, {
        ...params,
        stages: [...previous.stages, stage],
        summary: '',
        error: '',
        connectionError: '',
      })
    } else task = engine.add(params)
    const focused = job.requestedAt === engine.db.messages.findLast((m) => m.role === 'user')?.id
    if (focused) engine.db.lastThread = ref
    engine.event(task, '已核验原 AGY 对话编号和新进程锁，切换至' + label(account))
    engine.notify(
      ref +
        ' 已在 ' +
        job.alias +
        ' 的 Agent Deck 用' +
        label(account) +
        '恢复，仍是原对话。可以直接说“让' +
        (focused ? '它' : ' ' + ref + ' ') +
        '继续核对结果”。没有重发上一条任务。',
      task,
    )
  } catch (e) {
    if (e.code === 'AGY_ACTIVE') {
      if (!job.waiting) {
        job.waiting = true
        engine.notify(
          ref +
            ' 正由原 AGY 使用。请在方便时用 /exit 退出一次。我会在 10 分钟内等待锁释放，再用' +
            label(account) +
            '恢复这段对话。要撤回可以说“取消 ' +
            ref +
            ' 换号”。',
        )
      }
    } else {
      engine.swaps.delete(ref)
      engine.notify(ref + ' 未确认换号，已停止自动恢复。' + String(e.message).slice(0, 450))
    }
  } finally {
    job.busy = false
  }
}
