// A terminal note or project name must not match part of another identifier.
export function contains(text, name) {
  if (!name) return false
  const lhs = /^[a-z0-9]/i.test(name) ? '(?<![a-z0-9_.-])' : ''
  const rhs = /[a-z0-9]$/i.test(name) ? '(?![a-z0-9_.-])' : ''
  return new RegExp(lhs + name.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&') + rhs, 'i').test(text)
}

// T001 is the displayed identifier. Keep short forms such as “T2 进度”
// in addressing positions without treating “增加 T4 显卡支持” as a task.
export function taskRefs(text) {
  const refs = []
  for (const match of text.matchAll(/\bT\d{1,8}\b/gi)) {
    const before = text.slice(Math.max(0, match.index - 48), match.index).trimEnd()
    if (
      match[0].length >= 4 ||
      !before ||
      /(?:#|任务|编号|追问|问问|转告|发给|派给|交给|让|请|把|给|确认|批准|取消|停止|终止|查看|查询|汇总|看看|比较|对比|继续|接着|和|与|及|、|[,，:：]|\b(?:task|ask|tell|check|approve|cancel|stop))$/i.test(before) ||
      /^(?:的)?(?:进度|进展|状态|情况|回复)/.test(text.slice(match.index + match[0].length).trimStart())
    )
      refs.push(match[0].toUpperCase())
  }
  return refs
}

// H5, h1 and H100 also occur in ordinary project goals. Only treat an H
// token as a destination in a reference, query or addressing position.
export function historyRefs(text) {
  const refs = new Set()
  for (const match of text.matchAll(/\bH[1-9]\d{0,11}\b/gi)) {
    const before = text.slice(Math.max(0, match.index - 80), match.index).trimEnd()
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 60).trimStart()
    const addressed =
      /(?:#|会话|历史|终端|编号|追问|问问|转告|发给|派给|派发给|派到|交给|转交给)(?:\s+[a-z0-9_.@-]+)?$/i.test(before)
    const subject =
      /(?:^|让(?:\s+[a-z0-9_.@-]+)?|把|将|请|叫|给|查看|查询|看看|查一下|对比|比较|汇总|总结|读取|回顾|继续|接着)$/i.test(before)
    const list = refs.size && /H\d+\s*(?:和|与|及|、|,|，)?$/i.test(before)
    const query = /^(?:的)?(?:进度|进展|状态|情况|回复)(?:如何|呢|怎么样)?[?？。！!]*$/.test(after)
    if (
      addressed ||
      list ||
      query ||
      (subject &&
        /^(?:$|[·,，:：。!！?？、]|(?:和|与|及)?\s*[HT]\d|(?:的)?(?:会话|历史|记录|上下文|工作|任务|进度|进展|状态|情况|目标|回复|结果)|转交给|交给|转给|移交给|在做|在忙|在干|现在|最近|怎么样|怎么了|如何|呢|请|帮我|给我|告诉我|解释|排查|继续|接着|重试|重新|修复|修改|核对|检查|执行|实现|处理|补充|更新|报告|汇报|做|回答|分析)/i.test(after))
    )
      refs.add(match[0].toUpperCase())
  }
  return [...refs]
}
