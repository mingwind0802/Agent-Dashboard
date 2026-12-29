import { stripVTControlCharacters } from 'node:util'
import { createHash } from 'node:crypto'
import { redact } from './history.mjs'

// A question is a display hint, never permission to act. A trailing question
// mark in a pane may belong to an old reply, a quoted prompt or the user.
function questionText(task) {
  if (task?.status !== 'waiting' || task.linked || task.connectionError || task.held) return ''
  const stage = task.stages?.at(-1)
  if (
    !stage?.key ||
    !['plan', 'work'].includes(stage.role) ||
    !['idle', 'waiting'].includes(stage.status) ||
    stage.finished ||
    stage.detached ||
    stage.sendPending ||
    typeof stage.output !== 'string'
  )
    return ''
  const lines = stripVTControlCharacters(stage.output)
    .split('\n')
    .map((line) => line.replace(/^[•●◆◇▸*\s│┃]+|[│┃\s]+$/g, ''))
    .filter((line) => line && !/^[›❯>]$/.test(line))
  const start = lines.lastIndexOf('ASK-' + stage.key)
  if (start < 0 || lines.at(-1) !== 'ENDASK-' + stage.key) return ''
  const question = lines.slice(start + 1, -1).join(' ')
  if (
    question.length > 240 ||
    !/[\p{L}\p{N}].*[?？]$/u.test(question) ||
    /\b(?:PLAN|DONE|END|ASK|ENDASK)-|https?:\/\/|```|~~~/i.test(question)
  )
    return ''
  return question
}

export function decisionQuestion(task) {
  return redact(questionText(task))
}

// A version, not an authorization. Compare the full question before redaction,
// so two distinct questions with an identical excerpt cannot share a reply.
export function decisionKey(task) {
  const question = questionText(task)
  const stage = task?.stages?.at(-1)
  if (!question || !task.id || !stage?.id) return ''
  return createHash('sha256')
    .update(
      JSON.stringify([
        task.id,
        task.hostId,
        task.path,
        stage.id,
        stage.tool,
        stage.role,
        stage.key,
        stage.conversationId,
        question,
      ]),
    )
    .digest('hex')
}

export function attentionFor(task) {
  if (!task || ['done', 'stopped'].includes(task.status)) return ''
  if (['dispatchBlocked', 'reviewBlocked'].includes(task.status)) return 'verify'
  if (task.status === 'error' && task.held === false && task.stages?.at(-1)?.detached) return ''
  if (task.connectionError || task.status === 'error') return 'verify'
  if (task.status === 'review') return 'decision'
  if (task.status === 'waiting') return decisionQuestion(task) ? 'decision' : 'verify'
  // An attached session has no delivery contract. Idle alone is normal.
  if (task.linked && ['waiting', 'error'].includes(task.stages?.at(-1)?.status)) return 'verify'
  return ''
}
