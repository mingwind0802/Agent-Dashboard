'use strict'
const { request } = require('node:http')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')
const { createHmac, timingSafeEqual } = require('node:crypto')

const operations = new Set(['poll', 'check', 'ack', 'bind'])
// A grant waits for history and code in parallel (up to 30s), then the
// final foreground process scan (22s). Allow time for local IPC on each end.
const checkTimeout = 60_000
function sign(key, message) {
  return createHmac('sha256', key).update(message).digest('hex')
}
function verify(key, signature, raw, proof) {
  return (
    typeof proof === 'string' &&
    /^[a-f0-9]{64}$/.test(proof) &&
    timingSafeEqual(Buffer.from(sign(key, signature + '\n' + raw), 'hex'), Buffer.from(proof, 'hex'))
  )
}

// Use a single purpose credential. No browser cookie or browser login key
// is ever read. Neither the workspace nor the remote host controls the URL.
async function call(op, data) {
  if (!operations.has(op) || !process.env.LOCALAPPDATA) throw Error('无效连接')
  const key = (
    await readFile(join(process.env.LOCALAPPDATA, 'AgentDeckDispatch', 'vscode.key'), 'utf8')
  ).trim()
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('接入凭据未就绪')
  const body = JSON.stringify(data)
  const stamp = String(Date.now())
  const signature = sign(key, op + '\n' + stamp + '\n' + body)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: 8765,
        method: 'POST',
        agent: false,
        path: '/dispatch/vscode/' + op,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: 'Bearer ' + signature,
          'X-Deck-Time': stamp,
        },
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('error', reject)
        res.on('data', (chunk) => {
          if ((size += chunk.length) > 512 * 1024) {
            res.destroy(Error('响应过长'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode !== 200 || !verify(key, signature, raw, res.headers['x-deck-proof'])) {
            reject(Error('本机调度台未通过校验'))
            return
          }
          try {
            resolve(JSON.parse(raw))
          } catch {
            reject(Error('调度台响应无法识别'))
          }
        })
      },
    )
    const timeout = op === 'poll' ? 8000 : op === 'check' ? checkTimeout : op === 'bind' ? 25000 : 15000
    const timer = setTimeout(() => req.destroy(Error('调度台响应超时')), timeout)
    req.on('close', () => clearTimeout(timer))
    req.on('error', reject)
    req.end(body)
  })
}
module.exports = { call, sign, verify, checkTimeout }
