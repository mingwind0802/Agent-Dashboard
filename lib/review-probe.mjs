import { randomBytes } from 'node:crypto'
import { reviewError } from './deepseek.mjs'

// Test only the saved destination via the production review adapter.
// Never use a caller-supplied prompt, URL, key, task or code sample.
const pending = new WeakSet()
export async function probeReview(provider) {
  if (pending.has(provider)) throw reviewError('CONFIG', '正在测试审查连接，请稍候。')
  const { configured, model, protocol = 'openai', client = 'direct' } = provider.status()
  if (!configured) throw reviewError('CONFIG', '请先填写密钥并保存。')
  pending.add(provider)
  const start = Date.now()
  try {
    const nonce = randomBytes(8).toString('hex')
    const answer = await provider.probe({
      prompt: '连接测试。只返回以下 JSON 对象，不加解释或代码块。' + JSON.stringify({ probe: nonce }),
      signal: AbortSignal.timeout(60000),
    })
    let obj
    try {
      obj = JSON.parse(answer)
    } catch {}
    if (obj?.probe !== nonce)
      throw reviewError('PROVIDER', '已连接，但没有收到本次测试要求的 JSON。请核对协议、模型和网关。')
    return { ok: true, model, protocol, client, elapsedMs: Date.now() - start }
  } finally {
    pending.delete(provider)
  }
}
