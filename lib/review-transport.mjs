import http from 'node:http'
import https from 'node:https'

// Keep only a known category. A gateway may echo its bearer token, user data
// or arbitrary text in an error. Never pass that text to the dashboard.
async function unsupportedClient(res) {
  try {
    let size = 0
    const chunks = []
    for await (const chunk of res) {
      size += chunk.length
      if (size > 8192) return false
      chunks.push(chunk)
    }
    const error = JSON.parse(Buffer.concat(chunks).toString('utf8')).error
    return (
      error?.code === 'abuse_rule_rejected' &&
      typeof error.message === 'string' &&
      /不支持当前工具/.test(error.message)
    )
  } catch {
    return false
  }
}

// Review traffic originates on this Windows host. Use a fresh connection
// manager rather than the global fetch dispatcher or global proxy agents.
export function directReviewRequest(endpoint, { method, headers, signal, body }) {
  const url = new URL(endpoint)
  const secure = url.protocol === 'https:'
  if (
    (!secure &&
      (url.protocol !== 'http:' || !/^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname))) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    method !== 'POST'
  )
    throw Error('Invalid review destination')
  const transport = secure ? https : http
  return new Promise((resolve, reject) => {
    const agent = new transport.Agent({ keepAlive: false, proxyEnv: {} })
    const req = transport.request(
      url,
      {
        agent,
        method,
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body), 'Accept-Encoding': 'identity' },
        signal,
        rejectUnauthorized: true,
      },
      (res) => {
        const status = res.statusCode
        const ok = status >= 200 && status < 300
        // Do not follow redirects or include a provider error body in app logs.
        const response = { ok, status, url: endpoint, redirected: false }
        if (status === 403) {
          unsupportedClient(res).then((clientDenied) => resolve({ ...response, clientDenied }))
        } else {
          if (!ok) res.destroy()
          resolve({ ...response, body: ok ? res : undefined })
        }
      },
    )
    req.once('error', reject)
    req.end(body)
  })
}
