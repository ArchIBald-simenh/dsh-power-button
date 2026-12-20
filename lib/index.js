/**
 * dsh-power-button — 宿主半边
 * ============================================================================
 * 注册只给本机用的 exact 路由（dsh-host-webserver）：
 *
 *   GET  /api/dsh-power/ping       → { ok:true, pid, port, plugin, uptime }
 *   POST /api/dsh-power/shutdown   → 走 dsh 自己的关闭链路：ctx.get('appExit')(0)
 *   POST /api/dsh-power/restart    → 先 detached spawn lib/restart-worker.mjs，
 *                                    再调 appExit(0)；worker 等旧 PID 退出、端口释放后
 *                                    以原 argv/cwd/env 重新拉起 `node <dsh>/lib/bin.js ...`
 *
 * 同时注册不带 /api 前缀的别名（/dsh-power/*），与 dsh-qwen-paint 的做法一致。
 *
 * 校验（在认证栅栏之前命中，所以必须自己做）：
 *   1. isLocalRequest(req)：Host 只允许 localhost / 127.0.0.1 / [::1]，
 *      remoteAddress 只允许 127.0.0.1 / ::1 / ::ffff:127.0.0.1（照 dsh-qwen-paint）。
 *   2. 方法必须匹配（不匹配 405 + Allow）。
 *   3. POST 必须带 `x-dsh-power: 1` 自定义头（跨站表单带不上；跨站 fetch 会触发预检，
 *      而本路由从不返回任何 CORS 头），且若带 Origin 必须与 Host 同源。
 *
 * 状态目录（运行时创建）：$DSH_HOME/power-control（默认 ~/.dsh/power-control）
 *   restart.log  worker 与请求日志
 *   server.log   新 dsh 进程的 stdout/stderr
 *   last.json    最近一次重启结果
 * ============================================================================
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-power-button'
export const inject = []

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, 'restart-worker.mjs')
const HEADER = 'x-dsh-power'

const ROUTES = {
  ping: ['/api/dsh-power/ping', '/dsh-power/ping'],
  shutdown: ['/api/dsh-power/shutdown', '/dsh-power/shutdown'],
  restart: ['/api/dsh-power/restart', '/dsh-power/restart'],
}

const DEFAULTS = Object.freeze({ noOpen: true, delayMs: 150 })

/** 状态目录：遵循 DSH_HOME，否则 ~/.dsh/power-control。 */
function stateDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'power-control')
}

/** 只放行本机请求（与 dsh-qwen-paint 的 isLocalRequest 一致）。 */
export function isLocalRequest(req) {
  const host = String(req?.headers?.host ?? '').toLowerCase()
  const remote = String(req?.socket?.remoteAddress ?? '')
  const hostOk = host === '' || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/u.test(host)
  const remoteOk = remote === '' || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  return hostOk && remoteOk
}

/** Origin 若存在，必须与 Host 同源（协议只认 http/https）。 */
export function originMatchesHost(req) {
  const origin = req?.headers?.origin
  if (origin === undefined || origin === null || origin === '') return true
  const host = String(req?.headers?.host ?? '').toLowerCase()
  if (host === '') return false
  let parsed
  try {
    parsed = new URL(String(origin))
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.host.toLowerCase() === host
}

/** 回 JSON；任何序列化异常都降级成可读错误体。 */
export function respondJson(res, body, code = 200, extraHeaders = undefined) {
  try {
    const text = JSON.stringify(body)
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    })
    res.end(text)
  } catch (error) {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({ ok: false, reason: String(error?.message ?? error) }))
    } catch {
      /* 连接已经没了 */
    }
  }
}

