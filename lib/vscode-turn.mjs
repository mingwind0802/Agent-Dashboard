import { createHash } from 'node:crypto'

const keyPattern = /^[0-9a-f]{12,64}$/
const changed = () => ({ state: 'changed' })

export function turnInstruction(key) {
  if (typeof key !== 'string' || !keyPattern.test(key)) throw Error('无效的交付标记。')
  return ' 不要合并或发布。完成后报告结果和测试，仅在最终答复最后单独一行写 完成标记' + key
}

// The first new row must be our exact submission. Never search ahead for a
// similar request, or back from the end for a previously completed answer.
export function readTurn(history, watch) {
  const { ref, origin, tool, conversationId, baseline, text, key, submission } = watch || {}
  const marker = '完成标记' + key
  if (
    !ref ||
    !origin ||
    !conversationId ||
    !['codex', 'antigravity'].includes(tool) ||
    !Number.isSafeInteger(baseline) ||
    baseline < 0 ||
    typeof key !== 'string' ||
    !keyPattern.test(key) ||
    (submission === undefined
      ? typeof text !== 'string' || !text.startsWith('# 项目经理转交 ') || !text.includes(marker)
      : !/^[a-f0-9]{64}$/.test(submission))
  )
    return changed()

  const row = history.find(origin, tool, conversationId)
  if (
    !row ||
    row.ref !== ref ||
    row.origin !== origin ||
    row.uuid !== conversationId ||
    row.tool !== (tool === 'antigravity' ? 'agy' : 'codex') ||
    ['manager', 'subagent', 'internal'].includes(row.source) ||
    /\/agent-deck-dispatch\/manager(?:\/|$)/.test(row.path?.replaceAll('\\', '/') || '') ||
    !Number.isSafeInteger(row.count) ||
    row.count < baseline
  )
    return changed()
  if (row.count === baseline) return { state: 'waiting' }

  let tail
  for (let end = row.count; end > baseline;) {
    const limit = Math.min(100, end - baseline)
    const page = history.read({ ref, before: end + 1, limit, includePhase: true })
    if (page.count !== undefined && page.count !== row.count) return changed()
    if (page.ref !== undefined && page.ref !== ref) return changed()
    if (!Array.isArray(page.messages) || page.messages.length !== limit) return changed()
    for (let i = limit - 1; i >= 0; i--, end--) {
      const m = page.messages[i]
      if (m?.seq !== end || typeof m.text !== 'string' || !m.text.trim()) return changed()
      if (end === baseline + 1) {
        if (
          m.role !== 'user' ||
          !m.text.includes(marker) ||
          (submission ? !history.matchesSubmission(ref, m, submission) : m.text.trim() !== text)
        )
          return changed()
      } else {
        if (m.role !== 'assistant') return changed()
        if (!tail) tail = m
      }
    }
  }
  if (!tail || tail.phase === 'commentary') return { state: 'working' }
  if (tail.phase && !['final', 'final_answer'].includes(tail.phase)) return changed()

  const body = tail.text.trim().replaceAll('\r\n', '\n')
  const lines = body.split('\n')
  const complete = lines.at(-1) === marker && body.indexOf(marker) === body.length - marker.length
  const result = complete ? lines.slice(0, -1).join('\n').trim() : body
  if (!result) return { state: 'working' }
  const version = createHash('sha256')
    .update(JSON.stringify([origin, tool, conversationId, ref, baseline, submission || text, key, tail.seq, body]))
    .digest('hex')
  return { state: complete ? 'final' : 'working', seq: tail.seq, version, result }
}
