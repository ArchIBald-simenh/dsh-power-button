#!/usr/bin/env node
/**
 * dsh-power-button 离线自测（不碰正在运行的 dsh：不需要重启、不发真关机/重启请求）。
 *   A. 宿主路由单元测试（假 ctx + 假 req/res）
 *   B. restart-worker 真进程 E2E（假旧进程 + 假新 dsh 服务，隔离端口与临时目录）
 *   C. 客户端状态机与手势（lite-react 迷你 React + 假 DOM + 虚拟时钟驱动真实 lib/client.js）
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClock, createDom, createMiniReact, findAll, flushMicrotasks, textOf } from './lite-react.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const CLIENT_FILE = join(ROOT, 'lib', 'client.js')
const WORKER_FILE = join(ROOT, 'lib', 'restart-worker.mjs')

const results = []
function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail: detail === undefined ? '' : String(detail) })
  if (!condition) console.error(`  ✗ ${name}${detail ? ' — ' + detail : ''}`)
  else console.log(`  ✓ ${name}`)
}

/* ══════════════════════════ A. 宿主路由单元测试 ══════════════════════════ */

function makeReq(over = {}) {
  const headers = { host: '127.0.0.1:3080', ...(over.headers || {}) }
  return { method: over.method || 'GET', headers, socket: { remoteAddress: over.remote === undefined ? '127.0.0.1' : over.remote } }
}

function makeRes() {
  const res = { status: 0, headers: {}, body: '', writeHead(code, h) { res.status = code; res.headers = h || {} }, end(text) { res.body = text === undefined ? '' : String(text) } }
  return res
}

function callHandler(handler, req) {
  const res = makeRes()
  handler(req, res)
  let body = null
  try { body = JSON.parse(res.body) } catch { body = null }
  return { status: res.status, headers: res.headers, body, raw: res.body }
}

function buildHost(exitFn, port = 3999) {
  const routes = new Map()
  const effects = []
  const webServer = {
    port,
    register(route) {
      routes.set(route.path, { kind: route.kind, handler: route.handler })
      return () => { routes.delete(route.path) }
    },
  }
  const child = {
    webServer,
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'appExit' && typeof exitFn === 'function') return exitFn
      return undefined
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return dispose
    },
  }
  const root = {
    inject(deps, cb) {
      if (!Array.isArray(deps) || !deps.includes('webServer')) throw new Error('unexpected deps')
      cb(child)
      return {}
    },
    get(name) {
      if (name === 'appExit' && typeof exitFn === 'function') return exitFn
      return undefined
    },
  }
  return { root, routes, effects, webServer }
}

const POST = (headers = {}) => ({ method: 'POST', headers: { 'x-dsh-power': '1', origin: 'http://127.0.0.1:3080', ...headers } })

