#!/usr/bin/env node
/**
 * dsh-power-button — 重启看门狗（detached 子进程）
 * ============================================================================
 * 用法（由 lib/index.js 的 handleRestart 拼好）：
 *   node lib/restart-worker.mjs <base64url(JSON payload)>
 *
 * payload: { pid, execPath, bin, args, cwd, port, noOpen, logDir, requestedAt }
 *
 * 流程：
 *   1. 旧 PID 退出（process.kill(pid,0) 抛 ESRCH 视为已退出；EPERM 视为仍在）
 *   2. 127.0.0.1:port 不可连（TCP connect 被拒）
 *   3. detached spawn `execPath [bin, ...args, --no-open]`，stdout/stderr 追加到
 *      <logDir>/server.log
 *   4. 轮询 GET http://127.0.0.1:port/api/dsh-power/ping，直到 200 或 30s 超时
 *   5. 每步写 <logDir>/restart.log 与 <logDir>/last.json
 * ============================================================================
 */

import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'

const WAIT_EXIT_MS = 15000
const WAIT_PORT_MS = 15000
const HEALTH_MS = 30000
const POLL_MS = 120

function decodePayload() {
  const raw = process.argv[2]
  if (!raw) throw new Error('missing payload argument')
  const json = Buffer.from(String(raw), 'base64url').toString('utf8')
  const p = JSON.parse(json)
  for (const key of ['pid', 'execPath', 'bin', 'cwd', 'logDir']) {
    if (p[key] === undefined || p[key] === null || p[key] === '') throw new Error(`payload.${key} missing`)
  }
  if (!Array.isArray(p.args)) p.args = []
  if (!Number.isFinite(Number(p.port))) p.port = 3080
  return p
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && error.code === 'ESRCH') return false
    return true // EPERM 等：进程大概率还在
  }
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve(value)
    }
    socket.setTimeout(400, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

async function httpPing(port) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1200)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/dsh-power/ping`, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return { ok: false, status: response.status }
    const body = await response.json().catch(() => null)
    return { ok: Boolean(body && body.ok === true), status: response.status, body }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  } finally {
    clearTimeout(timer)
  }
}

function makeLogger(payload) {
  let dir = payload && typeof payload.logDir === 'string' && payload.logDir ? payload.logDir : null
  const stamp = () => new Date().toISOString()
  const log = (line) => {
    const text = `[${stamp()}] [worker ${process.pid}] ${line}\n`
    try {
      if (dir) {
        mkdirSync(dir, { recursive: true })
        appendFileSync(join(dir, 'restart.log'), text)
      }
    } catch { /* ignore */ }
    try { process.stdout.write(text) } catch { /* ignore */ }
  }
  const writeLast = (data) => {
    try {
      if (!dir) return
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'last.json'), JSON.stringify({ ...data, updatedAt: stamp() }, null, 2))
    } catch { /* ignore */ }
  }
  return { log, writeLast, setDir: (d) => { dir = d }, dir: () => dir }
}

async function main() {
  let payload
  try {
    payload = decodePayload()
  } catch (error) {
    process.stderr.write(`[worker] bad payload: ${String(error?.message ?? error)}\n`)
    process.exitCode = 2
    return
  }
  const { log, writeLast } = makeLogger(payload)
  const port = Number(payload.port) || 3080
  const t0 = Date.now()
  const state = {
    ok: false,
    stage: 'starting',
    oldPid: Number(payload.pid),
    workerPid: process.pid,
    port,
    bin: payload.bin,
    args: payload.args,
    cwd: payload.cwd,
    requestedAt: payload.requestedAt ?? null,
  }
  writeLast(state)
  log(`start oldPid=${payload.pid} port=${port} bin=${payload.bin} args=${JSON.stringify(payload.args)}`)

  // 1. 等旧 PID 退出
  state.stage = 'wait-old-exit'
  writeLast(state)
  const exitDeadline = Date.now() + WAIT_EXIT_MS
  while (Date.now() < exitDeadline && pidAlive(Number(payload.pid))) await sleep(POLL_MS)
  const oldGone = !pidAlive(Number(payload.pid))
  log(`old pid ${payload.pid} ${oldGone ? 'exited' : 'still alive after ' + WAIT_EXIT_MS + 'ms'}`)

  // 2. 等端口释放
  state.stage = 'wait-port-free'
  writeLast(state)
  const portDeadline = Date.now() + WAIT_PORT_MS
  let free = false
  while (Date.now() < portDeadline) {
    if (!(await portOpen(port))) { free = true; break }
    await sleep(POLL_MS)
  }
  if (!free) {
    state.stage = 'failed'
    state.error = `port 127.0.0.1:${port} still in use after ${WAIT_PORT_MS}ms (old pid ${oldGone ? 'exited' : 'alive'})`
    writeLast(state)
    log(`ABORT ${state.error}`)
    return
  }
  log(`port ${port} free after ${Date.now() - t0}ms`)

  // 3. 拉起新 dsh
  const args = payload.args.slice()
  if (payload.noOpen !== false && !args.includes('--no-open')) args.push('--no-open')
  state.args = args
  state.stage = 'spawning'
  writeLast(state)
  let fd = 'ignore'
  try {
    fd = openSync(join(payload.logDir, 'server.log'), 'a')
  } catch (error) {
    log(`cannot open server.log (${String(error?.message ?? error)}); child stdio -> ignore`)
    fd = 'ignore'
  }
  let child
  try {
    child = spawn(payload.execPath, [payload.bin, ...args], {
      cwd: payload.cwd,
      env: process.env,
      detached: true,
      stdio: fd === 'ignore' ? 'ignore' : ['ignore', fd, fd],
      windowsHide: false,
    })
  } catch (error) {
    if (fd !== 'ignore') { try { closeSync(fd) } catch { /* ignore */ } }
    state.stage = 'failed'
    state.error = `spawn failed: ${String(error?.message ?? error)}`
    writeLast(state)
    log(`ABORT ${state.error}`)
    return
  }
  if (fd !== 'ignore') { try { closeSync(fd) } catch { /* ignore */ } }
  let spawnError = null
  let childExit = null
  child.once('error', (error) => { spawnError = error })
  child.once('exit', (code, signal) => { childExit = { code, signal } })
  if (typeof child.unref === 'function') child.unref()
  state.newPid = child.pid ?? null
  log(`spawned new dsh pid=${child.pid} args=${JSON.stringify(args)}`)
  await sleep(700)
  if (spawnError) {
    state.stage = 'failed'
    state.error = `spawn error: ${String(spawnError.message ?? spawnError)}`
    writeLast(state)
    log(`ABORT ${state.error}`)
    return
  }
  state.stage = 'wait-health'
  writeLast(state)

  // 4. 健康轮询
  const healthDeadline = Date.now() + HEALTH_MS
  let last = { ok: false }
  while (Date.now() < healthDeadline) {
    if (childExit) break
    last = await httpPing(port)
    if (last.ok) break
    if (childExit) break
    await sleep(400)
  }
  if (last.ok) {
    state.ok = true
    state.stage = 'healthy'
    state.newPid = Number(last.body?.pid ?? state.newPid ?? 0) || state.newPid
    state.health = last.body ?? null
    writeLast(state)
    log(`HEALTHY pid=${last.body?.pid} port=${port} after ${Date.now() - t0}ms`)
    return
  }
  state.stage = 'failed'
  state.error = childExit
    ? `new dsh exited early (code=${childExit.code}, signal=${childExit.signal}); see server.log`
    : `new dsh not healthy within ${HEALTH_MS}ms: ${JSON.stringify(last)}`
  writeLast(state)
  log(`ABORT ${state.error}`)
}

main()
  .catch((error) => {
    try { process.stderr.write(`[worker] fatal: ${String(error?.stack ?? error)}\n`) } catch { /* ignore */ }
    process.exitCode = 1
  })
  .finally(() => {
    // 有未关闭的 fetch/socket 句柄时也能自然退出
    setTimeout(() => { try { process.exit(process.exitCode ?? 0) } catch { /* ignore */ } }, 50).unref?.()
  })
