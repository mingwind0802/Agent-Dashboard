import { constants, createPublicKey, verify } from 'node:crypto'

// Only Cloudflare Access application assertions for the configured personal account.
// https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const keyId = /^[A-Za-z0-9_-]{1,128}$/
const decoder = new TextDecoder('utf-8', { fatal: true })
const cacheMs = 5 * 60_000
const refreshInterval = 30_000

function field(value) {
  if (typeof value !== 'string' || !/^[\x20-\x7e]+$/.test(value)) return ''
  return value.trim().toLowerCase()
}

export function normalizeRemoteConfig(config) {
  const origin = field(config?.origin).replace(/\/$/, '')
  const team = field(config?.team)
  const aud = field(config?.aud)
  const email = field(config?.email)
  const host = /^https:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev$/.exec(origin)
  if (!host || !label.test(host[1]) || !label.test(host[2]))
    throw Error('请填写固定的 HTTPS 地址，例如 https://dashboard.example.workers.dev')
  if (!label.test(team)) throw Error('请填写 Cloudflare 团队短名，不含域名和路径。')
  if (!/^[a-f0-9]{64}$/.test(aud)) throw Error('请填写 Access 应用的 64 位十六进制 AUD 标签。')
  const address = /^([a-z0-9_+.%'-]{1,64})@([a-z0-9.-]+)$/.exec(email)
  if (
    !address ||
    email.length > 254 ||
    address[1].startsWith('.') ||
    address[1].endsWith('.') ||
    email.includes('..') ||
    !address[2].includes('.') ||
    !address[2].split('.').every((part) => label.test(part))
  )
    throw Error('请填写唯一允许登录的完整邮箱地址。')
  return { origin, team, aud, email }
}

function check(condition) {
  if (!condition) throw Error('Cloudflare Access 身份验证失败。')
}

function decode(part) {
  check(/^[A-Za-z0-9_-]+$/.test(part))
  const bytes = Buffer.from(part, 'base64url')
  check(bytes.toString('base64url') === part)
  return bytes
}

async function loadKeys(fetcher, issuer) {
  const response = await fetcher(issuer + '/cdn-cgi/access/certs', {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
    cache: 'no-store',
  })
  check(response.status === 200 && !response.redirected)
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    size += chunk.length
    check(size <= 64 * 1024)
    chunks.push(chunk)
  }
  const { keys } = JSON.parse(decoder.decode(Buffer.concat(chunks)))
  check(Array.isArray(keys) && keys.length > 0 && keys.length <= 16)
  const result = new Map()
  for (const jwk of keys) {
    check(typeof jwk.kid === 'string' && keyId.test(jwk.kid) && !result.has(jwk.kid))
    check(jwk.kty === 'RSA' && jwk.alg === 'RS256' && jwk.use === 'sig')
    const key = createPublicKey({ key: jwk, format: 'jwk' })
    check(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength >= 2048)
    result.set(jwk.kid, key)
  }
  return result
}

export function createAccessVerifier(config, { fetcher = fetch, now = Date.now } = {}) {
  const { team, aud, email } = normalizeRemoteConfig(config)
  const issuer = 'https://' + team + '.cloudflareaccess.com'
  let keys = new Map(),
    expires = 0,
    retryAt = 0,
    pending

  async function getKey(kid) {
    const time = now()
    if (time < expires && keys.has(kid)) return keys.get(kid)
    // A new key ID may signal rotation. Share one refresh across all unknown IDs,
    // including on network failure, and never extend an expired key on error.
    if (!pending) {
      check(time >= retryAt)
      retryAt = time + refreshInterval
      pending = loadKeys(fetcher, issuer)
        .then((next) => {
          keys = next
          expires = now() + cacheMs
        })
        .finally(() => {
          pending = undefined
        })
    }
    await pending
    check(keys.has(kid))
    return keys.get(kid)
  }

  return async function verifyAccess(token) {
    try {
      check(typeof token === 'string' && token.length <= 16_384)
      const parts = token.split('.')
      check(parts.length === 3 && parts[0].length <= 1024)
      const [header, payload, signature] = parts.map(decode)
      const h = JSON.parse(decoder.decode(header))
      check(h.alg === 'RS256' && h.typ === 'JWT' && typeof h.kid === 'string' && keyId.test(h.kid))
      check(Object.keys(h).every((name) => ['typ', 'kid', 'alg'].includes(name)))
      const key = await getKey(h.kid)
      check(
        verify(
          'sha256',
          Buffer.from(parts[0] + '.' + parts[1]),
          {
            key,
            padding: constants.RSA_PKCS1_PADDING,
          },
          signature,
        ),
      )

      const p = JSON.parse(decoder.decode(payload))
      const seconds = Math.floor(now() / 1000)
      check(p.type === 'app' && p.iss === issuer && Array.isArray(p.aud) && p.aud.includes(aud))
      check([p.exp, p.iat, p.nbf].every(Number.isSafeInteger))
      check(p.exp > seconds && p.iat > 0 && p.iat <= seconds && p.nbf > 0 && p.nbf <= seconds)
      check(typeof p.sub === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(p.sub))
      check(!Object.hasOwn(p, 'common_name') && !p.service_token_id && !p.service_token_status)
      check(typeof p.email === 'string' && /^[!-~]+$/.test(p.email) && p.email.toLowerCase() === email)
      return { sub: p.sub, email, exp: p.exp }
    } catch {
      // Never echo JWT fragments, the signing endpoint, or parser details.
      throw Error('Cloudflare Access 身份验证失败。')
    }
  }
}
