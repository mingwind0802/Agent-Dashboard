import { specifiesModel } from './work-roles.mjs'

export const ASTRA = 'gpt-6.3-astra'
export const SOL = 'gpt-6.2-sol'
const models = { astra: ASTRA, sol: SOL }
const levels = ['simple', 'medium', 'hard', 'extreme']
const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const fail = (reason) => ({ blocked: true, reason })
const family = /(?<![\w.])(?:(?:gpt[- ]?)?(\d+(?:\.\d+)?)[- ]?)?(astra|sol)(?!\w)/g
const strength =
  /^(?:[\s,:/-]|模型|推理强度|推理|effort|设为|使用)*(?:(persistent|ultra|max|xhigh|high|medium|low)\b|(超高|极高|高|中等?|低)(?:推理|档))/
const effortCommand =
  /(?:^|[,;。:\n]|\bt\d+)\s*(?:请|本次|这次)?(?:将|把)?\s*(?:推理强度|推理级别|(?:reasoning[_ -]?)?effort)\s*(?:设(?:置)?为|调(?:整)?为|指定为|使用|用|选(?:择)?|=|:)?\s*(?:(persistent|ultra|max|xhigh|high|medium|low)|(超高|极高|高|中等?|低)(?:推理|档)?)(?=$|[\s,;。!])/g
const effortNames = { 超高: 'xhigh', 极高: 'xhigh', 高: 'high', 中: 'medium', 中等: 'medium', 低: 'low' }

// Read the current instruction only. Never use a quoted handoff, report,
// terminal title or model-generated summary to select a worker.
export function requestedModel(goal) {
  const text = String(goal ?? '')
    .normalize('NFKC')
    .toLowerCase()
  let choice = null
  if (
    /(?:astra|sol)\s*(?:和|或|及|、|\/)\s*(?:gpt[- ]?6\.\d+[- ]?)?(?:astra|sol)/i.test(text) &&
    specifiesModel(text)
  )
    return fail('请为本次工作选择一个模型。')
  for (const m of text.matchAll(family)) {
    const before = text.slice(0, m.index)
    const after = text.slice(m.index + m[0].length)
    const level = strength.exec(after)
    const effort = level?.[1] || effortNames[level?.[2]]
    // Mask all other names before testing the user's delegation syntax.
    const other = (s) => s.replace(family, '工具').replace(/deep[-_ ]?seek|terra|luna|gpt[- ]?6/g, '工具')
    const command = other(before) + m[0] + other(after.slice(level?.[0].length || 0))
    if (
      !specifiesModel(command) &&
      !(effort && /(?:^|[,;。:]|\bT\d+)\s*$/i.test(before)) &&
      !(!before && !after)
    )
      continue
    const model = models[m[2]]
    if (m[1] && model !== 'gpt-' + m[1] + '-' + m[2])
      return fail('当前只支持 ' + ASTRA + ' 与 ' + SOL + '，未替换指定版本。')
    if (choice && (choice.model !== model || (choice.effort && effort && choice.effort !== effort)))
      return fail('同一请求有不同的模型或推理强度，请分别指明。')
    choice = { model, effort: effort || choice?.effort }
  }
  // A separate reasoning instruction pins only the effort, never a model vote.
  for (const m of text.matchAll(effortCommand)) {
    const effort = m[1] || effortNames[m[2]]
    if (choice?.effort && choice.effort !== effort) return fail('同一请求指定了不同的推理强度。')
    choice = { ...choice, effort }
  }
  if (choice?.effort && !efforts.includes(choice.effort)) return fail('工作环境不支持指定的推理强度。')
  if (choice && specifiesModel(text.replace(family, '工具')))
    return fail('这次还指定了其他模型，请为本次工作选择一个可用的模型。')
  return choice
}

const sensitive =
  /并发|竞态|数据竞争|死锁|多线程|线程安全|实时音频|实时链路|端侧|实板|硬件|数值精度|调度|派单|鉴权|认证|身份|权限|凭据|密钥|支付|数据迁移|数据库迁移|不可逆|高风险|反复失败|多次失败|疑难|深[度入]?审[查核]?|\b(abi|rknn|concurrency|race condition|auth(?:entication|orization)?|permissions?|migration|deadlock)\b/i
const routine =
  /简单|小改|单文件|机械|文案|改名|错别字|文字|拼写|按钮|颜色|样式|排版|补充注释|格式化|定位|只改|typo|\bcss\b/i
const specified =
  /验收(?:条件|标准|判据)?(?:已经|已|很)?(?:明确|确定|定好|清晰|固定)|契约已定|完整回归|有现成测试|按已有测试/
const difficult = /极难|特别复杂|极高难度|超高难度|复杂架构权衡/

function observed(history, role, difficulty) {
  const counts = { [ASTRA]: 0, [SOL]: 0 }
  const verified = { [ASTRA]: 0, [SOL]: 0 }
  let total = 0
  for (const row of Array.isArray(history) ? history : []) {
    if (row?.role !== role || row.difficulty !== difficulty || !Object.hasOwn(counts, row.model)) continue
    if (!Number.isSafeInteger(row.count) || row.count <= 0) continue
    total += row.count
    if (!Number.isSafeInteger(row.explicit) || row.explicit < 0 || row.explicit > row.count) continue
    counts[row.model] += row.explicit
    if (
      Number.isSafeInteger(row.verifiedAuto) &&
      row.verifiedAuto > 0 &&
      row.verifiedAuto + row.explicit <= row.count
    )
      verified[row.model] += row.verifiedAuto
  }
  const votes = counts[ASTRA] + counts[SOL]
  const model = [ASTRA, SOL].find((m) => counts[m] >= 3 && counts[m] >= votes * 0.75)
  const samples = verified[ASTRA] + verified[SOL]
  const common = [ASTRA, SOL].find((m) => samples >= 5 && verified[m] >= samples * 0.8)
  return { model, total, votes, common, samples }
}

