#!/usr/bin/env node
/**
 * preview.mjs — 把 lib/client.js 里的 CSS 抽出来，拼两张静态预览页（浅色/深色），
 * 再用本机 Chrome/Edge 无头截图，作为视觉验收入口（不依赖 dsh 运行、不启动 React）。
 *
 *   node scripts/preview.mjs [输出目录]
 * 默认输出到仓库根目录下的 preview/
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OUT = resolve(process.argv[2] || join(ROOT, 'preview'))
const CLIENT = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')

const start = CLIENT.indexOf('const CSS = `')
const end = CLIENT.indexOf('\n`\n', start)
if (start < 0 || end < 0) { console.error('找不到 CSS 模板'); process.exit(1) }
const CSS = CLIENT.slice(start + 'const CSS = `'.length, end)

const GLYPH = `<svg class="dsh-pwr-glyph" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2v8.2"/><path d="M7.4 6.3a7.6 7.6 0 1 0 9.2 0"/></svg>`
const GLYPH_30 = GLYPH.replace('width="18" height="18"', 'width="30" height="30"').replace('stroke-width="2.4"', 'stroke-width="2.1"')
const WARN = `<svg class="dsh-pwr-glyph" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.4v5.8"/><path d="M12 16.5h.01"/></svg>`

/** 宽侧栏 44px 胶囊（GlassSlider mini 的 DOM 结构）。armed = 右滑过上阈值的武装态。 */
function sliderMini(armed) {
  const x = armed ? 150 : 0
  const p = armed ? 1 : 0
  const s = armed ? 1.12 : 1
  const vars = `--x:${x}px;--sx:${s};--sy:${s};--cx:${22 + x}px;--rx:${18 * s}px;--ry:${18 * s}px;--lens:${armed ? 0.3 : 0};--label-o:1;--fill-o:${p}`
  return `<button type="button" class="dsh-pwr-slider dsh-pwr-slider--mini${armed ? ' is-armed' : ''}" style="${vars}">
    <span class="dsh-pwr-fill"></span>
    <span class="dsh-pwr-label">${armed ? '松开重启' : '轻点关机 · 右滑重启'}</span>
    <span class="dsh-pwr-knob">${GLYPH}</span>
  </button>`
}

/** 窄轨 36×36 圆钮（RailPowerButton 的 DOM 结构）：idle / drag（69%）/ armed（97%）。 */
function railBtn(state) {
  const x = state === 'idle' ? 0 : state === 'drag' ? 5.5 : 8
  const sx = state === 'idle' ? 1 : state === 'armed' ? 1.12 : 1.1
  const hint = state === 'armed' ? '松开重启' : state === 'drag' ? '右滑重启' : ''
  const cls = 'dsh-pwr-rail-btn' + (state === 'drag' ? ' is-dragging' : '') + (state === 'armed' ? ' is-armed' : '')
  return `<button type="button" class="${cls}" style="--x:${x}px;--sx:${sx};--sy:${sx};--p:${state === 'idle' ? 0 : state === 'drag' ? 0.69 : 0.97}">${GLYPH}${hint ? `<span class="dsh-pwr-rail-hint">${hint}</span>` : ''}</button>`
}

/** 全屏过程/结果屏（OverlayPower 的 DOM 结构）。 */
function cardState(kind, title, sub, withOk) {
  const badge = kind === 'busy'
    ? `<div class="dsh-pwr-badge dsh-pwr-badge--busy"><span class="dsh-pwr-spinner"></span></div>`
    : kind === 'warn'
      ? `<div class="dsh-pwr-badge dsh-pwr-badge--warn">${WARN}</div>`
      : `<div class="dsh-pwr-badge dsh-pwr-badge--off">${GLYPH_30}</div>`
  return `<div class="dsh-pwr-card" role="alertdialog">${badge}<div class="dsh-pwr-title">${title}</div><div class="dsh-pwr-sub">${sub}</div>${withOk ? '<button type="button" class="dsh-pwr-btn">好</button>' : ''}</div>`
}

const PREVIEW_CSS = `
html, body { margin: 0; }
body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif; background: #ececf1; color: #1d1d1f; min-height: 100vh; }
body[data-ds-dark-theme] { background: #101013; color: #f5f5f7; }
.pv-wrap { display: flex; flex-wrap: wrap; gap: 22px 26px; padding: 24px; box-sizing: border-box; justify-content: center; align-items: flex-start; width: 1400px; margin: 0 auto; }
.pv-col { display: flex; flex-direction: column; gap: 10px; }
.pv-col--side { width: 300px; }
.pv-col--frame { width: 470px; }
.pv-side { background: #f4f4f7; border-radius: 16px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
body[data-ds-dark-theme] .pv-side { background: #1c1c20; }
.pv-rail { width: 56px; align-items: center; gap: 34px; padding: 14px 10px 12px; align-self: flex-start; }
.pv-railrow { display: flex; gap: 22px; align-items: flex-start; }
.pv-frame { position: relative; height: 400px; border-radius: 20px; overflow: hidden; background: linear-gradient(135deg, #cfd9e8, #e8dfd4); }
body[data-ds-dark-theme] .pv-frame { background: linear-gradient(135deg, #16202e, #2b1f2a); }
.pv-label { font-size: 12px; opacity: .62; padding-left: 4px; }
`

