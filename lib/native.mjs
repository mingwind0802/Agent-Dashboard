// Local-only proxy for the original Agent Deck UI. server.mjs authenticates
// the browser before invoking either entry point, including websocket upgrades.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { request } from 'node:http'
import { win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { patchRegistry, patchWorker } from '../upstream/apply.mjs'

// WSL owns the process and the private file. Losing our stdin pipe (including
// when Windows exits unexpectedly) also stops this one web server. No socket,
// worker session or user's existing web server is killed.
const bootstrap = String.raw`
import os, select, subprocess, sys, tempfile
binary = subprocess.check_output(["wslpath", "-u", sys.argv[1]], text=True).strip()
token = sys.stdin.buffer.readline().strip()
if len(token) != 64: raise SystemExit(2)
os.umask(0o077)
isolated = sys.argv[2] == "isolated"
with tempfile.TemporaryDirectory(prefix="ad-web-",dir="/tmp") as run:
    if isolated:
        env = dict(HOME=run, PATH="/usr/bin:/bin", LANG="C.UTF-8",
            TMUX_TMPDIR=run, XDG_DATA_HOME=run+"/data", XDG_CACHE_HOME=run+"/cache",
            XDG_CONFIG_HOME=run+"/config", CODEX_HOME=run+"/codex")
    else:
        env = os.environ.copy()
        env["PATH"] = ":".join(env["HOME"]+"/"+s for s in
            (".local/bin",".npm-global/bin",".opencode/bin",".antigravity/bin")) + ":" + env["PATH"]
    env.update(AGENTDECK_SKIP_UPDATE_CHECK="1", AGENTDECK_WEB_BUNDLE="0", DO_NOT_TRACK="1")
    env["PATH"] = os.path.dirname(binary)+":"+env["PATH"]
    with tempfile.NamedTemporaryFile(dir=run, mode="wb") as secret:
        secret.write(token+b"\n")
        secret.flush()
        proc = subprocess.Popen([binary, "-p", "default", "web", "--no-tui", "--listen",
            "127.0.0.1:0", "--token-file", secret.name], stdin=subprocess.DEVNULL, cwd=env["HOME"], env=env)
        try:
            while proc.poll() is None:
                if select.select([sys.stdin], [], [], .4)[0] and not os.read(0, 1): break
        finally:
            if proc.poll() is None:
                proc.terminate()
                try: proc.wait(timeout=4)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait()
`

const unavailable = '本机 Agent Deck Web 未就绪。请确认 Ubuntu WSL、Python 3、tmux 及本机回环转发可用。'
const loopback = '127.0.0.1'
const skipHeaders = new Set([
  'connection',
  'transfer-encoding',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'set-cookie',
  'trailer',
  'upgrade',
  'te',
])

function allowed(req, websocket = false) {
  const { host, origin } = req.headers
  if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(host || '')) return false
  if (!/^\/(?![\\/])/.test(req.url)) return false
  if (websocket || origin || !['GET', 'HEAD'].includes(req.method)) {
    if (origin !== 'http://' + host) return false
  }
  // Allow exactly one Deck session ID. Check the raw target so URL parsing
  // and upstream decoding cannot change the endpoint after authorization.
  if (websocket && !/^\/ws\/session\/[A-Za-z0-9][A-Za-z0-9_.-]{0,159}(?:\?[^#]*)?$/.test(req.url))
    return false
  return true
}

function options(req, { port, token }, ws = false) {
  const host = loopback + ':' + port
  const url = new URL(req.url, 'http://' + host)
  // The outer service authenticates independently. Never forward a browser
  // cookie, user-provided credential, forwarding header or arbitrary origin.
  if (url.searchParams.has('token')) url.searchParams.delete('token')
  const headers = {
    host,
    authorization: 'Bearer ' + token,
    origin: 'http://' + host,
    'accept-encoding': 'identity',
  }
  const names = ['accept', 'content-type', 'content-length', 'last-event-id', 'user-agent']
  if (ws) {
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
    names.push(
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
    )
  }
  for (const name of names) if (req.headers[name]) headers[name] = req.headers[name]
  return {
    hostname: loopback,
    port,
    method: req.method,
    path: url.pathname + url.search,
    headers,
    agent: false,
  }
}

// Loopback forwarding can lag the WSL bind. Probe the public JS, without a
// credential, before sending a bearer header to this ephemeral port.
async function ready(port) {
  return new Promise((resolve) => {
    const probe = request(
      { hostname: loopback, port, path: '/static/app/paneRegistry.js', agent: false },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (body.length < 65536) body += chunk
        })
        res.on('end', () => resolve(res.statusCode === 200 && body.includes('export const PANES = {')))
        res.on('error', () => resolve(false))
      },
    )
    probe.once('error', () => resolve(false))
    probe.setTimeout(1500, () => probe.destroy())
    probe.end()
  })
}

