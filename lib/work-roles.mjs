// Read-only job briefs and model constraints are derived only from this turn.
// They must never pick a project, change a session identity or grant access.
const normalize = (text) =>
  String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
const compact = (text) => text.replace(/\s+/g, '')
const negative =
  /(?:不要|不用|不必|无需|禁止|不许|不想|先不|暂时?不|别|不能)(?:再|另外|单独|继续|给我|帮我|去)*$/
const hypothetical = /(?:如果|假如|假设|如何|怎么|能否|是否|能不能|可不可以)(?:再|另外|单独|给我|帮我)*$/
const artifact =
  /^(?:的)?(?:功能|页面|模块|组件|工具栏|按钮|菜单|开关|面板|系统|流程|模式|设置|规则|模板|提示词|接口|插件|脚本|入口|界面|权限|文档|配置|服务|平台|选项|控件|工具|机制)/
const model =
  /(?<![\w.])(?:deep[-_ ]?seek(?:[-_ ]?(?:v\d+(?:\.\d+)?|r\d+|coder|reasoner|chat))?(?:[-_ ]?(?:pro|flash))?|(?:(?:gpt[- ]?)?6(?:\.\d+)?[- ]?)?(?:astra|sol|terra|luna)|gpt[- ]?6(?:\.\d+)?)(?!\w)/g
const opening = /新开|另开|单独开|另外开|再开|新建|另起|新起|启动|创建|开一[个名位]|开个/g
const role = /^(军师|(?:代码)?(?:审查|评审|审阅)(?:员|者)?|(?:code)?review(?:er)?\b)/
const modifier =
  /^(?:一[个名位次轮]|[个名位]|独立|只读|新|的|codex|agy(?:-a)?|antigravity|open-?code|模型|(?:超高|极高|高|中等?|低)推理|x?high|medium|low|max|ultra|会话|窗口|任务|agent|助手|对话|担任|作为|充当|当|负责|做|帮我|给我|请|它|进行|来|用|让|[,:])/

function readRole(msg, match) {
  let rest = msg.slice(match.index + match[0].length, match.index + 85)
  let part
  while ((part = modifier.exec(rest))) rest = rest.slice(part[0].length)
  const label = role.exec(rest)?.[0]
  if (!label) return
  const after = rest.slice(label.length)
  if (!artifact.test(after)) return { label, after }
}

// Read a bounded sequence of modifiers instead of searching the whole goal
// for a role word. "新开任务，开发代码审查功能" is ordinary implementation.
function roleRequest(text) {
  // A named model is a modifier here. Its exact name and effort are
  // validated independently against the unmodified request.
  const msg = compact(normalize(text).replace(model, 'codex'))
  let found
  for (const match of msg.matchAll(opening)) {
    const before = msg.slice(Math.max(0, match.index - 30), match.index)
    const parsed = readRole(msg, match)
    if (!parsed) continue
    const { label, after } = parsed
    const next = label === '军师' ? 'consult' : 'reviewer'
    if (
      negative.test(before) ||
      hypothetical.test(before) ||
      (found && found !== next) ||
      /^(?:和|及|以及|、|\/)(?:只读)?(?:军师|(?:代码)?(?:审查|评审|审阅))/.test(after)
    )
      return 'ambiguous'
    found = next
  }
  if (found) return found
  // A role name without a fresh-session request cannot silently turn into a
  // writable worker. Leave ordinary references to project features alone.
  const uncertain = /(?:让|交给|派给|请|另找|找个|开|只读|独立|做|进行|担任|作为|当|用(?=codex|agy|antigravity|open-?code)|^)/g
  for (const match of msg.matchAll(uncertain)) if (readRole(msg, match)) return 'ambiguous'
  if (/(?:^|(?:新开|另开|创建|请|开个|让).{0,24})只读的?(?:会话|窗口|任务|检查|分析)(?!的?(?:功能|页面|设置|配置|按钮|开关|模式))/.test(msg))
    return 'ambiguous'
}

export function requestedRole(text) {
  const selected = roleRequest(text)
  return selected === 'ambiguous' ? undefined : selected
}

export function ambiguousRole(text) {
  return roleRequest(text) === 'ambiguous'
}

const delegation =
  /(?:交给|交由|让|请|使用|采用|选用|改用|调用|用|指定|转给|派给|由|换成|切换到|换到|改为|新开|另开|新建|启动|创建|开个|另起|模型(?:设为|选|用|为)?)(?:一个)?(?:codex的?)?(?:模型)?[:(]?$/
const job =
  /^(?:模型)?(?:来|负责|做|进行|帮我|作为|担任|当)*(?:只读)?(?:代码)?(?:军师|审查|审核|审阅|复核|评审|review|检查|分析|评估|执行|实现|修改|修复|规划|写代码)/

export function specifiesModel(text) {
  const msg = normalize(text)
  for (const match of msg.matchAll(model)) {
    const before = compact(msg.slice(Math.max(0, match.index - 80), match.index))
    const after = compact(msg.slice(match.index + match[0].length, match.index + match[0].length + 80))
    // In a list of alternatives the delegation verb applies to each model.
    // Model policy may have masked another candidate with “工具”.
    const request = delegation.exec(before.replace(/(?:[\w.-]+|工具)(?:和|或|与|及|、|\/)$/, ''))
    const prefix = request && before.slice(0, request.index)
    if (request && negative.test(prefix)) continue
    // The model may be the subject of a feature or a file, not the worker.
    if (
      (request && /(?:开发|实现|增加|新增|支持|接入|集成|修复|优化|完善)(?:可|允许)?$/.test(prefix)) ||
      /^(?:api|sdk|模型)(?:的)?(?:功能|配置|接口|文档|适配|支持|调用|接入|测试|集成|报错|错误|异常)/.test(
        after,
      ) ||
      ((!request || /^(?:新建|创建|启动)/.test(request[0])) &&
        artifact.test(after.replace(/^(?:代码)?(?:审查|审核|评审|review)/, '')))
    )
      continue
    if (request || ((!before || /[,:;。]$/.test(before)) && job.test(after))) return true
  }
  return false
}