function appendLog(line) {
  try {
    const dir = stateDir()
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'restart.log'), `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/**
 * 宿主侧入口。用局部 `root.inject(['webServer'], cb)` 等依赖，避免对象级 inject 把整个 apply 推迟。
 * @param {import('@deepseek-ai/cordis').Context} root
 * @param {{ noOpen?: boolean, delayMs?: number }} [rawConfig]
 */
export function apply(root, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const delayMs = Number.isFinite(Number(config.delayMs))
    ? Math.max(0, Math.min(5000, Number(config.delayMs)))
    : DEFAULTS.delayMs
  let pending = false

  if (typeof root?.inject !== 'function') {
    console.warn('[dsh-power-button] 宿主没有 root.inject，插件未挂载')
    return
  }

  root.inject(['webServer'], (ctx) => {
    const webServer = ctx?.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      console.warn('[dsh-power-button] webServer 不可用，跳过路由注册')
      return
    }

    /** 运行期取 appExit（别在模块顶层缓存）；先看子 ctx，再回退 root。 */
    const getExit = () => {
      try {
        const fn = typeof ctx.get === 'function' ? ctx.get('appExit') : undefined
        if (typeof fn === 'function') return fn
      } catch { /* ignore */ }
      try {
        const fn = typeof root.get === 'function' ? root.get('appExit') : undefined
        if (typeof fn === 'function') return fn
      } catch { /* ignore */ }
      return undefined
    }

    const guard = (req, res, method, opts = {}) => {
      if (!isLocalRequest(req)) {
        respondJson(res, { ok: false, reason: 'local requests only' }, 403)
        return false
      }
      const actual = String(req?.method ?? '').toUpperCase()
      if (actual !== method) {
        respondJson(res, { ok: false, reason: 'method not allowed' }, 405, { Allow: method })
        return false
      }
      if (opts.post === true) {
        const marker = req?.headers?.[HEADER]
        if (marker !== '1') {
          respondJson(res, { ok: false, reason: 'missing x-dsh-power header' }, 403)
          return false
        }
        if (!originMatchesHost(req)) {
          respondJson(res, { ok: false, reason: 'origin mismatch' }, 403)
          return false
        }
      }
      return true
    }

    const scheduleExit = (code) => {
      const exit = getExit()
      if (typeof exit !== 'function') return false
      setTimeout(() => {
        try {
          exit(code)
        } catch (error) {
          appendLog(`appExit failed: ${String(error?.stack ?? error)}`)
        }
      }, delayMs)
      return true
    }

    /* ---------------------------------------------------------------- ping ---- */
    const handlePing = (req, res) => {
      if (!guard(req, res, 'GET')) return
      respondJson(res, {
        ok: true,
        plugin: name,
        pid: process.pid,
        port: Number(webServer.port) || 0,
        uptime: Math.round(process.uptime()),
      })
    }

    /* ------------------------------------------------------------ shutdown ---- */
    const handleShutdown = (req, res) => {
      if (!guard(req, res, 'POST', { post: true })) return
      if (pending) {
        respondJson(res, { ok: false, reason: 'busy' }, 409)
        return
      }
      if (typeof getExit() !== 'function') {
        respondJson(res, { ok: false, reason: 'appExit unavailable' }, 501)
        return
      }
      pending = true
      appendLog(`shutdown requested pid=${process.pid} port=${Number(webServer.port) || 0}`)
      respondJson(res, { ok: true, action: 'shutdown', pid: process.pid, port: Number(webServer.port) || 0 }, 202)
      scheduleExit(0)
    }

    /* ------------------------------------------------------------- restart ---- */
    const handleRestart = (req, res) => {
      if (!guard(req, res, 'POST', { post: true })) return
      if (pending) {
        respondJson(res, { ok: false, reason: 'busy' }, 409)
        return
      }
      if (typeof getExit() !== 'function') {
        respondJson(res, { ok: false, reason: 'appExit unavailable' }, 501)
        return
      }
      try {
        const dir = stateDir()
        mkdirSync(dir, { recursive: true })
        const port = Number(webServer.port)
        const payload = {
          pid: process.pid,
          execPath: process.execPath,
          bin: process.argv[1],
          args: process.argv.slice(2),
          cwd: process.cwd(),
          port: Number.isFinite(port) && port > 0 ? port : 3080,
          noOpen: config.noOpen !== false,
          logDir: dir,
          requestedAt: new Date().toISOString(),
        }
        if (typeof payload.bin !== 'string' || payload.bin === '') {
          throw new Error('process.argv[1] is empty; cannot locate dsh bin.js')
        }
        const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
        const worker = spawn(process.execPath, [WORKER, encoded], {
          cwd: payload.cwd,
          env: process.env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        })
        worker.on('error', (error) => {
          try { appendLog(`restart worker spawn error: ${String(error?.message ?? error)}`) } catch { /* ignore */ }
        })
        if (typeof worker.unref === 'function') worker.unref()
        if (worker.pid === undefined || worker.pid === null) {
          throw new Error('restart worker did not provide a pid')
        }
        pending = true
        appendLog(`restart requested pid=${process.pid} workerPid=${worker.pid} port=${payload.port} bin=${payload.bin} args=${JSON.stringify(payload.args)}`)
        respondJson(res, { ok: true, action: 'restart', pid: process.pid, workerPid: worker.pid, port: payload.port }, 202)
        scheduleExit(0)
      } catch (error) {
        appendLog(`restart setup failed: ${String(error?.stack ?? error)}`)
        respondJson(res, { ok: false, reason: String(error?.message ?? error) }, 500)
      }
    }

    try {
      ctx.effect(() => {
        const disposers = [
          ...ROUTES.ping.map((path) => webServer.register({ kind: 'exact', path, handler: handlePing })),
          ...ROUTES.shutdown.map((path) => webServer.register({ kind: 'exact', path, handler: handleShutdown })),
          ...ROUTES.restart.map((path) => webServer.register({ kind: 'exact', path, handler: handleRestart })),
        ]
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      }, 'dsh-power-button:routes')
    } catch (error) {
      console.warn(`[dsh-power-button] 注册路由失败：${String(error?.message ?? error)}`)
    }
  })
}

/** 给自测用的内部导出（真机不依赖这些）。 */
export const __internal = {
  DEFAULTS,
  ROUTES,
  HEADER,
  WORKER,
  stateDir,
  isLocalRequest,
  originMatchesHost,
  respondJson,
}