export class Native {
  #binary
  #isolated
  #starting
  #child
  #sockets = new Set()
  #closed = false
  constructor({ binary, isolated = false }) {
    this.#binary = binary
    this.#isolated = isolated
  }

  async #boot() {
    if (this.#closed || !win32.isAbsolute(this.#binary || '')) throw Error(unavailable)
    const token = randomBytes(32).toString('hex')
    const child = spawn(
      win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe'),
      [
        '-d',
        'Ubuntu',
        '--exec',
        '/usr/bin/python3',
        '-I',
        '-u',
        '-c',
        bootstrap,
        this.#binary,
        this.#isolated ? 'isolated' : 'normal',
      ],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] },
    )
    this.#child = child
    child.stdin.on('error', () => {})
    const stopped = () => {
      if (this.#child !== child) return
      this.#child = null
      this.#starting = null
    }
    child.once('close', stopped)
    child.once('error', stopped)
    try {
      const port = await new Promise((resolve, reject) => {
        let buf = ''
        const fail = () => {
          clearTimeout(timer)
          reject(Error(unavailable))
        }
        const timer = setTimeout(fail, 24000)
        child.once('error', fail)
        child.once('close', fail)
        const onData = (data) => {
          buf = (buf + data.toString()).slice(-8192)
          const match = /Web server: http:\/\/127\.0\.0\.1:(\d{1,5})[\/\r\n]/.exec(buf)
          if (match && Number(match[1])) {
            clearTimeout(timer)
            child.stdout.off('data', onData)
            child.stdout.resume() // Keep draining Deck logs for the lifetime of the server.
            resolve(Number(match[1]))
          }
        }
        child.stdout.on('data', onData)
        child.stdin.write(token + '\n')
      })
      for (let i = 0; i < 22 && this.#child === child && !this.#closed; ++i) {
        if (await ready(port)) return { port, token }
        await delay(150)
      }
      throw Error(unavailable)
    } catch {
      child.stdin.end()
      stopped()
      throw Error(unavailable)
    }
  }
  #instance() {
    if (this.#closed) return Promise.reject(Error(unavailable))
    return (this.#starting ||= this.#boot())
  }
  #track(socket) {
    this.#sockets.add(socket)
    socket.once('close', () => this.#sockets.delete(socket))
  }

  async forward(req, res) {
    if (!allowed(req)) {
      res.writeHead(403)
      res.end()
      return
    }
    const fail = () => {
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) return res.destroy()
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(unavailable)
    }
    try {
      const opts = options(req, await this.#instance())
      if (res.destroyed) return
      const upstream = request(opts, (response) => {
        const headers = Object.fromEntries(
          Object.entries(response.headers).filter(([k]) => !skipHeaders.has(k)),
        )
        const name = opts.path.split('?')[0]
        const patch =
          name === '/static/app/paneRegistry.js' ? patchRegistry : name === '/sw.js' ? patchWorker : null
        response.on('error', fail)
        if (patch && response.statusCode === 200 && req.method === 'GET') {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            body += chunk
          })
          response.on('end', () => {
            try {
              const js = patch(body)
              delete headers.etag
              delete headers['last-modified']
              headers['cache-control'] = 'no-store'
              headers['content-length'] = Buffer.byteLength(js)
              res.writeHead(200, headers)
              res.end(js)
            } catch {
              fail()
            }
          })
        } else {
          res.writeHead(response.statusCode, headers)
          res.flushHeaders()
          response.pipe(res)
        }
      })
      upstream.once('socket', (socket) => this.#track(socket))
      upstream.once('error', fail)
      res.once('close', () => upstream.destroy())
      req.pipe(upstream)
    } catch {
      fail()
    }
  }

  async upgrade(req, socket, head) {
    if (!allowed(req, true)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    socket.on('error', () => socket.destroy())
    try {
      const opts = options(req, await this.#instance(), true)
      if (socket.destroyed) return
      const upstream = request(opts)
      upstream.once('error', () => socket.destroy())
      upstream.once('response', (response) => {
        response.resume()
        socket.end('HTTP/1.1 ' + response.statusCode + ' Rejected\r\nConnection: close\r\n\r\n')
      })
      upstream.once('upgrade', (response, peer, extra) => {
        this.#track(peer)
        peer.on('error', () => socket.destroy())
        peer.once('close', () => socket.destroy())
        socket.once('close', () => peer.destroy())
        if (socket.destroyed) return peer.destroy()
        const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket']
        for (const key of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
          if (response.headers[key]) lines.push(key + ': ' + response.headers[key])
        }
        socket.write(lines.join('\r\n') + '\r\n\r\n')
        if (head?.length) peer.write(head)
        if (extra.length) socket.write(extra)
        peer.pipe(socket).pipe(peer)
      })
      upstream.end()
    } catch {
      socket.destroy()
    }
  }

  close() {
    this.#closed = true
    this.#child?.stdin.end()
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
  }
}