async function hostTests() {
  console.log('A. 宿主路由单元测试')
  const mod = await import('../lib/index.js')
  check('A1 导出 name/apply/inject', mod.name === 'dsh-power-button' && typeof mod.apply === 'function' && Array.isArray(mod.inject))
  const I = mod.__internal

  // isLocalRequest / originMatchesHost 表
  const localCases = [
    [makeReq(), true, '127.0.0.1 host + remote'],
    [makeReq({ headers: { host: 'localhost:3080' } }), true, 'localhost'],
    [makeReq({ headers: { host: '[::1]:3080' }, remote: '::1' }), true, 'ipv6 loopback'],
    [makeReq({ remote: '::ffff:127.0.0.1' }), true, 'mapped ipv4'],
    [makeReq({ headers: { host: '192.168.1.9:3080' } }), false, 'LAN host'],
    [makeReq({ headers: { host: '127.0.0.1.evil.com' } }), false, 'suffix trick'],
    [makeReq({ remote: '10.0.0.8' }), false, 'remote LAN'],
    [makeReq({ remote: '' }), true, 'empty remote (socket closed)'],
  ]
  let ok = true
  for (const [req, expected, label] of localCases) {
    if (I.isLocalRequest(req) !== expected) { ok = false; check('A2 isLocalRequest: ' + label, false) }
  }
  check('A2 isLocalRequest 全表', ok)

  const originCases = [
    [{ headers: { host: '127.0.0.1:3080' } }, true, 'no origin'],
    [{ headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' } }, true, 'same origin'],
    [{ headers: { host: 'localhost:3080', origin: 'http://localhost:3080' } }, true, 'localhost same'],
    [{ headers: { host: '[::1]:3080', origin: 'http://[::1]:3080' } }, true, 'ipv6 same'],
    [{ headers: { host: '127.0.0.1:3080', origin: 'https://evil.com' } }, false, 'evil origin'],
    [{ headers: { host: '127.0.0.1:3080', origin: 'null' } }, false, 'null origin'],
    [{ headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3081' } }, false, 'port mismatch'],
    [{ headers: { host: '', origin: 'http://127.0.0.1:3080' } }, false, 'empty host'],
    [{ headers: { host: '127.0.0.1:3080', origin: 'file:///c:/x.html' } }, false, 'file origin'],
  ]
  ok = true
  for (const [req, expected, label] of originCases) {
    if (I.originMatchesHost(req) !== expected) { ok = false; check('A3 originMatchesHost: ' + label, false) }
  }
  check('A3 originMatchesHost 全表', ok)
  check('A4 ROUTES 含 6 条 exact 路径', I.ROUTES.ping.length === 2 && I.ROUTES.shutdown.length === 2 && I.ROUTES.restart.length === 2)

  // 注册 + ping
  const host = buildHost((code) => { host.exits.push(code) }, 3999)
  host.exits = []
  mod.apply(host.root, { noOpen: true, delayMs: 30 })
  check('A5 注册 6 条 exact 路由', host.routes.size === 6 && Array.from(host.routes.values()).every((r) => r.kind === 'exact'), [...host.routes.keys()].join(','))
  check('A6 effect 标签为 dsh-power-button:routes', host.effects.length === 1 && host.effects[0].label === 'dsh-power-button:routes')

  const ping = (req) => callHandler(host.routes.get('/api/dsh-power/ping').handler, req)
  let r = ping(makeReq())
  check('A7 GET ping → 200 ok:true', r.status === 200 && r.body && r.body.ok === true && r.body.pid === process.pid && r.body.port === 3999, r.raw)
  r = ping(makeReq({ method: 'POST' }))
  check('A8 POST ping → 405 + Allow: GET', r.status === 405 && r.headers.Allow === 'GET')
  r = ping(makeReq({ headers: { host: 'evil.example' } }))
  check('A9 非本机 Host → 403', r.status === 403)
  r = callHandler(host.routes.get('/dsh-power/ping').handler, makeReq({ headers: { host: 'localhost:3080' } }))
  check('A10 别名 /dsh-power/ping 同样 200', r.status === 200 && r.body.ok === true)

  // shutdown 校验
  const shutdown = host.routes.get('/api/dsh-power/shutdown').handler
  r = callHandler(shutdown, makeReq({ method: 'POST' }))
  check('A11 POST shutdown 缺 x-dsh-power → 403', r.status === 403 && /x-dsh-power/.test(r.body.reason))
  r = callHandler(shutdown, makeReq({ method: 'POST', headers: { 'x-dsh-power': '1', origin: 'http://evil.example' } }))
  check('A12 POST shutdown 跨源 Origin → 403', r.status === 403 && /origin/.test(r.body.reason))
  r = callHandler(shutdown, makeReq({ method: 'GET' }))
  check('A13 GET shutdown → 405', r.status === 405 && r.headers.Allow === 'POST')
  r = callHandler(shutdown, makeReq({ method: 'POST', headers: { host: '192.168.0.2:3080', 'x-dsh-power': '1', origin: 'http://192.168.0.2:3080' } }))
  check('A14 非本机 Host shutdown → 403', r.status === 403)

  // 合法 shutdown
  r = callHandler(shutdown, makeReq({ method: 'POST', ...POST() }))
  check('A15 合法 shutdown → 202 + action:shutdown', r.status === 202 && r.body.action === 'shutdown' && r.body.pid === process.pid, r.raw)
  check('A16 响应时尚未调用 appExit（留给 150ms 刷响应）', host.exits.length === 0)
  await new Promise((resolve) => setTimeout(resolve, 70))
  check('A17 delayMs 后调用 appExit(0)', host.exits.length === 1 && host.exits[0] === 0, JSON.stringify(host.exits))
  r = callHandler(shutdown, makeReq({ method: 'POST', ...POST() }))
  check('A18 进行中再点 → 409 busy', r.status === 409 && r.body.reason === 'busy')

  // restart 校验（不触发真 worker：清空 argv[1] 走 500 分支）
  const host2 = buildHost((code) => { host2.exits.push(code) }, 3998)
  host2.exits = []
  mod.apply(host2.root, { delayMs: 10 })
  const restart2 = host2.routes.get('/api/dsh-power/restart').handler
  const savedArgv1 = process.argv[1]
  process.argv[1] = ''
  r = callHandler(restart2, makeReq({ method: 'POST', ...POST() }))
  process.argv[1] = savedArgv1
  check('A19 restart 缺 bin 时 500 + 可读原因', r.status === 500 && r.body.ok === false && /argv\[1\]/.test(r.body.reason), r.raw)
  r = callHandler(restart2, makeReq({ method: 'POST' }))
  check('A20 restart 缺 x-dsh-power → 403', r.status === 403)
  check('A21 失败的 restart 未调用 appExit', host2.exits.length === 0)

  // 无 appExit → 501
  const host3 = buildHost(undefined, 3997)
  mod.apply(host3.root)
  r = callHandler(host3.routes.get('/api/dsh-power/shutdown').handler, makeReq({ method: 'POST', ...POST() }))
  check('A22 无 appExit 时 shutdown → 501', r.status === 501 && r.body.reason === 'appExit unavailable')
  r = callHandler(host3.routes.get('/api/dsh-power/restart').handler, makeReq({ method: 'POST', ...POST() }))
  check('A23 无 appExit 时 restart → 501', r.status === 501)

  // dispose 清理
  host.effects[0].dispose()
  check('A24 dispose 后路由全部注销', host.routes.size === 0)
}

/* ══════════════════════════ B. restart-worker E2E ══════════════════════════ */

function waitFor(predicate, timeoutMs, stepMs = 60) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      Promise.resolve().then(predicate).then((value) => {
        if (value) return resolve(true)
        if (Date.now() - t0 > timeoutMs) return reject(new Error('waitFor timeout'))
        setTimeout(tick, stepMs)
      }, reject)
    }
    tick()
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

async function httpJson(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(800) })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}

const OLD_SCRIPT = [
  "import { createServer } from 'node:http'",
  "const port = Number(process.env.POWER_SELFTEST_PORT)",
  "createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })) }).listen(port, '127.0.0.1')",
  "setInterval(() => {}, 1000)",
].join('\n')

const NEW_SCRIPT = [
  "import { writeFileSync } from 'node:fs'",
  "import { createServer } from 'node:http'",
  "const port = Number(process.env.POWER_SELFTEST_PORT)",
  "writeFileSync(process.env.POWER_SELFTEST_ARGV, JSON.stringify(process.argv.slice(2)))",
  "process.stdout.write('fake new dsh boot pid=' + process.pid + String.fromCharCode(10))",
  "createServer((req, res) => {",
  "  if (req.url === '/api/dsh-power/ping') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid, port })); return }",
  "  res.writeHead(404); res.end()",
  "}).listen(port, '127.0.0.1')",
  "setInterval(() => {}, 1000)",
].join('\n')

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function killQuiet(pid) {
  if (!pid) return
  try { process.kill(pid) } catch { /* already gone */ }
}

async function workerTests() {
  console.log('B. restart-worker E2E（假旧进程 → 假新 dsh）')
  const dir = mkdtempSync(join(tmpdir(), 'dsh-power-selftest-'))
  const port = await freePort()
  const oldFile = join(dir, 'old.js')
  const binFile = join(dir, 'bin.js')
  const argvFile = join(dir, 'new-argv.json')
  const logDir = join(dir, 'state')
  const lastFile = join(logDir, 'last.json')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(oldFile, OLD_SCRIPT, 'utf8')
  writeFileSync(binFile, NEW_SCRIPT, 'utf8')
  const env = { ...process.env, POWER_SELFTEST_PORT: String(port), POWER_SELFTEST_ARGV: argvFile }
  let oldProc = null
  let oldPid = 0
  let newPid = 0
  try {
    // 1) 假旧 dsh 上线
    oldProc = spawn(process.execPath, [oldFile], { env, stdio: 'ignore', windowsHide: true })
    oldPid = oldProc.pid
    await waitFor(async () => { const p = await httpJson(`http://127.0.0.1:${port}/api/dsh-power/ping`); return p && p.pid === oldPid }, 6000)
    check('B1 假旧 dsh 上线', oldPid > 0)

    // 2) 启动 worker（detached），250ms 后杀旧进程模拟 appExit
    const payload = { pid: oldPid, execPath: process.execPath, bin: binFile, args: ['--profile', 'web'], cwd: dir, port, noOpen: true, logDir, requestedAt: new Date().toISOString() }
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const worker = spawn(process.execPath, [WORKER_FILE, encoded], { cwd: dir, env, detached: true, stdio: 'ignore', windowsHide: true })
    worker.unref()
    await new Promise((r) => setTimeout(r, 250))
    killQuiet(oldPid)

    await waitFor(() => { const j = readJson(lastFile); return j && j.stage === 'healthy' && j.ok === true }, 15000)
    const last = readJson(lastFile) || {}
    newPid = Number(last.newPid) || 0
    check('B2 worker 判定健康 healthy', last.ok === true && last.stage === 'healthy', JSON.stringify(last))
    check('B3 新 PID 与旧 PID 不同', newPid > 0 && newPid !== oldPid, `old=${oldPid} new=${newPid}`)
    const ping = await httpJson(`http://127.0.0.1:${port}/api/dsh-power/ping`)
    check('B4 新 dsh 的 ping 可访问且 PID 一致', Boolean(ping && ping.ok === true && ping.pid === newPid), JSON.stringify(ping))
    let argv = []
    try { argv = JSON.parse(readFileSync(argvFile, 'utf8')) } catch { argv = [] }
    check('B5 新进程收到原 argv + --no-open', JSON.stringify(argv) === JSON.stringify(['--profile', 'web', '--no-open']), JSON.stringify(argv))
    const serverLog = existsSync(join(logDir, 'server.log')) ? readFileSync(join(logDir, 'server.log'), 'utf8') : ''
    check('B6 新进程 stdout 落入 server.log', serverLog.includes('fake new dsh boot'), serverLog.slice(0, 120))
    let rlog = ''
    await waitFor(() => {
      rlog = existsSync(join(logDir, 'restart.log')) ? readFileSync(join(logDir, 'restart.log'), 'utf8') : ''
      return rlog.includes('exited') && rlog.includes('free') && rlog.includes('spawned new dsh') && rlog.includes('HEALTHY')
    }, 3000).catch(() => {})
    check('B7 restart.log 记录退出→释放→spawn→HEALTHY', rlog.includes('exited') && rlog.includes('free') && rlog.includes('spawned new dsh') && rlog.includes('HEALTHY'), rlog.split('\n').slice(0, 3).join(' | '))
    killQuiet(newPid)
    newPid = 0
    await waitFor(async () => (await httpJson(`http://127.0.0.1:${port}/api/dsh-power/ping`)) === null, 5000)

    // 3) 失败路径：bin 不存在 → spawn error → last.json failed
    const last2 = join(dir, 'last2.json')
    const logDir2 = join(dir, 'state2')
    mkdirSync(logDir2, { recursive: true })
    const payload2 = { pid: process.pid ^ 0, execPath: process.execPath, bin: join(dir, 'no-such-bin.js'), args: [], cwd: dir, port, noOpen: true, logDir: logDir2, requestedAt: new Date().toISOString() }
    // 用当前测试进程的真实 PID：worker 会等它退出——所以换成短命 dummy 进程
    const dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true })
    payload2.pid = dummy.pid
    const enc2 = Buffer.from(JSON.stringify(payload2), 'utf8').toString('base64url')
    const worker2 = spawn(process.execPath, [WORKER_FILE, enc2], { cwd: dir, env, detached: true, stdio: 'ignore', windowsHide: true })
    worker2.unref()
    await new Promise((r) => setTimeout(r, 200))
    killQuiet(dummy.pid)
    await waitFor(() => { const j = readJson(join(logDir2, 'last.json')); return j && j.stage === 'failed' }, 12000)
    const lastFail = readJson(join(logDir2, 'last.json')) || {}
    check('B8 新 dsh 启动即失败 → 快速判 failed（不等 30s 健康超时）', lastFail.ok === false && lastFail.stage === 'failed' && /(spawn|exited early)/.test(String(lastFail.error)), JSON.stringify(lastFail))
  } finally {
    killQuiet(newPid)
    if (oldProc && oldPid) killQuiet(oldPid)
    await new Promise((r) => setTimeout(r, 150))
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

/* ══════════════════════════ C. 客户端（lite-react + 虚拟时钟） ══════════════════════════ */

const CLIENT_CODE = readFileSync(CLIENT_FILE, 'utf8')

function makeClientHarness(opts) {
  const initialWide = !(opts && opts.wide === false)
  const clock = createClock()
  const dom = createDom()
  const document = dom.document
  const listeners = {}
  const env = { clock, document, listeners, loaded: null, reloads: 0, reloadFetches: -1, fetches: [], responder: null }
  const win = {
    __ModuleLoader__: { load(cfg) { env.loaded = cfg } },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || new Set()).add(fn) },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn) },
    location: { reload() { env.reloads += 1; env.reloadFetches = env.fetches.length } },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  }
  function fetchStub(url, init) {
    const entry = { url: String(url), method: (init && init.method) || 'GET', headers: (init && init.headers) || {}, cache: init && init.cache, redirect: init && init.redirect, at: clock.now }
    env.fetches.push(entry)
    return Promise.resolve().then(() => env.responder(entry)).then((reply) => {
      if (reply instanceof Error) throw reply
      const status = reply && typeof reply.status === 'number' ? reply.status : 200
      return { ok: status >= 200 && status < 300, status, type: status === 0 ? 'opaqueredirect' : 'basic', json: async () => reply.body }
    })
  }
  const runner = new Function('window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch', 'setTimeout', 'clearTimeout', 'console', CLIENT_CODE)
  runner(win, document, (fn) => clock.requestAnimationFrame(fn), (id) => clock.cancelAnimationFrame(id), fetchStub, clock.setTimeout, clock.clearTimeout, console)
  if (!env.loaded) throw new Error('client.js 没有调用 window.__ModuleLoader__.load')
  const rt = createMiniReact(clock, document)
  const React = rt.React
  const plugin = env.loaded.factory((id) => {
    if (id === 'react') return { default: React }
    throw new Error('unknown module: ' + id)
  })
  const registered = []
  const effects = []
  const ctx = {
    effect(fn, label) { const dispose = fn(); effects.push({ label, dispose }); return dispose },
    slots: {
      inject(name, fn) { return fn() },
      register(opts, Comp) { registered.push({ opts, Comp }); return () => {} },
    },
  }
  plugin.apply(ctx)
  const footer = registered.find((r) => r.opts.name === 'sidebar.footer.action')
  const overlay = registered.find((r) => r.opts.name === 'shell.overlay')
  const root = document.createElement('div')
  document.body.appendChild(root)
  let wide = initialWide
  function App() {
    return React.createElement('div', { className: 'app' }, React.createElement(footer.Comp, { wide: wide }), React.createElement(overlay.Comp, {}))
  }
  rt.render(React.createElement(App), root, 'r')
  return Object.assign(env, { rt, React, plugin, registered, effects, root, footer, overlay, dom, setWide(v) { wide = v; rt.rerender() }, id: env.loaded.id })
}

