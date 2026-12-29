import { createHash } from 'node:crypto'

const present = (value) => typeof value === 'string' && value.trim().length > 0

// Old history has no explicit pending flag. A display name, an excerpt or
// merely being 'done' cannot create an acceptance request for such a task.
export function deliveryKey(t) {
  if (t?.status !== 'done' || t.deliveryPending !== true || t.acceptedAt || t.linked || t.held) return ''
  const s = t.stages?.at(-1)
  if (
    t.audit &&
    (!t.audit.version ||
      t.audit.turn !== s?.key ||
      (t.audit.state !== 'unchanged' &&
        (t.audit.state !== 'passed' ||
          t.audit.rounds?.at(-1)?.verdict !== 'pass' ||
          t.audit.rounds.at(-1).version !== t.audit.version ||
          t.audit.rounds.at(-1).turn !== s?.key)))
  )
    return ''
  if (
    s?.role !== 'work' ||
    s.detached ||
    s.sendPending ||
    s.tool !== t.tool ||
    s.result !== t.summary ||
    ![t.id, t.hostId, t.path, s.tool, s.id, s.key, s.finished, s.result].every(present)
  )
    return ''
  const version = [
    t.id,
    t.hostId,
    t.path,
    t.workRole,
    s.tool,
    s.id,
    s.conversationId,
    s.key,
    s.finished,
    s.result,
    t.audit?.version,
    t.audit?.key,
  ]
  return createHash('sha256').update(JSON.stringify(version)).digest('hex')
}
