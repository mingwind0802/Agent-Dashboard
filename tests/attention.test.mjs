import test from 'node:test'
import assert from 'node:assert/strict'
import { attentionFor, decisionQuestion } from '../lib/attention.mjs'

const prompt = 'ASK-current\n要保留旧接口吗？\nENDASK-current'
const waiting = (stage = {}, task = {}) => ({
  status: 'waiting',
  stages: [{ key: 'current', role: 'work', status: 'idle', output: prompt, ...stage }],
  ...task,
})

test('a plan or a current, complete question is a decision; a dropped connection wins', () => {
  assert.equal(attentionFor({ status: 'review' }), 'decision')
  assert.equal(attentionFor(waiting()), 'decision')
  const plan = waiting({
    role: 'plan',
    status: 'waiting',
    output: '● ASK-current\r\n│ \x1b[32m是否兼容旧版本?\x1b[0m │\r\nENDASK-current\n› ',
  })
  assert.equal(decisionQuestion(plan), '是否兼容旧版本?')
  assert.equal(attentionFor(plan), 'decision')
  for (const t of [plan, { status: 'review' }, { status: 'executing' }]) {
    assert.equal(attentionFor({ ...t, connectionError: '离线' }), 'verify')
  }
  const sensitive = waiting({ output: prompt.replace('要保留', 'password=example 要保留') })
  assert.doesNotMatch(decisionQuestion(sensitive), /example/)
})

test('idle gaps, stale output, untrusted echoes and incomplete questions need verification', () => {
  for (const change of [
    { output: '用户在问是否已完成？' },
    { output: 'ASK-current\n要继续吗？' },
    { output: 'ASK-current\n已完成\nENDASK-current' },
    { output: prompt + '\n用户已回应' },
    { output: prompt + '\nDONE-current\n完成了\nEND-current' },
    { output: prompt.replace('要保留', 'https://example.test 要保留') },
    { key: 'next' },
    { role: 'watch' },
    { status: 'running' },
    { sendPending: true },
    { finished: '2026-01-01' },
    { detached: true },
  ]) {
    assert.equal(decisionQuestion(waiting(change)), '')
    assert.equal(attentionFor(waiting(change)), 'verify')
  }
  assert.equal(attentionFor({ status: 'waiting' }), 'verify')
  assert.equal(attentionFor(waiting({}, { status: 'executing' })), '')
  assert.equal(attentionFor(waiting({}, { linked: true })), 'verify')
})

test('only the last linked stage signals a possible blocker, not an idle or merely connected session', () => {
  const linked = (status) => ({
    status: 'observing',
    linked: true,
    stages: [{ status: 'error' }, { status }],
  })
  for (const status of ['waiting', 'error']) assert.equal(attentionFor(linked(status)), 'verify')
  for (const status of ['idle', 'running', 'unknown']) assert.equal(attentionFor(linked(status)), '')
  assert.equal(attentionFor({ status: 'connected' }), '')
  assert.equal(attentionFor({ status: 'error', held: true }), 'verify')
})

test('old errors, detached releases and delivered tasks do not return to the decision list', () => {
  for (const status of ['done', 'stopped']) {
    assert.equal(attentionFor(waiting({}, { status, linked: true, connectionError: '旧错误' })), '')
  }
  assert.equal(attentionFor(waiting({ detached: true }, { status: 'error', held: false })), '')
  assert.equal(attentionFor({ status: 'queued' }), '')
  assert.equal(attentionFor(), '')
})
