// The private destination is a single HTTP *Service* binding, never a URL
// supplied by a visitor. Workers VPC uses this hostname as the HTTP Host.
const target = 'http://dashboard.internal'
const publicOrigin =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/
const cookieName = '__Host-ad_device'
const files = new Map([
  ['/dispatch/', 'text/html'],
  ['/dispatch/app.js', 'text/javascript'],
  ['/dispatch/ui.css', 'text/css'],
  ['/dispatch/brand.svg', 'image/svg+xml'],
  ['/dispatch/dispatch.svg', 'image/svg+xml'],
])
const routes = new Set(
  [
    'state',
    'pair',
    'logout',
    'sideRead',
    'sideAsk',
    'askReply',
    'send',
    'approve',
    'answerDecision',
    'acceptDelivery',
    'sync',
    'checkpoint',
  ].map((op) => '/dispatch/api/' + op),
)
const policy = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
}
const failure = (status, error) => Response.json({ error }, { status, headers: policy })

async function readBody(request) {
  const limit = 32000
  if (Number(request.headers.get('Content-Length')) > limit) return null
  const reader = request.body?.getReader()
  if (!reader) return null
  const bytes = new Uint8Array(limit)
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return bytes.subarray(0, size)
    if (size + value.length > limit) {
      await reader.cancel()
      return null
    }
    bytes.set(value, size)
    size += value.length
  }
}

function deviceCookie(value) {
  const fields = value.split(';').map((field) => field.trim())
  const [pair, ...attrs] = fields
  const token = pair.slice(cookieName.length + 1)
  const maxAge = attrs.find((field) => /^Max-Age=\d{1,9}$/i.test(field))
  if (!pair.startsWith(cookieName + '=') || !maxAge) return null
  const seconds = Number(maxAge.split('=')[1])
  if (seconds === 0 ? token !== '' : !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
  return pair + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + seconds
}

async function handle(request, env, ctx) {
  const origin = env.PUBLIC_ORIGIN
  const { pathname } = new URL(request.url)
  const { method, headers } = request
  const assertion = headers.get('Cf-Access-Jwt-Assertion')
  // Require Access on the directly invoked Worker even before the tunnel
  // is connected. The local server independently verifies the signed JWT.
  if (
    !ctx?.access ||
    !assertion ||
    assertion.length > 16384 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(assertion)
  )
    return failure(403, '需要通过 Cloudflare Access 验证身份。')
  if (
    !publicOrigin.test(origin) ||
    request.url !== origin + pathname ||
    headers.has('Upgrade') ||
    headers.has('Content-Encoding')
  )
    return failure(403, '入口无效。')
  const from = headers.get('Origin')
  const post = method === 'POST'
  if ((from !== null || post) && from !== origin) return failure(403, '来源无效。')
  if (post && headers.has('Sec-Fetch-Site') && headers.get('Sec-Fetch-Site') !== 'same-origin')
    return failure(403, '仅允许同源操作。')
  if (method === 'GET' && pathname === '/')
    return new Response(null, { status: 302, headers: { ...policy, Location: '/dispatch/' } })
  if (post ? !routes.has(pathname) : method !== 'GET' || !files.has(pathname))
    return failure(404, '远程入口未开放该功能。')
  if (post && headers.get('Content-Type') !== 'application/json') return failure(415, '仅支持 JSON 请求。')
  if (!env.DASHBOARD) return failure(503, '已通过 Access，尚未绑定调度台服务。')

  const upstream = new Headers({
    'Cf-Access-Jwt-Assertion': assertion,
    'X-Dashboard-Origin': origin,
  })
  if (from) upstream.set('Origin', from)
  const credentials = (headers.get('Cookie') || '')
    .split(/;\s*/)
    .filter((c) => c.startsWith(cookieName + '='))
  if (credentials.length > 1) return failure(403, '设备凭据重复。')
  if (credentials.length) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credentials[0].slice(cookieName.length + 1)))
      return failure(403, '设备凭据无效。')
    upstream.set('Cookie', credentials[0])
  }
  let body
  if (post) {
    upstream.set('Content-Type', 'application/json')
    body = await readBody(request)
    if (!body) return failure(413, '请求体缺失或超过 32000 字节。')
  }
  // Never follow an origin redirect with credentials, and never repeat a
  // write when the tunnel fails after the dashboard has received it.
  const result = await env.DASHBOARD.fetch(target + pathname, {
    method,
    body,
    headers: upstream,
    redirect: 'manual',
    signal: AbortSignal.timeout(110000),
  })
  const type = result.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
  const expected = post || !result.ok ? 'application/json' : files.get(pathname)
  if ((result.status >= 300 && result.status < 400) || type !== expected)
    return failure(502, '调度台响应异常，请核对连接与操作状态。')
  const outbound = new Headers({ ...policy, 'Content-Type': expected + '; charset=utf-8' })
  const csp = result.headers.get('Content-Security-Policy')
  if (csp) outbound.set('Content-Security-Policy', csp)
  if (pathname === '/dispatch/api/pair' || pathname === '/dispatch/api/logout') {
    const cookie = deviceCookie(result.headers.get('Set-Cookie') || '')
    if (cookie) outbound.set('Set-Cookie', cookie)
    else if (result.ok) return failure(502, '未收到有效设备凭据，请检查配对状态。')
  }
  return new Response(result.body, { status: result.status, headers: outbound })
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx)
    } catch {
      return failure(502, '与调度台的连接中断。请先核对任务状态，避免重复提交。')
    }
  },
}