function makeResponder(state) {
  return (req) => {
    if (!req.url.includes('dsh-power/')) {
      // t7 就绪探测 GET /：state.page 可为状态码 / 'down'（网络错）/ 'opaque'（redirect:'manual' 的不透明重定向）/ 按次消费的状态序列
      let page = state.page === undefined ? 200 : state.page
      if (Array.isArray(page)) {
        if (!state.pageSeq) state.pageSeq = page.slice()
        page = state.pageSeq.length > 1 ? state.pageSeq.shift() : state.pageSeq[0]
      }
      if (page === 'down') return new Error('ECONNREFUSED')
      if (page === 'opaque') return { status: 0, body: null }
      return { status: typeof page === 'number' ? page : 200, body: '<!doctype html><html><body>dsh</body></html>' }
    }
    if (req.url.includes('dsh-power/ping')) {
      if (state.pingDown) return new Error('ECONNREFUSED')
      return { status: 200, body: { ok: true, pid: state.pid, port: 3080 } }
    }
    if (req.url.includes('dsh-power/shutdown')) {
      return state.shutdownReply || { status: 202, body: { ok: true, action: 'shutdown', pid: state.pid } }
    }
    if (req.url.includes('dsh-power/restart')) {
      return state.restartReply || { status: 202, body: { ok: true, action: 'restart', pid: state.pid } }
    }
    return { status: 404, body: { ok: false, reason: 'not found' } }
  }
}

function fire(node, prop, extra) {
  if (!node) throw new Error('fire: node missing for ' + prop)
  const fn = node.listeners[prop]
  if (typeof fn !== 'function') throw new Error('fire: no listener ' + prop + ' on .' + node.className)
  return fn({ preventDefault() {}, stopPropagation() {}, pointerId: 1, pointerType: 'mouse', button: 0, detail: 1, ...(extra || {}) })
}

function findIn(root, pred) {
  return findAll(root, pred)[0]
}

async function tap(node) {
  fire(node, 'onPointerDown', { clientX: 20, clientY: 10 })
  return node
}