function pageHtml(dark) {
  const attr = dark ? ' data-ds-dark-theme' : ''
  const title = dark ? '深色' : '浅色'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>dsh-power-button 预览 · ${title}</title>
<style>${CSS}
${PREVIEW_CSS}</style></head>
<body${attr}>
<div class="pv-wrap">
  <div class="pv-col pv-col--side">
    <div class="pv-label">sidebar.footer.action · 宽侧栏胶囊（轻点关机 · 右滑重启）</div>
    <div class="pv-side"><div class="dsh-pwr-seat dsh-pwr-seat--wide">${sliderMini(false)}</div></div>
    <div class="pv-label">胶囊右滑武装（松开重启）</div>
    <div class="pv-side"><div class="dsh-pwr-seat dsh-pwr-seat--wide">${sliderMini(true)}</div></div>
    <div class="pv-label">!wide · 56px 轨道圆钮：常态 / 右滑 69% / 武装 97%</div>
    <div class="pv-railrow">
      <div class="pv-side pv-rail"><div class="dsh-pwr-seat dsh-pwr-seat--rail">${railBtn('idle')}</div></div>
      <div class="pv-side pv-rail"><div class="dsh-pwr-seat dsh-pwr-seat--rail">${railBtn('drag')}</div></div>
      <div class="pv-side pv-rail"><div class="dsh-pwr-seat dsh-pwr-seat--rail">${railBtn('armed')}</div></div>
    </div>
  </div>
  <div class="pv-col pv-col--frame">
    <div class="pv-label">点按后直接亮出过程屏 · 正在关机…</div>
    <div class="pv-frame"><div class="dsh-pwr-overlay" data-phase="shutting"><div class="dsh-pwr-backdrop"></div>${cardState('busy', '正在关机…', 'dsh 正在关闭全部会话与终端', false)}</div></div>
    <div class="pv-label">结果屏 · dsh 已关闭</div>
    <div class="pv-frame"><div class="dsh-pwr-overlay" data-phase="off"><div class="dsh-pwr-backdrop"></div>${cardState('off', 'dsh 已关闭', '可关闭此标签页；重新启动请在终端执行 dsh web', true)}</div></div>
  </div>
  <div class="pv-col pv-col--frame">
    <div class="pv-label">滑动松手后 · 正在重启 dsh…（新 PID 自动刷新）</div>
    <div class="pv-frame"><div class="dsh-pwr-overlay" data-phase="restarting"><div class="dsh-pwr-backdrop"></div>${cardState('busy', '正在重启 dsh…', '完成后页面会自动刷新', false)}</div></div>
    <div class="pv-label">失败屏 · 操作没有完成</div>
    <div class="pv-frame"><div class="dsh-pwr-overlay" data-phase="failed"><div class="dsh-pwr-backdrop"></div>${cardState('warn', '操作没有完成', '旧 dsh 进程没有退出或新进程没有上线，请查看 ~/.dsh/power-control/restart.log', true)}</div></div>
  </div>
</div>
</body></html>`
}

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean)
const browser = CANDIDATES.find((p) => existsSync(p))

mkdirSync(OUT, { recursive: true })
const written = []
for (const dark of [false, true]) {
  const name = dark ? 'dark' : 'light'
  const htmlPath = join(OUT, `preview-${name}.html`)
  writeFileSync(htmlPath, pageHtml(dark), 'utf8')
  written.push(htmlPath)
}
console.log('HTML 已写入：')
for (const p of written) console.log('  ' + p + ' (' + statSync(p).size + ' bytes)')
if (!browser) {
  console.log('未找到 Chrome/Edge，跳过截图')
} else {
  console.log('浏览器：' + browser)
  for (const name of ['light', 'dark']) {
    const htmlPath = join(OUT, `preview-${name}.html`)
    const pngPath = join(OUT, `preview-${name}.png`)
    try {
      execFileSync(browser, [
        '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
        '--user-data-dir=' + join(OUT, 'chrome-profile'),
        '--window-size=1400,1040', '--virtual-time-budget=2500',
        '--screenshot=' + pngPath,
        pathToFileURL(htmlPath).href,
      ], { stdio: 'pipe', timeout: 90000 })
      console.log(`  ${name}: ${pngPath} (${existsSync(pngPath) ? statSync(pngPath).size : 0} bytes)`)
    } catch (error) {
      console.log(`  ${name}: 截图失败 ${String(error?.message ?? error).slice(0, 200)}`)
    }
  }
}