// Target-side quota is a percentage, not a number of requests or a price.
// Unknown or expired windows cannot justify switching accounts or models.
function available(quota) {
  if (quota?.status !== 'ok') return null
  const valid = [quota.fiveHour, quota.week]
    .filter(
      (w) =>
        Number.isFinite(w?.remaining) &&
        w.remaining >= 0 &&
        w.remaining <= 100 &&
        (!w.resetAt || Date.parse(w.resetAt) > Date.now()),
    )
    .map((w) => w.remaining)
  return valid.length ? Math.min(...valid) : null
}

export function selectModel({
  goal = '',
  role = 'work',
  riskContext = '',
  complex = false,
  highRisk = false,
  quota,
  history = quota?.history,
  difficulty,
  model,
  effort,
} = {}) {
  const text = goal + '\n' + riskContext
  const explicit = requestedModel(goal)
  const elevated =
    highRisk ||
    sensitive.test(text) ||
    /高难度|难度高|困难任务|复杂(?:架构|任务|系统|问题|故障)|大规模|架构重构|跨(?:项目|仓库|服务|平台)|全链路|多系统/.test(
      text,
    )
  const extreme = difficulty === 'extreme' || difficult.test(text)
  const level = extreme
    ? 'extreme'
    : elevated
      ? 'hard'
      : levels.includes(difficulty)
        ? difficulty
        : !complex && routine.test(text)
          ? 'simple'
          : 'medium'
  const risk = elevated || extreme || level === 'hard' ? 'high' : level === 'simple' ? 'low' : 'medium'
  const strictReview = role === 'reviewer' && risk === 'high'
  const remaining = available(quota)
  const recent = observed(history, role, level)
  const requested = model || explicit?.model
  const chosenEffort = effort || explicit?.effort
  const local = requested && (models[String(requested).toLowerCase()] || requested)
  const reason = []
  let selected
  if (strictReview || risk === 'high') {
    selected = ASTRA
    reason.push(strictReview ? '高风险变更需要独立深审' : '涉及高风险环节或困难任务')
  } else if (['consult', 'plan'].includes(role)) {
    selected = ASTRA
    reason.push('独立分析方案与取舍')
  } else if (remaining != null && remaining <= 15) {
    selected = SOL
    reason.push('额度偏低，普通工作优先节省用量')
  } else if (recent.model) {
    selected = recent.model
    reason.push('沿用近期同项目同类工作的明确选型')
  } else if (level === 'simple' || specified.test(text)) {
    selected = SOL
    reason.push('范围小或有明确验收依据')
  } else if (remaining > 15 && level === 'medium' && recent.common) {
    selected = recent.common
    reason.push('参考同项目同类 ' + recent.samples + ' 次已验证自动派发的常用模型')
  } else {
    selected = ASTRA
    reason.push('常规工作，保留分析余量')
  }
  if (local && !strictReview) {
    selected = local
    reason[0] = '用户指定工作模型'
  }
  // Short, low-risk work may trade reasoning depth for remaining quota.
  // Never do so for a requested model, a plan or a high-risk review.
  const conserve =
    !local && !chosenEffort && role === 'work' && risk === 'low' && remaining != null && remaining <= 15
  const picked = {
    model: selected,
    effort: chosenEffort || (extreme ? 'xhigh' : risk === 'high' ? 'high' : conserve ? 'low' : 'medium'),
    difficulty: level,
    risk,
    explicit: !!requested,
  }
  const block = (message) => ({ ...picked, ...fail(message) })
  if (explicit?.blocked) return block(explicit.reason)
  if ((local && ![ASTRA, SOL].includes(local)) || !efforts.includes(picked.effort))
    return block('无法核实指定的工作模型或推理强度。')
  if (
    (explicit?.model && model && local !== explicit.model) ||
    (effort && explicit?.effort && effort !== explicit.effort)
  )
    return block('指定的模型或推理强度存在冲突。')
  if (
    strictReview &&
    ((local && local !== ASTRA) || efforts.indexOf(picked.effort) < efforts.indexOf('high'))
  )
    return block('高风险审查至少需要 Astra 高推理，请核对指定模型及强度。')
  if (quota?.status === 'signed_out') return block('目标环境的 Codex 未登录，暂停派发。')
  if (remaining === 0) return block('Codex 额度已用尽，暂停派发，等待额度恢复。')
  if (chosenEffort) reason.push('用户指定推理强度 ' + chosenEffort)
  if (recent.total) reason.push('近期同类 ' + recent.total + ' 次，明确选型 ' + recent.votes + ' 次')
  reason.push(remaining == null ? '额度未知' : '当前可用窗口最低剩余 ' + remaining + '%')
  return { ...picked, reason: reason.join('。') }
}