async function clientTests() {
  console.log('C. 客户端新交互：轻点=直接关机、滑动=重启、遮罩只做过程/结果屏')
  const h = makeClientHarness()
  const q = (pred) => findIn(h.root, pred)
  const ov = () => q((n) => n.attrs['data-dsh-power'] === 'overlay')
  const mini = () => q((n) => (n.className || '').includes('dsh-pwr-slider--mini'))

  check('C1 模块 id 与两个槽位', h.id === 'dsh-power-button' && h.registered.length === 2 && h.registered.map((r) => r.opts.name).sort().join(',') === 'shell.overlay,sidebar.footer.action', h.registered.map((r) => r.opts.name).join(','))
  check('C2 组件声明 inject=[slots] 且导出 apply', h.plugin.name === 'dsh-power-button' && Array.isArray(h.plugin.inject) && h.plugin.inject.includes('slots') && typeof h.plugin.apply === 'function')
  const styleEl = h.document.head.childNodes[0]
  const cssText = styleEl ? styleEl.textContent : ''
  check('C3 注入 <style id=dsh-power-button-style> 到 head', Boolean(styleEl && styleEl.id === 'dsh-power-button-style' && cssText.length > 2000), styleEl && styleEl.id)
  check('C4 样式含玻璃/暗色/降级 token', ['backdrop-filter', 'body[data-ds-dark-theme]', 'prefers-reduced-motion', 'prefers-reduced-transparency', 'prefers-contrast', '#007aff', '#ff3b30', '#0a84ff', '#ff453a', 'cubic-bezier(.32,.72,0,1)'].every((s) => cssText.includes(s)))
  check('C5 样式含遮罩/卡片/胶囊/轨道钮/轨道提示类名，且已无大面板残留', ['.dsh-pwr-overlay', '.dsh-pwr-backdrop', '.dsh-pwr-card', '.dsh-pwr-slider--mini', '.dsh-pwr-rail-btn', '.dsh-pwr-rail-hint', '.dsh-pwr-rail-btn.is-armed', '.dsh-pwr-spinner'].every((s) => cssText.includes(s)) && !cssText.includes('.dsh-pwr-big') && !cssText.includes('.dsh-pwr-cancel') && !cssText.includes('.dsh-pwr-slider--large'))
  check('C6 样式模板未残留 ${ 占位', !cssText.includes('${'))

  const sl = mini()
  check('C7 宽侧栏渲染 44px 玻璃胶囊（button.mini）', Boolean(sl && sl.tagName === 'BUTTON') && sl.attrs['data-dsh-power-slider'] === 'mini')
  sl._rect = { left: 0, top: 0, width: 236, height: 44 }
  check('C8 初始 CSS 变量归零', sl.styleVars['--x'] === '0.00px' && sl.styleVars['--sx'] === '1.0000' && sl.styleVars['--fill-o'] === '0.000' && sl.styleVars['--label-o'] === '1.000', JSON.stringify(sl.styleVars))
  check('C9 idle 时不渲染任何遮罩', ov() === undefined)
  check('C10 胶囊文案「轻点关机 · 右滑重启」', textOf(sl).includes('轻点关机 · 右滑重启'), textOf(sl))

  // ① 轻点胶囊 = 直接关机（不再有中间面板）
  const state = { pid: 111, pingDown: false }
  h.responder = makeResponder(state)
  fire(sl, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h.clock.advance(64)
  check('C11 按下未松手前不发任何请求', h.fetches.length === 0)
  fire(sl, 'onPointerUp', { clientX: 31, clientY: 21 })
  await h.clock.advance(40)
  const postShutdown = h.fetches.find((f) => f.method === 'POST' && f.url.includes('shutdown'))
  check('C12 轻点胶囊 → 直接 POST api/dsh-power/shutdown（带 x-dsh-power:1）', Boolean(postShutdown) && postShutdown.headers['x-dsh-power'] === '1' && postShutdown.url === 'api/dsh-power/shutdown', JSON.stringify(postShutdown))
  check('C13 松手即进入过程屏「正在关机…」', Boolean(ov()) && ov().attrs['data-phase'] === 'shutting' && textOf(ov()).includes('正在关机'))
  check('C14 过程屏没有中间面板控件（无大圆钮/滑条/取消）', !q((n) => n.attrs['data-dsh-power-shutdown'] === 'true') && !q((n) => n.attrs['data-dsh-power-slider'] === 'large') && !textOf(ov()).includes('取消'))
  await h.clock.advance(900)
  check('C15 服务仍在线时保持 shutting', ov().attrs['data-phase'] === 'shutting')
  state.pingDown = true
  await h.clock.advance(1500)
  check('C16 ping 断开 → 结果屏「dsh 已关闭」+ 重启提示', ov().attrs['data-phase'] === 'off' && textOf(ov()).includes('dsh 已关闭') && textOf(ov()).includes('dsh web'), textOf(ov()).slice(0, 60))
  fire(q((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('C17 「好」按钮收起结果屏回到 idle', ov() === undefined)

  // ② 关机失败 → failed + 原因；「好」收起
  const stateFail = { pid: 111, pingDown: false, shutdownReply: { status: 500, body: { ok: false, reason: 'boom-shutdown' } } }
  h.responder = makeResponder(stateFail)
  fire(mini(), 'onPointerDown', { clientX: 20, clientY: 10 })
  await h.clock.advance(40)
  fire(mini(), 'onPointerUp', { clientX: 20, clientY: 10 })
  await h.clock.advance(60)
  check('C18 关机请求 500 → failed 显示原因', Boolean(ov()) && ov().attrs['data-phase'] === 'failed' && textOf(ov()).includes('boom-shutdown') && textOf(ov()).includes('关机请求失败'), textOf(ov()).slice(0, 80))
  fire(q((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('C19 失败态「好」收起结果屏', ov() === undefined)

  // ③ 键盘 Enter/Space 激活胶囊 = 直接关机
  const stateKb = { pid: 111, pingDown: false }
  h.responder = makeResponder(stateKb)
  const kbBefore = h.fetches.filter((f) => f.url.includes('shutdown') && f.method === 'POST').length
  fire(mini(), 'onClick', { detail: 0 })
  await h.clock.advance(40)
  const kbAfter = h.fetches.filter((f) => f.url.includes('shutdown') && f.method === 'POST').length
  check('C20 键盘激活（click detail=0）→ 直接 POST shutdown', kbAfter === kbBefore + 1 && ov() && ov().attrs['data-phase'] === 'shutting')
  stateKb.pingDown = true
  await h.clock.advance(1500)
  fire(q((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('C21 收起后回到 idle', ov() === undefined)

  // ④ 胶囊拖动：跟手 / 抬升果冻 / 未到阈值回弹 / 纵向取消
  const stateR = { pid: 111, pingDown: false }
  h.responder = makeResponder(stateR)
  const postsBefore = h.fetches.filter((f) => f.method === 'POST').length
  let cap = mini()
  cap._rect = { left: 0, top: 0, width: 236, height: 44 }
  fire(cap, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h.clock.advance(32)
  fire(cap, 'onPointerMove', { clientX: 40, clientY: 20 })
  await h.clock.advance(16)
  fire(cap, 'onPointerMove', { clientX: 100, clientY: 20 })
  await h.clock.advance(48)
  const xPartial = parseFloat(cap.styleVars['--x'])
  check('C22 胶囊拖动跟手（dx=60 → --x≈60）', Math.abs(xPartial - 60) < 2.5, cap.styleVars['--x'])
  check('C23 拖动中抬升/果冻已更新（--sx>1.05, is-dragging）', parseFloat(cap.styleVars['--sx']) > 1.05 && cap.className.includes('is-dragging'), cap.styleVars['--sx'] + ' ' + cap.className)
  check('C24 31% 未武装，文案仍为「轻点关机 · 右滑重启」', !cap.className.includes('is-armed') && textOf(cap).includes('轻点关机'))
  fire(cap, 'onPointerUp', { clientX: 100, clientY: 20 })
  await h.clock.advance(1200)
  check('C25 未到阈值松手 → 阻尼回弹归零、不发请求', Math.abs(parseFloat(cap.styleVars['--x'])) < 0.1 && !cap.className.includes('is-dragging') && !cap.className.includes('is-armed') && h.fetches.filter((f) => f.method === 'POST').length === postsBefore, cap.styleVars['--x'])
  check('C26 回弹后仍是 idle（遮罩未出现）', ov() === undefined)

  fire(cap, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h.clock.advance(32)
  fire(cap, 'onPointerMove', { clientX: 32, clientY: 60 })
  await h.clock.advance(700)
  check('C27 纵向滑动 → 取消手势并回弹，不触发请求', Math.abs(parseFloat(cap.styleVars['--x'])) < 0.1 && h.fetches.filter((f) => f.method === 'POST').length === postsBefore && ov() === undefined, cap.styleVars['--x'])

  // ⑤ 越界橡皮筋 → ≥86% 武装 → 松手 FOLLOW 后重启 → 新 PID 自动刷新
  fire(cap, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h.clock.advance(32)
  fire(cap, 'onPointerMove', { clientX: 40, clientY: 20 })
  await h.clock.advance(16)
  fire(cap, 'onPointerMove', { clientX: 262, clientY: 20 })
  await h.clock.advance(40)
  const xOver = parseFloat(cap.styleVars['--x'])
  check('C28 越界橡皮筋（travel=192 → 192<x<210）', xOver > 192 && xOver < 210, cap.styleVars['--x'])
  check('C29 ≥86% → is-armed + 文案「松开重启」+ 标签不透明度 1', cap.className.includes('is-armed') && textOf(cap).includes('松开重启') && cap.styleVars['--label-o'] === '1.000', cap.styleVars['--label-o'] + ' / ' + textOf(cap))
  fire(cap, 'onPointerUp', { clientX: 262, clientY: 20 })
  check('C30 松手瞬间保持武装态（FOLLOW 前）', cap.className.includes('is-armed'))
  await h.clock.advance(120)
  check('C31 FOLLOW(200ms) 未到前不发 restart', !h.fetches.some((f) => f.url.includes('restart') && f.method === 'POST'))
  await h.clock.advance(200)
  check('C32 FOLLOW 后 POST api/dsh-power/restart', h.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST'), JSON.stringify(h.fetches.filter((f) => f.method === 'POST').map((f) => f.url)))
  check('C33 直接进入过程屏「正在重启 dsh…」', Boolean(ov()) && ov().attrs['data-phase'] === 'restarting' && textOf(ov()).includes('正在重启 dsh'))
  stateR.pingDown = true
  await h.clock.advance(700)
  stateR.pid = 222
  stateR.pingDown = false
  let reloaded = false
  for (let i = 0; i < 60 && !reloaded; i += 1) { await h.clock.advance(100); reloaded = h.reloads === 1 }
  check('C34 新 PID 上线 → location.reload() 恰好一次', h.reloads === 1, 'reloads=' + h.reloads)

  // ⑥ 重启超时（旧进程不退/新进程不上线）→ failed + 日志路径
  const h2 = makeClientHarness()
  const q2 = (pred) => findIn(h2.root, pred)
  const ov2 = () => q2((n) => n.attrs['data-dsh-power'] === 'overlay')
  const m2 = q2((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  m2._rect = { left: 0, top: 0, width: 236, height: 44 }
  h2.responder = makeResponder({ pid: 500, pingDown: false })
  fire(m2, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h2.clock.advance(32)
  fire(m2, 'onPointerMove', { clientX: 40, clientY: 20 })
  await h2.clock.advance(16)
  fire(m2, 'onPointerMove', { clientX: 240, clientY: 20 })
  await h2.clock.advance(32)
  fire(m2, 'onPointerUp', { clientX: 240, clientY: 20 })
  let failed2 = false
  for (let i = 0; i < 150 && !failed2; i += 1) { await h2.clock.advance(200); failed2 = Boolean(ov2() && ov2().attrs['data-phase'] === 'failed') }
  check('C35 旧进程不退/新进程不上线 → 超时 failed + 日志路径提示', failed2 && textOf(ov2()).includes('restart.log') && h2.reloads === 0, textOf(ov2()).slice(0, 90))

  // ⑦ 轻甩（flick）：滑过 45% 后 16ms 内再甩 12px（750px/s）松手 → 重启
  const h3 = makeClientHarness()
  const q3 = (pred) => findIn(h3.root, pred)
  const ov3 = () => q3((n) => n.attrs['data-dsh-power'] === 'overlay')
  const m3 = q3((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  m3._rect = { left: 0, top: 0, width: 236, height: 44 }
  h3.responder = makeResponder({ pid: 800, pingDown: false })
  fire(m3, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h3.clock.advance(16)
  fire(m3, 'onPointerMove', { clientX: 36, clientY: 20 })
  await h3.clock.advance(16)
  fire(m3, 'onPointerMove', { clientX: 136, clientY: 20 })
  await h3.clock.advance(16)
  fire(m3, 'onPointerMove', { clientX: 148, clientY: 20 })
  fire(m3, 'onPointerUp', { clientX: 148, clientY: 20 })
  await h3.clock.advance(500)
  check('C36 滑过 45% 后快速轻甩（flick>700px/s）→ 触发 restart', h3.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ov3()) && ov3().attrs['data-phase'] === 'restarting', JSON.stringify(h3.fetches.filter((f) => f.method === 'POST').map((f) => f.url)))

  // ⑧ 键盘 ArrowRight：按下武装，松开 = 重启
  const h4 = makeClientHarness()
  const q4 = (pred) => findIn(h4.root, pred)
  const ov4 = () => q4((n) => n.attrs['data-dsh-power'] === 'overlay')
  const m4 = q4((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  m4._rect = { left: 0, top: 0, width: 236, height: 44 }
  h4.responder = makeResponder({ pid: 801, pingDown: false })
  fire(m4, 'onKeyDown', { key: 'ArrowRight' })
  await h4.clock.advance(160)
  check('C37 胶囊 ArrowRight 按下 → 武装「松开重启」', m4.className.includes('is-armed') && textOf(m4).includes('松开重启'), textOf(m4))
  check('C38 按住期间未发请求', h4.fetches.filter((f) => f.method === 'POST').length === 0)
  fire(m4, 'onKeyUp', { key: 'ArrowRight' })
  await h4.clock.advance(60)
  check('C39 松开 ArrowRight → POST restart 并进入重启过程屏', h4.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ov4()) && ov4().attrs['data-phase'] === 'restarting', ov4() && ov4().attrs['data-phase'])

  // ⑨ 窄轨 36×36 圆钮：轻点直接关机
  const h5 = makeClientHarness()
  const q5 = (pred) => findIn(h5.root, pred)
  const ov5 = () => q5((n) => n.attrs['data-dsh-power'] === 'overlay')
  const rail5 = () => q5((n) => n.attrs['data-dsh-power-rail'] === 'true')
  h5.setWide(false)
  const r5 = rail5()
  check('C40 窄轨渲染 36×36 圆形电源钮（内联 SVG、无「轻点…」文字）', Boolean(r5) && r5.tagName === 'BUTTON' && r5.className === 'dsh-pwr-rail-btn' && findAll(r5, (n) => n.tagName === 'PATH').length === 2 && textOf(r5) === '', r5 && r5.className)
  const st5 = { pid: 900, pingDown: false }
  h5.responder = makeResponder(st5)
  fire(r5, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h5.clock.advance(64)
  fire(r5, 'onPointerUp', { clientX: 31, clientY: 21 })
  await h5.clock.advance(40)
  check('C41 轻点圆钮 → 直接 POST shutdown 并进入「正在关机…」', h5.fetches.some((f) => f.url === 'api/dsh-power/shutdown' && f.method === 'POST' && f.headers['x-dsh-power'] === '1') && Boolean(ov5()) && ov5().attrs['data-phase'] === 'shutting')
  st5.pingDown = true
  await h5.clock.advance(1500)
  check('C42 ping 断开 → 「dsh 已关闭」', ov5().attrs['data-phase'] === 'off' && textOf(ov5()).includes('dsh 已关闭'))
  fire(q5((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('C43 圆钮流程「好」收起', ov5() === undefined)

  // ⑩ 窄轨拖动：未过阈值回弹 / 纵向取消 / 过半武装 → 松手重启
  const h6 = makeClientHarness()
  const q6 = (pred) => findIn(h6.root, pred)
  const ov6 = () => q6((n) => n.attrs['data-dsh-power'] === 'overlay')
  const rail6 = () => q6((n) => n.attrs['data-dsh-power-rail'] === 'true')
  h6.setWide(false)
  h6.responder = makeResponder({ pid: 901, pingDown: false })
  let r6 = rail6()
  const posts6 = () => h6.fetches.filter((f) => f.method === 'POST').length
  fire(r6, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h6.clock.advance(32)
  fire(r6, 'onPointerMove', { clientX: 36, clientY: 20 })
  await h6.clock.advance(16)
  fire(r6, 'onPointerMove', { clientX: 86, clientY: 20 })   // dx=50 → 50/72=69%（<86%）
  await h6.clock.advance(200)
  check('C44 圆钮右滑 69%：is-dragging + 提示「右滑重启」+ 未武装', r6.className.includes('is-dragging') && textOf(r6).includes('右滑重启') && !r6.className.includes('is-armed'), r6.className + ' / ' + textOf(r6))
  check('C45 圆钮拖动有跟手微移/抬升（--x>4, --sx>1.05）', parseFloat(r6.styleVars['--x']) > 4 && parseFloat(r6.styleVars['--sx']) > 1.05, r6.styleVars['--x'] + ' ' + r6.styleVars['--sx'])
  await new Promise((resolve) => setTimeout(resolve, 130)) // 让真实时钟跨过 90ms 的 fresh 窗口（fresh 判定用 Date.now）
  fire(r6, 'onPointerUp', { clientX: 86, clientY: 20 })     // 停顿后松手：无甩速，未到 86% → 回弹
  await h6.clock.advance(900)
  check('C46 圆钮未到阈值松手 → 弹簧归零、不发请求、无遮罩', Math.abs(parseFloat(r6.styleVars['--x'])) < 0.1 && !r6.className.includes('is-armed') && !r6.className.includes('is-dragging') && posts6() === 0 && ov6() === undefined, r6.styleVars['--x'])

  fire(r6, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h6.clock.advance(32)
  fire(r6, 'onPointerMove', { clientX: 31, clientY: 60 })
  await h6.clock.advance(600)
  check('C47 圆钮纵向滑动 → 取消手势，不回弹错乱也不发请求', Math.abs(parseFloat(r6.styleVars['--x'])) < 0.1 && posts6() === 0 && ov6() === undefined, r6.styleVars['--x'])

  fire(r6, 'onPointerDown', { clientX: 30, clientY: 20 })
  await h6.clock.advance(32)
  fire(r6, 'onPointerMove', { clientX: 36, clientY: 20 })
  await h6.clock.advance(16)
  fire(r6, 'onPointerMove', { clientX: 106, clientY: 20 })  // dx=70 → 70/72=97% ≥86%
  await h6.clock.advance(40)
  check('C48 圆钮滑过 86% → is-armed + 提示「松开重启」+ 变蓝', r6.className.includes('is-armed') && textOf(r6).includes('松开重启'), r6.className + ' / ' + textOf(r6))
  fire(r6, 'onPointerUp', { clientX: 106, clientY: 20 })
  await h6.clock.advance(60)
  check('C49 圆钮滑过阈值松手 → POST restart 并进入「正在重启 dsh…」', h6.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ov6()) && ov6().attrs['data-phase'] === 'restarting' && !h6.fetches.some((f) => f.url.includes('shutdown')), ov6() && ov6().attrs['data-phase'])

  // ⑪ 圆钮键盘：Enter/Space（click detail=0）= 关机；R = 重启
  const h7 = makeClientHarness()
  const q7 = (pred) => findIn(h7.root, pred)
  const ov7 = () => q7((n) => n.attrs['data-dsh-power'] === 'overlay')
  h7.setWide(false)
  h7.responder = makeResponder({ pid: 902, pingDown: true })
  fire(q7((n) => n.attrs['data-dsh-power-rail'] === 'true'), 'onClick', { detail: 0 })
  await h7.clock.advance(60)
  check('C50 圆钮键盘激活（click detail=0）→ POST shutdown', h7.fetches.some((f) => f.url === 'api/dsh-power/shutdown' && f.method === 'POST') && Boolean(ov7()) && ov7().attrs['data-phase'] === 'shutting')

  const h8 = makeClientHarness()
  const q8 = (pred) => findIn(h8.root, pred)
  const ov8 = () => q8((n) => n.attrs['data-dsh-power'] === 'overlay')
  h8.setWide(false)
  h8.responder = makeResponder({ pid: 903, pingDown: false })
  fire(q8((n) => n.attrs['data-dsh-power-rail'] === 'true'), 'onKeyDown', { key: 'r' })
  await h8.clock.advance(60)
  check('C51 圆钮按 R → POST restart 并进入「正在重启 dsh…」', h8.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ov8()) && ov8().attrs['data-phase'] === 'restarting', ov8() && ov8().attrs['data-phase'])
  await readinessTests()
}

/* ─────────────── E. t7：重启后先确认 GET / 就绪（2xx）再 reload，消除 404 竞态 ─────────────── */

async function readinessTests() {
  const pageProbes = (h) => h.fetches.filter((f) => !f.url.includes('dsh-power/'))
  const probeOptsOk = (p) => Boolean(p) && p.url === '/' && p.method === 'GET' && p.cache === 'no-store' && p.redirect === 'manual'

  // E1–E6：断线 → 新 PID 上线 → GET / 序列 404,404,200 → 200 之后才 reload 恰好一次
  {
    const h = makeClientHarness()
    const q = (pred) => findIn(h.root, pred)
    const ov = () => q((n) => n.attrs['data-dsh-power'] === 'overlay')
    const cap = q((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
    cap._rect = { left: 0, top: 0, width: 236, height: 44 }
    const state = { pid: 100, pingDown: false, page: 200 }
    h.responder = makeResponder(state)
    fire(cap, 'onKeyDown', { key: 'r' })
    await h.clock.advance(60)
    await h.clock.advance(1300)
    check('E1 旧 PID 仍在线时不探测 GET /、不 reload（只轮询 ping）', pageProbes(h).length === 0 && h.reloads === 0 && Boolean(ov()) && ov().attrs['data-phase'] === 'restarting', 'probes=' + pageProbes(h).length + ' reloads=' + h.reloads)
    state.pingDown = true
    await h.clock.advance(700)
    state.pid = 222
    state.pingDown = false
    state.page = [404, 404, 200]
    for (let i = 0; i < 40 && pageProbes(h).length < 1; i += 1) await h.clock.advance(50)
    const p1 = pageProbes(h)[0]
    check('E2 新 PID 上线后先发同源 GET /（method GET、cache no-store、redirect manual）', pageProbes(h).length === 1 && probeOptsOk(p1), JSON.stringify(p1))
    check('E3 GET / 返回 404 → 不 reload，继续停留在「正在重启 dsh…」', h.reloads === 0 && Boolean(ov()) && ov().attrs['data-phase'] === 'restarting', 'reloads=' + h.reloads + ' phase=' + (ov() && ov().attrs['data-phase']))
    for (let i = 0; i < 40 && pageProbes(h).length < 2; i += 1) await h.clock.advance(50)
    check('E4 第二次探测仍 404 → 继续等，不 reload', pageProbes(h).length === 2 && h.reloads === 0, 'probes=' + pageProbes(h).length + ' reloads=' + h.reloads)
    for (let i = 0; i < 60 && h.reloads === 0; i += 1) await h.clock.advance(50)
    const probes = pageProbes(h)
    check('E5 序列 404→404→200：共探测 3 次，200 之后才 reload 恰好一次', probes.length === 3 && h.reloads === 1 && h.reloadFetches === h.fetches.length && h.fetches[h.reloadFetches - 1] === probes[2], 'probes=' + probes.length + ' reloads=' + h.reloads + ' reloadFetches=' + h.reloadFetches + ' fetches=' + h.fetches.length)
    const gap1 = probes.length > 1 ? probes[1].at - probes[0].at : -1
    const gap2 = probes.length > 2 ? probes[2].at - probes[1].at : -1
    check('E6 就绪探测间隔 200–400ms（实际 300ms）', gap1 >= 200 && gap1 <= 400 && gap2 >= 200 && gap2 <= 400, 'gap1=' + gap1 + ' gap2=' + gap2)
  }

  // E7：无断线、仅 PID 变化也走就绪门；401 / 302 / 网络错 / 不透明重定向都算未就绪继续等
  {
    const h = makeClientHarness()
    const q = (pred) => findIn(h.root, pred)
    const cap = q((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
    cap._rect = { left: 0, top: 0, width: 236, height: 44 }
    const state = { pid: 300, pingDown: false, page: 200 }
    h.responder = makeResponder(state)
    fire(cap, 'onKeyDown', { key: 'r' })
    await h.clock.advance(60)
    state.pid = 301
    state.page = [401, 302, 'down', 'opaque', 200]
    for (let i = 0; i < 200 && h.reloads === 0; i += 1) await h.clock.advance(50)
    const probes = pageProbes(h)
    check('E7 仅 PID 变化也走就绪门；401/302/网络错/不透明重定向一律继续等，第 5 次 200 后才 reload 一次', probes.length === 5 && probes.every(probeOptsOk) && h.reloads === 1 && h.fetches[h.reloadFetches - 1] === probes[4], 'probes=' + probes.length + ' reloads=' + h.reloads)
  }

  // E8–E9：GET / 永远 404 → 约 20s 就绪超时 → failed（不死等、不 reload）→ 点「好」收起
  {
    const h = makeClientHarness()
    const q = (pred) => findIn(h.root, pred)
    const ov = () => q((n) => n.attrs['data-dsh-power'] === 'overlay')
    const cap = q((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
    cap._rect = { left: 0, top: 0, width: 236, height: 44 }
    const state = { pid: 400, pingDown: false, page: 404 }
    h.responder = makeResponder(state)
    fire(cap, 'onKeyDown', { key: 'r' })
    await h.clock.advance(60)
    state.pingDown = true
    await h.clock.advance(700)
    state.pingDown = false
    state.pid = 401
    for (let i = 0; i < 160 && !(ov() && ov().attrs['data-phase'] === 'failed'); i += 1) await h.clock.advance(250)
    const probes = pageProbes(h)
    const span = probes.length > 0 ? h.clock.now - probes[0].at : -1
    const failedText = ov() ? textOf(ov()) : ''
    check('E8 就绪超时（预算 20s，虚拟时钟 16ms 步进实测约 21s）→ failed（文案含「没有就绪」与 restart.log），不 reload、探测 60–70 次', Boolean(ov()) && ov().attrs['data-phase'] === 'failed' && failedText.includes('没有就绪') && failedText.includes('restart.log') && h.reloads === 0 && probes.length >= 60 && probes.length <= 70 && span >= 19900 && span <= 21500, 'probes=' + probes.length + ' span=' + span + ' reloads=' + h.reloads)
    fire(q((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
    const before = pageProbes(h).length
    await h.clock.advance(2000)
    check('E9 failed 后点「好」收起，不再继续探测', ov() === undefined && pageProbes(h).length === before, 'probesAfter=' + pageProbes(h).length + ' before=' + before)
  }
}

/* ─────────────── D. 桌宠遮挡：.pet-hit-overlay 盖住电源控件时仍可点/滑 ─────────────── */

function makePetHit(document) {
  const pet = document.createElement('div')
  pet.className = 'pet-hit-overlay'
  const hits = { pointerdown: 0, pointermove: 0, pointerup: 0, click: 0 }
  for (const t of Object.keys(hits)) pet.addEventListener(t, () => { hits[t] += 1 })
  document.body.appendChild(pet)
  return { pet, hits }
}

/** 模拟浏览器：先在 document 捕获阶段跑监听器，未被拦截才落到目标元素自身的监听器。 */
function dispatchDoc(env, type, extra) {
  const ev = {
    type,
    target: null,
    clientX: 0,
    clientY: 0,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    detail: 1,
    defaultPrevented: false,
    propagationStopped: false,
    ...(extra || {}),
  }
  let immediate = false
  ev.preventDefault = () => { ev.defaultPrevented = true }
  ev.stopPropagation = () => { ev.propagationStopped = true }
  ev.stopImmediatePropagation = () => { ev.propagationStopped = true; immediate = true }
  for (const fn of (env.document._listeners['c:' + type] || []).slice()) {
    fn(ev)
    if (immediate) break
  }
  if (!ev.propagationStopped && ev.target && ev.target._listeners) {
    for (const fn of (ev.target._listeners['b:' + type] || []).slice()) {
      fn(ev)
      if (immediate) break
    }
  }
  return ev
}

async function catOverlayTests() {
  console.log('D. 桌宠遮挡：.pet-hit-overlay 盖住控件时由电源控件接管手势，之外一律放行')

  // D-a 宽胶囊：桌宠热区盖住左侧，点按仍直接关机
  const h = makeClientHarness()
  const q = (pred) => findIn(h.root, pred)
  const ov = () => q((n) => n.attrs['data-dsh-power'] === 'overlay')
  const sl = q((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  const st = { pid: 700, pingDown: false }
  h.responder = makeResponder(st)
  sl._rect = { left: 0, top: 0, width: 236, height: 44 }
  const { pet, hits } = makePetHit(h.document)
  const posts = () => h.fetches.filter((f) => f.method === 'POST')

  const miss = dispatchDoc(h, 'pointerdown', { target: pet, clientX: 300, clientY: 300 })
  await h.clock.advance(64)
  check('D1 桌宠热区在控件 rect 外按下 → 不拦截（放行拖动猫）', miss.defaultPrevented === false && miss.propagationStopped === false && hits.pointerdown === 1 && posts().length === 0 && !sl.className.includes('is-dragging'), `prevented=${miss.defaultPrevented} petDown=${hits.pointerdown}`)
  dispatchDoc(h, 'pointerup', { target: pet, clientX: 300, clientY: 300 })
  check('D2 rect 外的 pointerup/click 同样放行', hits.pointerup === 1 && dispatchDoc(h, 'click', { target: pet, clientX: 300, clientY: 300 }).propagationStopped === false && hits.click === 1)

  const hit = dispatchDoc(h, 'pointerdown', { target: pet, clientX: 20, clientY: 20 })
  await h.clock.advance(64)
  check('D3 target=.pet-hit-overlay 但坐标在胶囊 rect 内 → 捕获阶段接管（preventDefault+stopPropagation），桌宠收不到 pointerdown', hit.defaultPrevented && hit.propagationStopped && hits.pointerdown === 1, `prevented=${hit.defaultPrevented} stopped=${hit.propagationStopped} petDown=${hits.pointerdown}`)
  check('D4 接管后控件手势状态机已启动（按下抬升 --sx>1.01，尚未过 TAP_MOVE 不进入拖动）', parseFloat(sl.styleVars['--sx']) > 1.01 && !sl.className.includes('is-dragging') && Math.abs(parseFloat(sl.styleVars['--x'])) < 0.1, sl.styleVars['--sx'] + ' ' + sl.className)

  const up = dispatchDoc(h, 'pointerup', { target: pet, clientX: 21, clientY: 21 })
  await h.clock.advance(40)
  check('D5 被盖住的轻点松手 → 直接 POST shutdown（与无遮挡同语义）', posts().length === 1 && posts()[0].url === 'api/dsh-power/shutdown' && posts()[0].headers['x-dsh-power'] === '1' && Boolean(ov()) && ov().attrs['data-phase'] === 'shutting', JSON.stringify(posts().map((f) => f.url)))
  check('D6 pointerup 也被吞掉（桌宠收不到）', up.propagationStopped === true && hits.pointerup === 1, `petUp=${hits.pointerup}`)

  const clk = dispatchDoc(h, 'click', { target: pet, clientX: 20, clientY: 20 })
  check('D7 紧随其后的 click 兜底被吞掉、不触发桌宠点击也不重复发请求', clk.defaultPrevented && clk.propagationStopped && hits.click === 1 && posts().length === 1, `petClick=${hits.click} posts=${posts().length}`)

  const own = dispatchDoc(h, 'pointerdown', { target: sl, clientX: 20, clientY: 20 })
  check('D8 target 为控件自身时桥不接管（交回 React 原生事件路径）', own.defaultPrevented === false && own.propagationStopped === false)

  st.pingDown = true
  await h.clock.advance(1500)
  check('D9 过程屏照常走到「dsh 已关闭」', Boolean(ov()) && ov().attrs['data-phase'] === 'off')
  fire(q((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('D10 结果屏「好」收起', ov() === undefined)

  // D-b 宽胶囊：被盖住时右滑 → 重启
  const hb = makeClientHarness()
  const qb = (pred) => findIn(hb.root, pred)
  const ovb = () => qb((n) => n.attrs['data-dsh-power'] === 'overlay')
  const sb = qb((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  sb._rect = { left: 0, top: 0, width: 236, height: 44 }
  const pb = makePetHit(hb.document)
  hb.responder = makeResponder({ pid: 701, pingDown: false })
  dispatchDoc(hb, 'pointerdown', { target: pb.pet, clientX: 30, clientY: 20 })
  await hb.clock.advance(32)
  const mv1 = dispatchDoc(hb, 'pointermove', { target: pb.pet, clientX: 40, clientY: 20 })
  await hb.clock.advance(16)
  const mv2 = dispatchDoc(hb, 'pointermove', { target: pb.pet, clientX: 262, clientY: 20 })
  await hb.clock.advance(40)
  check('D11 被盖住时右滑：move 被吞且胶囊照样跟手/武装（is-armed+「松开重启」）', mv1.propagationStopped && mv2.propagationStopped && sb.className.includes('is-armed') && textOf(sb).includes('松开重启') && pb.hits.pointermove === 0, sb.className + ' petMove=' + pb.hits.pointermove)
  dispatchDoc(hb, 'pointerup', { target: pb.pet, clientX: 262, clientY: 20 })
  await hb.clock.advance(120)
  check('D12 松手 120ms 仍未发 restart（FOLLOW 未到）', !hb.fetches.some((f) => f.url.includes('restart')), JSON.stringify(hb.fetches.map((f) => f.url)))
  await hb.clock.advance(160)
  check('D13 FOLLOW 后 POST restart 并进入「正在重启 dsh…」；桌宠全程 0 事件', hb.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ovb()) && ovb().attrs['data-phase'] === 'restarting' && pb.hits.pointerdown === 0 && pb.hits.pointerup === 0, JSON.stringify(hb.fetches.filter((f) => f.method === 'POST').map((f) => f.url)))

  // D-c 宽胶囊：被盖住时滑一半松手 → 回弹、不发请求
  const hc = makeClientHarness()
  const qc = (pred) => findIn(hc.root, pred)
  const sc = qc((n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  sc._rect = { left: 0, top: 0, width: 236, height: 44 }
  const pc = makePetHit(hc.document)
  hc.responder = makeResponder({ pid: 702, pingDown: false })
  dispatchDoc(hc, 'pointerdown', { target: pc.pet, clientX: 30, clientY: 20 })
  await hc.clock.advance(32)
  dispatchDoc(hc, 'pointermove', { target: pc.pet, clientX: 40, clientY: 20 })
  await hc.clock.advance(16)
  dispatchDoc(hc, 'pointermove', { target: pc.pet, clientX: 100, clientY: 20 })
  await hc.clock.advance(48)
  await new Promise((resolve) => setTimeout(resolve, 130)) // 跨过 90ms fresh 窗口，避免判轻甩
  dispatchDoc(hc, 'pointerup', { target: pc.pet, clientX: 100, clientY: 20 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await hc.clock.advance(1200)
  check('D14 被盖住时滑一半松手 → 阻尼回弹归零、不发请求、无遮罩、桌宠 0 事件', Math.abs(parseFloat(sc.styleVars['--x'])) < 0.1 && hc.fetches.filter((f) => f.method === 'POST').length === 0 && qc((n) => n.attrs['data-dsh-power'] === 'overlay') === undefined && pc.hits.pointerdown === 0 && pc.hits.pointerup === 0, sc.styleVars['--x'] + ' posts=' + hc.fetches.filter((f) => f.method === 'POST').length)

  // D-d 窄轨 36×36 圆钮被整颗盖住：轻点=关机；rect 实时跟随
  // （lite-react 按宿主 tag 复用 DOM：窄轨用例直接从 wide=false 起渲染，避免与胶囊共用同一 button 节点）
  const hd = makeClientHarness({ wide: false })
  const qd = (pred) => findIn(hd.root, pred)
  const ovd = () => qd((n) => n.attrs['data-dsh-power'] === 'overlay')
  const rd = qd((n) => n.attrs['data-dsh-power-rail'] === 'true')
  const std = { pid: 703, pingDown: false }
  hd.responder = makeResponder(std)
  const pd = makePetHit(hd.document)
  rd._rect = { left: 12, top: 600, width: 36, height: 36 }
  const stale = dispatchDoc(hd, 'pointerdown', { target: pd.pet, clientX: 18, clientY: 18 })
  check('D15 rect 挪走后旧坐标不再命中（实时 getBoundingClientRect）', stale.defaultPrevented === false && pd.hits.pointerdown === 1)
  dispatchDoc(hd, 'pointerup', { target: pd.pet, clientX: 18, clientY: 18 })
  const rHit = dispatchDoc(hd, 'pointerdown', { target: pd.pet, clientX: 30, clientY: 618 })
  await hd.clock.advance(64)
  dispatchDoc(hd, 'pointerup', { target: pd.pet, clientX: 31, clientY: 619 })
  await hd.clock.advance(40)
  check('D16 整颗被盖住的圆钮轻点 → 直接 POST shutdown + 「正在关机…」', rHit.defaultPrevented && hd.fetches.some((f) => f.url === 'api/dsh-power/shutdown' && f.method === 'POST') && Boolean(ovd()) && ovd().attrs['data-phase'] === 'shutting', JSON.stringify(hd.fetches.filter((f) => f.method === 'POST').map((f) => f.url)))
  std.pingDown = true
  await hd.clock.advance(1500)
  await new Promise((resolve) => setTimeout(resolve, 0))
  if (ovd() && qd((n) => n.attrs['data-dsh-power-ok'] === 'true')) fire(qd((n) => n.attrs['data-dsh-power-ok'] === 'true'), 'onClick', { detail: 1 })
  check('D17 圆钮关机结果屏「好」收起', ovd() === undefined)

  // D-e 圆钮被盖住时右滑 → 重启
  const he = makeClientHarness({ wide: false })
  const qe = (pred) => findIn(he.root, pred)
  const ove = () => qe((n) => n.attrs['data-dsh-power'] === 'overlay')
  const re = qe((n) => n.attrs['data-dsh-power-rail'] === 'true')
  re._rect = { left: 12, top: 600, width: 36, height: 36 }
  const pe = makePetHit(he.document)
  he.responder = makeResponder({ pid: 704, pingDown: false })
  dispatchDoc(he, 'pointerdown', { target: pe.pet, clientX: 30, clientY: 618 })
  await he.clock.advance(32)
  dispatchDoc(he, 'pointermove', { target: pe.pet, clientX: 36, clientY: 618 })
  await he.clock.advance(16)
  dispatchDoc(he, 'pointermove', { target: pe.pet, clientX: 106, clientY: 618 }) // dx=76 ≥ 72×86%
  await he.clock.advance(40)
  check('D18 被盖住的圆钮右滑过 86% → 武装（is-armed+「松开重启」）', re.className.includes('is-armed') && textOf(re).includes('松开重启') && pe.hits.pointermove === 0, re.className + ' / ' + textOf(re))
  dispatchDoc(he, 'pointerup', { target: pe.pet, clientX: 106, clientY: 618 })
  await he.clock.advance(80)
  check('D19 圆钮松手 → POST restart + 「正在重启 dsh…」，桌宠 0 事件', he.fetches.some((f) => f.url === 'api/dsh-power/restart' && f.method === 'POST') && Boolean(ove()) && ove().attrs['data-phase'] === 'restarting' && pe.hits.pointerdown === 0 && pe.hits.pointerup === 0 && !he.fetches.some((f) => f.url.includes('shutdown')), ove() && ove().attrs['data-phase'])

  // D-f 非主键、纯 click 兜底、dispose 清理
  const hf = makeClientHarness()
  const sf = findIn(hf.root, (n) => (n.className || '').includes('dsh-pwr-slider--mini'))
  sf._rect = { left: 0, top: 0, width: 236, height: 44 }
  const pf = makePetHit(hf.document)
  hf.responder = makeResponder({ pid: 705, pingDown: false })
  const right = dispatchDoc(hf, 'pointerdown', { target: pf.pet, clientX: 20, clientY: 20, button: 2 })
  check('D20 右键/非主键在 rect 内按下 → 不接管（放行给覆盖层）', right.defaultPrevented === false && pf.hits.pointerdown === 1)

  const bare = dispatchDoc(hf, 'click', { target: pf.pet, clientX: 20, clientY: 20 })
  await hf.clock.advance(40)
  check('D21 无指针序列、只剩 click（兜底）在 rect 内 → 吞掉并补发一次轻点关机', bare.defaultPrevented && bare.propagationStopped && pf.hits.click === 0 && hf.fetches.filter((f) => f.url === 'api/dsh-power/shutdown' && f.method === 'POST').length === 1, JSON.stringify(hf.fetches.map((f) => f.url)))

  const bridge = hf.effects.find((e) => e.label === 'dsh-power-button:overlay-bridge')
  check('D22 apply 注册 dsh-power-button:overlay-bridge 且返回清理函数', Boolean(bridge) && typeof bridge.dispose === 'function')
  if (bridge) bridge.dispose()
  const beforeDispose = pf.hits.pointerdown
  const afterDispose = dispatchDoc(hf, 'pointerdown', { target: pf.pet, clientX: 20, clientY: 20 })
  check('D23 dispose 后 document 捕获监听全部移除 → 桌宠重新收到 pointerdown', afterDispose.defaultPrevented === false && pf.hits.pointerdown === beforeDispose + 1, `petDown=${pf.hits.pointerdown}`)
}

async function main() {
  const args = process.argv.slice(2)
  // 隔离 DSH_HOME：宿主单测里的 appendLog 只写临时目录，不污染真实 ~/.dsh/power-control
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-power-home-'))
  process.env.DSH_HOME = isolatedHome
  try {
    if (!args.includes('--no-host')) await hostTests()
    if (!args.includes('--no-worker')) await workerTests()
    if (!args.includes('--no-client')) { await clientTests(); await catOverlayTests() }
  } finally {
    try { rmSync(isolatedHome, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = results.filter((r) => !r.ok)
  console.log('')
  console.log(`RESULT ${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) {
    console.log('FAILED: ' + failed.map((f) => f.name).join(' | '))
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
