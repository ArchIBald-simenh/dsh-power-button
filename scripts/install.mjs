#!/usr/bin/env node
/**
 * dsh-power-button 安装 / 卸载脚本
 * ============================================================================
 *   node scripts/install.mjs              安装（幂等；先备份 profile/package.json）
 *   node scripts/install.mjs --uninstall  卸载（移除依赖项、bundles 条目与 node_modules 链接）
 *
 * 做的事：
 *   1. 校验插件自身（lib/index.js 可 import、导出 apply/name；lib/client.js 语法通过）
 *   2. 备份 <profile>/package.json → <profile>/_backup-dsh-power-button-<时间戳>/
 *   3. package.json：dependencies["dsh-power-button"] = "link:<插件绝对路径>"
 *                    dsh.profile.bundles 追加 "dsh-power-button"（去重）
 *   4. node_modules/dsh-power-button → junction 到插件目录（无需管理员权限）
 *   5. 回读校验；任何一步失败自动恢复备份并清理本次创建的链接
 *
 * 可用环境变量：DSH_HOME（默认 ~/.dsh）、DSH_POWER_PROFILE（默认 <DSH_HOME>/profiles/web）
 * ============================================================================
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const NAME = 'dsh-power-button'
const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')
const PROFILE = process.env.DSH_POWER_PROFILE ? resolve(process.env.DSH_POWER_PROFILE) : join(DSH_HOME, 'profiles', 'web')
const PROFILE_PKG = join(PROFILE, 'package.json')
const MODULES = join(PROFILE, 'node_modules')
const LINK = join(MODULES, NAME)
const UNINSTALL = process.argv.slice(2).includes('--uninstall')

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function toPosix(p) {
  return p.split(String.fromCharCode(92)).join('/')
}

function fail(message) {
  console.error(`[install] 失败：${message}`)
  process.exitCode = 1
  throw new Error(message)
}

function readPkg() {
  if (!existsSync(PROFILE_PKG)) fail(`找不到 ${PROFILE_PKG}`)
  try {
    return JSON.parse(readFileSync(PROFILE_PKG, 'utf8'))
  } catch (error) {
    return fail(`profile/package.json 不是合法 JSON：${String(error?.message ?? error)}`)
  }
}

function writePkg(pkg) {
  writeFileSync(PROFILE_PKG, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
}

function linkState(target) {
  try {
    const st = lstatSync(target)
    return st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file'
  } catch {
    return 'none'
  }
}

function removeLink(target) {
  const state = linkState(target)
  if (state === 'none') return
  if (state !== 'link') fail(`${target} 不是链接（是真实 ${state}），拒绝删除`)
  unlinkSync(target)
}

async function verifySelf() {
  execFileSync(process.execPath, ['--check', join(ROOT, 'lib', 'client.js')], { stdio: 'pipe' })
  execFileSync(process.execPath, ['--check', join(ROOT, 'lib', 'restart-worker.mjs')], { stdio: 'pipe' })
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  if (typeof mod.apply !== 'function') fail('lib/index.js 没有导出 apply')
  if (mod.name !== NAME) fail(`lib/index.js 导出的 name 是 ${String(mod.name)}，期望 ${NAME}`)
}

async function install() {
  await verifySelf()
  const pkg = readPkg()
  pkg.dependencies = pkg.dependencies || {}
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  pkg.dsh.profile.bundles = bundles

  const backupDir = join(PROFILE, `_backup-dsh-power-button-${stamp()}`)
  mkdirSync(backupDir, { recursive: true })
  copyFileSync(PROFILE_PKG, join(backupDir, 'package.json'))
  const lock = join(PROFILE, 'pnpm-lock.yaml')
  if (existsSync(lock)) copyFileSync(lock, join(backupDir, 'pnpm-lock.yaml'))
  console.log(`[install] 备份：${backupDir}`)

  const originalText = readFileSync(PROFILE_PKG, 'utf8')
  const originalLinkState = linkState(LINK)
  if (originalLinkState !== 'none' && originalLinkState !== 'link') {
    fail(`${LINK} 已存在且不是链接（${originalLinkState}），先手动处理`)
  }
  try {
    pkg.dependencies[NAME] = 'link:' + toPosix(ROOT)
    if (!pkg.dsh.profile.bundles.includes(NAME)) pkg.dsh.profile.bundles.push(NAME)
    writePkg(pkg)

    mkdirSync(MODULES, { recursive: true })
    if (linkState(LINK) === 'link') removeLink(LINK)
    symlinkSync(ROOT, LINK, 'junction')

    // 回读校验
    const back = JSON.parse(readFileSync(PROFILE_PKG, 'utf8'))
    if (back.dependencies?.[NAME] !== 'link:' + toPosix(ROOT)) fail('回读校验：dependencies 未写入')
    if (!back.dsh?.profile?.bundles?.includes(NAME)) fail('回读校验：bundles 未写入')
    if (!existsSync(join(LINK, 'package.json'))) fail('回读校验：node_modules 链接无效')
    const linkedName = JSON.parse(readFileSync(join(LINK, 'package.json'), 'utf8')).name
    if (linkedName !== NAME) fail(`回读校验：链接指向的包名是 ${linkedName}`)
    console.log(`[install] 已写入 dependencies[${NAME}] = link:${toPosix(ROOT)}`)
    console.log(`[install] 已追加 dsh.profile.bundles（第 ${back.dsh.profile.bundles.length} 项）`)
    console.log(`[install] 已建立 node_modules/${NAME} → ${ROOT}`)
    console.log(`[install] 完成。重启 dsh 后生效；回滚：node scripts/install.mjs --uninstall 或从 ${backupDir} 还原 package.json`)
  } catch (error) {
    console.error(`[install] 出错，自动回滚：${String(error?.message ?? error)}`)
    try { writeFileSync(PROFILE_PKG, originalText, 'utf8') } catch { /* ignore */ }
    try { if (originalLinkState === 'none' && linkState(LINK) === 'link') removeLink(LINK) } catch { /* ignore */ }
    throw error
  }
}

function uninstall() {
  const pkg = readPkg()
  if (pkg.dependencies && NAME in pkg.dependencies) delete pkg.dependencies[NAME]
  const bundles = pkg.dsh?.profile?.bundles
  if (Array.isArray(bundles)) pkg.dsh.profile.bundles = bundles.filter((item) => item !== NAME)
  writePkg(pkg)
  if (linkState(LINK) === 'link') removeLink(LINK)
  console.log(`[install] 已卸载 ${NAME}：dependencies、bundles 与 node_modules 链接已清理（备份目录保留，可手动删除）`)
}

try {
  if (UNINSTALL) uninstall()
  else await install()
} catch {
  process.exitCode = 1
}
