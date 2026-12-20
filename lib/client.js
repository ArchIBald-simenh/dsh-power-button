/**
 * dsh-power-button — 客户端半边（非 ESM，走 window.__ModuleLoader__）
 * ============================================================================
 * ① sidebar.footer.action：苹果液态玻璃电源控件。
 *      · 宽侧栏（wide）：44px 玻璃胶囊，32px 玻璃圆钮 + 电源图标。
 *        轻点 = 打开全屏电源面板；按住右滑到 86% = 直接重启 dsh（阻尼回弹，松手复位）。
 *      · 收起成 56px 轨道（!wide）：36×36 圆形玻璃电源钮，点按打开面板。
 * ② shell.overlay：全屏苹果风格电源面板。
 *      暗化 + 毛玻璃卡片；大号电源圆钮（轻按 = 关机）+ iOS 式「滑动来重启」滑条
 *      （拖动把手带抬升/果冻/阻尼回弹，滑到 86% 或轻甩松手 = 重启）。
 *      状态页：正在关机… → dsh 已关闭 / 正在重启 dsh… → 轮询 /api/dsh-power/ping
 *      等到新进程上线后自动刷新页面；失败给出原因与日志路径。
 *
 * 物理参数沿用 ios-call-slider（MIT）：
 *   LIFT 1.2 / DONE_AT 0.86 / FOLLOW 260 / 弹簧 back[420,33] home[300,34] lift[600,25] jelly[240,8.5]
 * ============================================================================
 */

if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
  window.__ModuleLoader__.load({
    id: 'dsh-power-button',
    factory: (require) => {
      var module = { exports: {} }
      var exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      let React = null
      try {
        const seed = require('react')
        React = seed && seed.default ? seed.default : seed
      } catch (err) {
        React = null
      }

      const PLUGIN_ID = 'dsh-power-button'
      const STYLE_ID = 'dsh-power-button-style'
      const FOOTER_SLOT = 'sidebar.footer.action'
      const OVERLAY_SLOT = 'shell.overlay'
      const FOOTER_ID = 'dsh-power-button'
      const OVERLAY_ID = 'dsh-power-button.overlay'
      const LOG_HINT = '~/.dsh/power-control/restart.log'

      function warn(message) {
        try {
          console.warn('[dsh-power-button] ' + message)
        } catch (err) { /* ignore */ }
      }

      function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms))
      }

      function clamp(value, min, max) {
        return value < min ? min : value > max ? max : value
      }

      function smooth(edge0, edge1, x) {
        const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
        return t * t * (3 - 2 * t)
      }

      /* ─────────────────────────── 电源图标（SF Symbols 风格内联 SVG） ─────────── */

      function powerSvg(size, strokeWidth) {
        return React.createElement(
          'svg',
          {
            className: 'dsh-pwr-glyph',
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: strokeWidth || 2.3,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          React.createElement('path', { d: 'M12 3.2v8.2' }),
          React.createElement('path', { d: 'M7.4 6.3a7.6 7.6 0 1 0 9.2 0' }),
        )
      }

      /* ─────────────────────────── 与宿主通信 ─────────────────────────── */

      async function getPing() {
        const urls = ['api/dsh-power/ping', '/api/dsh-power/ping']
        for (let i = 0; i < urls.length; i += 1) {
          try {
            const response = await fetch(urls[i], { cache: 'no-store', headers: { accept: 'application/json' } })
            if (!response.ok) continue
            const body = await response.json().catch(() => null)
            if (body && body.ok === true) return body
          } catch (err) { /* 试下一个 */ }
        }
        return null
      }

      async function postPower(action) {
        const urls = ['api/dsh-power/' + action, '/api/dsh-power/' + action]
        let lastError = null
        for (let i = 0; i < urls.length; i += 1) {
          try {
            const response = await fetch(urls[i], {
              method: 'POST',
              cache: 'no-store',
              headers: { 'x-dsh-power': '1', accept: 'application/json' },
            })
            let body = null
            try { body = await response.json() } catch (err) { body = null }
            return {
              status: response.status,
              ok: Boolean(response.ok && body && body.ok === true),
              reason: body && body.reason ? String(body.reason) : (response.ok ? '' : 'HTTP ' + response.status),
              body: body,
              network: false,
            }
          } catch (err) {
            lastError = err
          }
        }
        return { status: 0, ok: false, network: true, reason: String((lastError && lastError.message) || lastError || 'network error'), body: null }
      }

      /* ─────────────────────────── 面板状态仓库（footer 与 overlay 两个槽共享） ─────────── */

      let snapshot = { phase: 'idle', detail: '' }
      const listeners = new Set()

      function setSnapshot(patch) {
        snapshot = { phase: patch.phase, detail: patch.detail || '' }
        Array.from(listeners).forEach((listener) => {
          try { listener() } catch (err) { /* ignore */ }
        })
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }

      function getSnapshot() {
        return snapshot
      }

      function usePowerState() {
        if (typeof React.useSyncExternalStore === 'function') {
          return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
        }
        const pair = React.useState(getSnapshot)
        const value = pair[0]
        const setValue = pair[1]
        React.useEffect(() => subscribe(() => setValue(getSnapshot())), [])
        return value
      }

      function isBusy() {
        return snapshot.phase === 'shutting' || snapshot.phase === 'restarting'
      }

      /** 仅结果屏（off / failed）可以点「好」收起；流程中的 shutting / restarting 不可关闭。 */
      function dismissResult() {
        if (snapshot.phase !== 'off' && snapshot.phase !== 'failed') return
        flowToken += 1
        setSnapshot({ phase: 'idle' })
      }

      let flowToken = 0
      const POLL_MS = 600

      /** 关机：POST → 轮询 ping 直到 ping 不上来（连续 250ms 失败）→ 显示「dsh 已关闭」。 */
      async function runShutdown() {
        if (isBusy()) return
        const token = (flowToken += 1)
        setSnapshot({ phase: 'shutting' })
        const result = await postPower('shutdown')
        if (token !== flowToken) return
        if (!(result.ok || result.network || result.status === 409)) {
          setSnapshot({ phase: 'failed', detail: '关机请求失败：' + (result.reason || '未知原因') })
          return
        }
        let misses = 0
        for (let i = 0; i < 36 && token === flowToken; i += 1) {
          await sleep(420)
          const ping = await getPing()
          if (token !== flowToken) return
          if (ping === null) {
            misses += 1
            if (misses >= 2) {
              setSnapshot({ phase: 'off' })
              return
            }
          } else {
            misses = 0
          }
        }
        if (token === flowToken) setSnapshot({ phase: 'failed', detail: 'dsh 没有在 15 秒内退出，请查看 ' + LOG_HINT })
      }

      const READY_POLL_MS = 300
      const READY_TIMEOUT_MS = 20000

      /** 页面就绪探测：同源 GET /（不跟随重定向）。仅 2xx 视为就绪；401/404/3xx/网络错都算未就绪。 */
      async function getPageReady() {
        try {
          const response = await fetch('/', { method: 'GET', cache: 'no-store', redirect: 'manual', headers: { accept: 'text/html' } })
          return Boolean(response && response.status >= 200 && response.status < 300)
        } catch (err) {
          return false
        }
      }

      /** ping 能应答 ≠ 前端已经能打开：轮询 GET / 直到 2xx（每 300ms 一次，总超时 20s）。 */
      async function waitPageReady(token) {
        for (let waited = 0; waited <= READY_TIMEOUT_MS && token === flowToken; waited += READY_POLL_MS) {
          if (await getPageReady()) return token === flowToken
          if (token !== flowToken) return false
          await sleep(READY_POLL_MS)
        }
        return false
      }

      /** 重启：POST → 轮询 ping，断线或 PID 变化 → 等 GET / 就绪（2xx）→ 刷新页面；20s 未就绪 → failed。 */
      async function runRestart() {
        if (isBusy()) return
        const token = (flowToken += 1)
        setSnapshot({ phase: 'restarting' })
        const before = await getPing()
        if (token !== flowToken) return
        const initialPid = before && before.pid ? before.pid : 0
        const result = await postPower('restart')
        if (token !== flowToken) return
        if (!(result.ok || result.network || result.status === 409)) {
          setSnapshot({ phase: 'failed', detail: '重启请求失败：' + (result.reason || '未知原因') })
          return
        }
        let sawDown = false
        let okStreak = 0
        for (let i = 0; i < 75 && token === flowToken; i += 1) {
          await sleep(POLL_MS)
          const ping = await getPing()
          if (token !== flowToken) return
          if (ping === null) {
            sawDown = true
            okStreak = 0
            continue
          }
          const newPid = ping.pid ? ping.pid : 0
          const pidChanged = initialPid > 0 && newPid > 0 && newPid !== initialPid
          if (sawDown || pidChanged) {
            const ready = await waitPageReady(token)
            if (token !== flowToken) return
            if (ready) {
              try { window.location.reload() } catch (err) { /* ignore */ }
              return
            }
            setSnapshot({ phase: 'failed', detail: '新进程已应答，但页面 20 秒内没有就绪，请手动刷新（仍 401 时用 dsh 打印的 ?token= 链接打开）；日志见 ' + LOG_HINT })
            return
          }
          okStreak += 1
          if (okStreak >= 20) break
        }
        if (token === flowToken) setSnapshot({ phase: 'failed', detail: '旧 dsh 进程没有退出或新进程没有上线，请查看 ' + LOG_HINT })
      }

      /* ─────────────────────────── 覆盖层遮挡兜底：document 捕获阶段接管 ───────────────────────────
       * 某些固定定位的浮层（例如桌宠热区，position:fixed、z-index 很高、pointer-events:auto）
       * 可能盖住侧栏页脚的宽胶囊甚至整个窄轨圆钮。这里在 document 捕获阶段（目标元素之前）
       * 用实时 getBoundingClientRect 判断坐标是否落在已挂载的电源控件几何范围内：
       *   · 命中控件 rect 且 event.target 不是控件自身/子节点（被覆盖层挡住）→ stopPropagation + preventDefault，
       *     把这次 pointerdown/move/up/cancel 转发给控件自己的手势状态机（同一套轻点关机/右滑重启语义）；
       *     click 兜底吞掉，避免触发覆盖层的点击（若没有指针序列而只剩 click，则补发一次轻点）。
       *   · 不命中 rect，或 target 本来就是控件自身/子节点 → 一律放行，不影响页面其它点击与拖动。
       * 键盘 Enter/Space（click detail=0）仍走控件自身按键路径，这里不碰。
       */

      const overlayControllers = new Set()
      let overlayCapture = null

      function rectHasPoint(rect, x, y) {
        return Boolean(rect) && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
      }

      /** 返回坐标命中的最小面积控制器（宽胶囊与窄轨圆钮不会同时挂载，取小者更稳）。 */
      function controllerAt(x, y) {
        let best = null
        let bestArea = Infinity
        overlayControllers.forEach((ctrl) => {
          const el = ctrl.el
          if (!el || typeof el.getBoundingClientRect !== 'function') return
          if (el.isConnected === false) return
          const rect = el.getBoundingClientRect()
          if (!(rect.width > 0 && rect.height > 0)) return
          if (!rectHasPoint(rect, x, y)) return
          const area = rect.width * rect.height
          if (area < bestArea) { best = ctrl; bestArea = area }
        })
        return best
      }

      function targetInController(target, ctrl) {
        const el = ctrl.el
        if (!el || !target) return false
        if (target === el) return true
        if (typeof el.contains === 'function' && el.contains(target)) return true
        return false
      }

      function swallow(event) {
        try { event.preventDefault() } catch (err) { /* ignore */ }
        try { event.stopPropagation() } catch (err) { /* ignore */ }
        try { if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation() } catch (err) { /* ignore */ }
      }

      function installOverlayBridge() {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {}
        const onDown = (event) => {
          if (overlayCapture) return
          if (event.pointerType === 'mouse' && event.button !== 0) return
          const ctrl = controllerAt(event.clientX, event.clientY)
          if (!ctrl) return
          if (targetInController(event.target, ctrl)) return
          swallow(event)
          overlayCapture = { ctrl, pointerId: event.pointerId }
          try { ctrl.down(event) } catch (error) { warn('overlay bridge pointerdown: ' + ((error && error.message) || error)) }
        }
        const onMove = (event) => {
          if (!overlayCapture || event.pointerId !== overlayCapture.pointerId) return
          swallow(event)
          try { overlayCapture.ctrl.move(event) } catch (error) { /* ignore */ }
        }
        const onUp = (event) => {
          if (!overlayCapture || event.pointerId !== overlayCapture.pointerId) return
          const ctrl = overlayCapture.ctrl
          overlayCapture = null
          swallow(event)
          ctrl.lastPointerUpAt = Date.now()
          try { ctrl.up(event) } catch (error) { /* ignore */ }
        }
        const onCancel = (event) => {
          if (!overlayCapture || event.pointerId !== overlayCapture.pointerId) return
          const ctrl = overlayCapture.ctrl
          overlayCapture = null
          swallow(event)
          try { ctrl.cancel(event) } catch (error) { /* ignore */ }
        }
        const onClick = (event) => {
          if (!event || typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return
          if (event.clientX === 0 && event.clientY === 0) return
          const ctrl = controllerAt(event.clientX, event.clientY)
          if (!ctrl) return
          if (targetInController(event.target, ctrl)) return
          swallow(event)
          // 正常鼠标/触摸：pointerup 已处理轻点（lastPointerUpAt 刚写入）→ 只吞 click；
          // 只有「没有指针序列、只剩 click」的兜底场景才补发一次轻点。
          if (!ctrl.lastPointerUpAt || Date.now() - ctrl.lastPointerUpAt > 600) {
            try { ctrl.tap() } catch (error) { /* ignore */ }
          }
        }
        document.addEventListener('pointerdown', onDown, true)
        document.addEventListener('pointermove', onMove, true)
        document.addEventListener('pointerup', onUp, true)
        document.addEventListener('pointercancel', onCancel, true)
        document.addEventListener('click', onClick, true)
        return () => {
          if (overlayCapture) {
            const ctrl = overlayCapture.ctrl
            const pointerId = overlayCapture.pointerId
            overlayCapture = null
            try { ctrl.cancel({ pointerId: pointerId }) } catch (error) { /* ignore */ }
          }
          document.removeEventListener('pointerdown', onDown, true)
          document.removeEventListener('pointermove', onMove, true)
          document.removeEventListener('pointerup', onUp, true)
          document.removeEventListener('pointercancel', onCancel, true)
          document.removeEventListener('click', onClick, true)
        }
      }

      /* ─────────────────────────── 滑条物理（ios-call-slider 同款弹簧参数） ─────────── */

      const LIFT = 1.2
      const DONE_AT = 0.86
      const MAX_JELLY = 0.22
      const FLICK = 700
      const TAP_MOVE = 6
      const TAP_MS = 500
      const FOLLOW_MS = 200
      const RUBBER_LIMIT = 18
      const SPRING = {
        back: { k: 420, c: 33 },
        home: { k: 300, c: 34 },
        lift: { k: 600, c: 25 },
        jelly: { k: 240, c: 8.5 },
      }
      const GEOM = {
        mini: { knob: 36, inset: 4 },
        large: { knob: 52, inset: 4 },
      }

      function rubber(distance, limit) {
        const c = 0.55
        return (distance * c * limit) / (distance * c + limit)
      }

      /**
       * 玻璃滑条：轻点（<6px、<500ms）→ onTap；右滑到 86% 或 >45% 时轻甩（>700px/s）松手 → onDone；
       * 其余松手 → home 弹簧复位。拖动中把手抬升到 1.2 倍并带果冻形变，越界走橡皮筋阻尼。
       */
      function GlassSlider(props) {
        const variant = props.variant === 'large' ? 'large' : 'mini'
        const disabled = Boolean(props.disabled)
        const rootRef = React.useRef(null)
        const armedPair = React.useState(false)
        const armed = armedPair[0]
        const setArmed = armedPair[1]
        const draggingPair = React.useState(false)
        const dragging = draggingPair[0]
        const setDragging = draggingPair[1]

        const phys = React.useRef({ x: 0, vx: 0, s: 1, vs: 0, j: 0, vj: 0, targetX: 0, k: SPRING.home.k, c: SPRING.home.c, targetS: 1, targetJ: 0, raf: 0, last: 0 })
        const drag = React.useRef({ down: false, id: -1, mode: 'idle', startX: 0, startY: 0, startOffset: 0, startTime: 0, lastX: 0, lastMoveT: 0, vel: 0, x: 0 })
        const geomRef = React.useRef(GEOM[variant])
        const travelRef = React.useRef(120)
        const armedRef = React.useRef(false)
        const onTapRef = React.useRef(props.onTap)
        const onDoneRef = React.useRef(props.onDone)
        const disabledRef = React.useRef(disabled)
        const timerRef = React.useRef(0)
        // 0 = 单行完整文案；1 = 两行堆叠（窄胶囊）；2 = 只留把手（极窄）
        const fitPair = React.useState(0)
        const fit = fitPair[0]
        const setFit = fitPair[1]
        onTapRef.current = props.onTap
        onDoneRef.current = props.onDone
        disabledRef.current = disabled

        function applyVars() {
          const el = rootRef.current
          if (!el) return
          const p = phys.current
          const g = geomRef.current
          const travel = travelRef.current
          const prog = travel > 0 ? clamp(p.x / travel, 0, 1) : 0
          const sx = p.s * (1 + p.j)
          const sy = p.s * (1 - p.j * 0.55)
          el.style.setProperty('--x', p.x.toFixed(2) + 'px')
          el.style.setProperty('--sx', sx.toFixed(4))
          el.style.setProperty('--sy', sy.toFixed(4))
          el.style.setProperty('--p', prog.toFixed(4))
          el.style.setProperty('--cx', (g.inset + g.knob / 2 + p.x).toFixed(2) + 'px')
          el.style.setProperty('--rx', ((g.knob / 2) * sx).toFixed(2) + 'px')
          el.style.setProperty('--ry', ((g.knob / 2) * sy).toFixed(2) + 'px')
          el.style.setProperty('--lens', clamp((p.s - 1) / (LIFT - 1), 0, 1).toFixed(3))
          el.style.setProperty('--label-o', (armedRef.current ? 1 : 1 - smooth(0.12, 0.72, prog)).toFixed(3))
          el.style.setProperty('--fill-o', smooth(0, 0.1, prog).toFixed(3))
        }

        function wake() {
          const p = phys.current
          if (p.raf) return
          p.last = 0
          p.raf = requestAnimationFrame(frame)
        }

        function frame(now) {
          const p = phys.current
          if (!rootRef.current) { p.raf = 0; return }
          if (!p.last) p.last = now
          let dt = (now - p.last) / 1000
          p.last = now
          if (dt > 0.032) dt = 0.032
          const d = drag.current
          const draggingNow = d.down && d.mode === 'drag'
          if (draggingNow) {
            p.x = d.x
            p.vx = d.vel
          } else {
            p.vx += (-p.k * (p.x - p.targetX) - p.c * p.vx) * dt
            p.x += p.vx * dt
          }
          p.vs += (-SPRING.lift.k * (p.s - p.targetS) - SPRING.lift.c * p.vs) * dt
          p.s += p.vs * dt
          p.vj += (-SPRING.jelly.k * (p.j - p.targetJ) - SPRING.jelly.c * p.vj) * dt
          p.j += p.vj * dt
          applyVars()
          const still = !draggingNow
            && p.targetJ === 0
            && Math.abs(p.x - p.targetX) < 0.05 && Math.abs(p.vx) < 0.6
            && Math.abs(p.s - p.targetS) < 0.0015 && Math.abs(p.vs) < 0.02
            && Math.abs(p.j) < 0.0008 && Math.abs(p.vj) < 0.006
          if (still) {
            p.x = p.targetX
            p.vx = 0
            p.s = p.targetS
            p.vs = 0
            p.j = 0
            p.vj = 0
            applyVars()
            p.raf = 0
            p.last = 0
            return
          }
          p.raf = requestAnimationFrame(frame)
        }

        function setArmedState(next) {
          if (armedRef.current === next) return
          armedRef.current = next
          setArmed(next)
        }

        function resetSprings(targetX) {
          const p = phys.current
          p.k = SPRING.home.k
          p.c = SPRING.home.c
          p.targetX = targetX
          p.targetS = 1
          p.targetJ = 0
        }

        function releaseCapture(event) {
          const el = rootRef.current
          if (!el || !event) return
          try { el.releasePointerCapture(event.pointerId) } catch (err) { /* ignore */ }
        }

        function onPointerDown(event) {
          if (disabledRef.current) return
          if (event.pointerType === 'mouse' && event.button !== 0) return
          const el = rootRef.current
          if (!el) return
          const rect = el.getBoundingClientRect()
          const g = GEOM[variant]
          geomRef.current = g
          travelRef.current = Math.max(8, rect.width - g.inset * 2 - g.knob)
          const p = phys.current
          const d = drag.current
          d.down = true
          d.id = event.pointerId
          d.mode = 'pending'
          d.startX = event.clientX
          d.startY = event.clientY
          d.startOffset = clamp(p.x, 0, travelRef.current)
          d.startTime = Date.now()
          d.lastX = event.clientX
          d.lastMoveT = d.startTime
          d.vel = 0
          d.x = d.startOffset
          p.vx = 0
          p.k = SPRING.home.k
          p.c = SPRING.home.c
          p.targetX = d.x
          p.targetS = 1.05
          p.targetJ = 0
          wake()
        }

        function abortGesture(event) {
          const d = drag.current
          d.down = false
          d.id = -1
          d.mode = 'idle'
          releaseCapture(event)
          resetSprings(0)
          setDragging(false)
          setArmedState(false)
          wake()
        }

        function onPointerMove(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          const el = rootRef.current
          if (!el) return
          const p = phys.current
          const now = Date.now()
          const dx = event.clientX - d.startX
          const dy = event.clientY - d.startY
          if (d.mode === 'pending') {
            if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { abortGesture(event); return }
            if (Math.abs(dx) < TAP_MOVE) return
            d.mode = 'drag'
            d.startOffset = clamp(p.x, 0, travelRef.current)
            d.startX = event.clientX
            d.lastX = event.clientX
            d.lastMoveT = now
            d.vel = 0
            setDragging(true)
            try { el.setPointerCapture(event.pointerId) } catch (err) { /* ignore */ }
          }
          const travel = travelRef.current
          const raw = d.startOffset + (event.clientX - d.startX)
          let x
          if (raw < 0) x = -rubber(-raw, RUBBER_LIMIT)
          else if (raw > travel) x = travel + rubber(raw - travel, RUBBER_LIMIT)
          else x = raw
          const dt = Math.max(1, now - d.lastMoveT)
          const inst = ((event.clientX - d.lastX) / dt) * 1000
          d.vel = d.vel * 0.4 + inst * 0.6
          d.lastX = event.clientX
          d.lastMoveT = now
          d.x = x
          p.targetS = LIFT
          p.targetJ = clamp(Math.abs(d.vel) / 3800, 0, MAX_JELLY)
          const prog = travel > 0 ? clamp(x / travel, 0, 1) : 0
          setArmedState(prog >= DONE_AT)
          wake()
        }

        function onPointerUp(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          const p = phys.current
          const now = Date.now()
          releaseCapture(event)
          const wasDrag = d.mode === 'drag'
          d.down = false
          d.id = -1
          d.mode = 'idle'
          if (!wasDrag) {
            resetSprings(0)
            p.vx = 0
            setDragging(false)
            setArmedState(false)
            wake()
            if (now - d.startTime < TAP_MS && typeof onTapRef.current === 'function') onTapRef.current()
            return
          }
          const travel = travelRef.current
          const prog = travel > 0 ? clamp(p.x / travel, 0, 1) : 0
          const fresh = now - d.lastMoveT < 90
          const flick = fresh ? d.vel : 0
          const done = prog >= DONE_AT || (prog > 0.45 && flick > FLICK)
          setDragging(false)
          if (done) {
            p.k = SPRING.back.k
            p.c = SPRING.back.c
            p.targetX = travel
            p.vx = Math.max(p.vx, 0)
            p.targetS = 1
            p.targetJ = 0
            setArmedState(true)
            wake()
            const fire = onDoneRef.current
            timerRef.current = window.setTimeout(() => {
              timerRef.current = 0
              if (typeof fire === 'function') fire()
            }, FOLLOW_MS)
          } else {
            resetSprings(0)
            setArmedState(false)
            wake()
          }
        }

        function onPointerCancel(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          abortGesture(event)
        }

        function onKeyDown(event) {
          if (disabledRef.current) return
          if (event.key === 'r' || event.key === 'R') {
            event.preventDefault()
            if (typeof onDoneRef.current === 'function') onDoneRef.current()
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            if (event.repeat) return
            const el = rootRef.current
            const g = GEOM[variant]
            geomRef.current = g
            if (el) {
              const rect = el.getBoundingClientRect()
              if (rect && rect.width > 0) travelRef.current = Math.max(8, rect.width - g.inset * 2 - g.knob)
            }
            const p = phys.current
            p.targetX = travelRef.current
            p.targetS = LIFT
            p.targetJ = 0
            setArmedState(true)
            wake()
          }
        }

        function onKeyUp(event) {
          if (event.key !== 'ArrowRight' || !armedRef.current) return
          event.preventDefault()
          resetSprings(0)
          setArmedState(false)
          wake()
          if (typeof onDoneRef.current === 'function') onDoneRef.current()
        }

        function onClick(event) {
          // 键盘激活（Enter/Space）的 click 没有指针按压流程，detail === 0
          if (event.detail !== 0 || disabledRef.current) return
          if (typeof onTapRef.current === 'function') onTapRef.current()
        }

        React.useEffect(() => {
          applyVars()
          const ctrl = {
            el: rootRef.current,
            down: onPointerDown,
            move: onPointerMove,
            up: onPointerUp,
            cancel: onPointerCancel,
            tap: () => { if (typeof onTapRef.current === 'function') onTapRef.current() },
            lastPointerUpAt: 0,
          }
          overlayControllers.add(ctrl)
          return () => {
            overlayControllers.delete(ctrl)
            if (overlayCapture && overlayCapture.ctrl === ctrl) overlayCapture = null
            const p = phys.current
            if (p.raf) { cancelAnimationFrame(p.raf); p.raf = 0 }
            if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = 0 }
          }
        }, [])
        React.useEffect(() => {
          if (variant !== 'mini') return undefined
          const el = rootRef.current
          if (!el) return undefined
          const measure = () => {
            const w = el.getBoundingClientRect ? el.getBoundingClientRect().width : 0
            if (w > 0) setFit(w >= 176 ? 0 : w >= 106 ? 1 : 2)
          }
          measure()
          let ro = null
          if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(measure)
            ro.observe(el)
          } else if (typeof window !== 'undefined' && window.addEventListener) {
            window.addEventListener('resize', measure)
          }
          return () => {
            if (ro) ro.disconnect()
            else if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('resize', measure)
          }
        }, [variant])

        const label = armed ? (props.labelDone || '松开重启') : (props.label || '轻点关机 · 右滑重启')
        const compact = variant === 'mini' && fit === 1 && !armed
        const hideLabel = variant === 'mini' && fit === 2 && !armed
        const classes = 'dsh-pwr-slider dsh-pwr-slider--' + variant + (compact ? ' is-compact' : '') + (dragging ? ' is-dragging' : '') + (armed ? ' is-armed' : '') + (disabled ? ' is-disabled' : '')
        let labelNode = null
        if (!hideLabel) {
          if (compact) {
            labelNode = React.createElement(
              'span',
              { className: 'dsh-pwr-label', 'aria-hidden': 'true' },
              React.createElement('span', { className: 'dsh-pwr-label-line' }, '轻点关机'),
              React.createElement('span', { className: 'dsh-pwr-label-line' }, '右滑重启'),
            )
          } else {
            labelNode = React.createElement('span', { className: 'dsh-pwr-label', 'aria-hidden': 'true' }, label)
          }
        }
        return React.createElement(
          'button',
          {
            type: 'button',
            className: classes,
            ref: rootRef,
            disabled: disabled,
            'aria-label': props.ariaLabel || label,
            'data-dsh-power-slider': variant,
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel,
            onKeyDown,
            onKeyUp,
            onClick,
            onDragStart: (event) => { event.preventDefault() },
          },
          React.createElement('span', { className: 'dsh-pwr-fill', 'aria-hidden': 'true' }),
          labelNode,
          React.createElement('span', { className: 'dsh-pwr-knob' }, powerSvg(variant === 'large' ? 26 : 18, 2.4)),
        )
      }

      /* ─────────────────────────── 侧栏页脚：电源控件 ─────────────────────────── */

      /** 优先用槽传进来的 wide；没传时按父容器宽度量（≥120px 视作宽侧栏）。 */
      function useWideFlag(props) {
        const propWide = props && typeof props.wide === 'boolean' ? props.wide : null
        const wrapRef = React.useRef(null)
        const pair = React.useState(propWide === null ? true : propWide)
        const measured = pair[0]
        const setMeasured = pair[1]
        React.useEffect(() => {
          if (propWide !== null) {
            setMeasured(propWide)
            return undefined
          }
          const el = wrapRef.current
          if (!el || typeof ResizeObserver === 'undefined') return undefined
          const check = () => {
            const host = el.parentElement || el
            setMeasured((host.clientWidth || 0) >= 120)
          }
          check()
          const ro = new ResizeObserver(check)
          ro.observe(el.parentElement || el)
          return () => ro.disconnect()
        }, [propWide])
        return [propWide !== null ? propWide : measured, wrapRef]
      }

      const RAIL_TRAVEL = 72
      const RAIL_NUDGE = 8

      /**
       * 窄轨 36×36 圆钮：轻点（<6px、<500ms 或键盘 Enter/Space）→ onTap（直接关机）；
       * 向右滑过 86%（72px 行程）或 >45% 轻甩（>700px/s）松手 → onDone（重启）；
       * 未到阈值 → 弹簧复位。视觉：跟手微移 ≤8px（56px 轨道会被父级 overflow:hidden 裁切）+
       * 抬升/果冻 + 武装变蓝 + 上方小提示「右滑重启 / 松开重启」。
       */
      function RailPowerButton(props) {
        const rootRef = React.useRef(null)
        const armedPair = React.useState(false)
        const armed = armedPair[0]
        const setArmed = armedPair[1]
        const draggingPair = React.useState(false)
        const dragging = draggingPair[0]
        const setDragging = draggingPair[1]

        const phys = React.useRef({ x: 0, vx: 0, s: 1, vs: 0, j: 0, vj: 0, targetX: 0, k: SPRING.home.k, c: SPRING.home.c, targetS: 1, targetJ: 0, raf: 0, last: 0 })
        const drag = React.useRef({ down: false, id: -1, mode: 'idle', startX: 0, startY: 0, startTime: 0, lastX: 0, lastMoveT: 0, vel: 0, p: 0 })
        const armedRef = React.useRef(false)
        const onTapRef = React.useRef(props.onTap)
        const onDoneRef = React.useRef(props.onDone)
        onTapRef.current = props.onTap
        onDoneRef.current = props.onDone

        function applyVars() {
          const el = rootRef.current
          if (!el) return
          const p = phys.current
          const sx = p.s * (1 + p.j)
          const sy = p.s * (1 - p.j * 0.55)
          el.style.setProperty('--x', p.x.toFixed(2) + 'px')
          el.style.setProperty('--sx', sx.toFixed(4))
          el.style.setProperty('--sy', sy.toFixed(4))
          el.style.setProperty('--p', drag.current.p.toFixed(3))
        }

        function wake() {
          const p = phys.current
          if (p.raf) return
          p.last = 0
          p.raf = requestAnimationFrame(frame)
        }

        function frame(now) {
          const p = phys.current
          if (!rootRef.current) { p.raf = 0; return }
          if (!p.last) p.last = now
          let dt = (now - p.last) / 1000
          p.last = now
          if (dt > 0.032) dt = 0.032
          p.vx += (-p.k * (p.x - p.targetX) - p.c * p.vx) * dt
          p.x += p.vx * dt
          p.vs += (-SPRING.lift.k * (p.s - p.targetS) - SPRING.lift.c * p.vs) * dt
          p.s += p.vs * dt
          p.vj += (-SPRING.jelly.k * (p.j - p.targetJ) - SPRING.jelly.c * p.vj) * dt
          p.j += p.vj * dt
          applyVars()
          const still = p.targetJ === 0
            && Math.abs(p.x - p.targetX) < 0.05 && Math.abs(p.vx) < 0.6
            && Math.abs(p.s - p.targetS) < 0.0015 && Math.abs(p.vs) < 0.02
            && Math.abs(p.j) < 0.0008 && Math.abs(p.vj) < 0.006
          if (still) {
            p.x = p.targetX
            p.vx = 0
            p.s = p.targetS
            p.vs = 0
            p.j = 0
            p.vj = 0
            applyVars()
            p.raf = 0
            p.last = 0
            return
          }
          p.raf = requestAnimationFrame(frame)
        }

        function setArmedState(next) {
          if (armedRef.current === next) return
          armedRef.current = next
          setArmed(next)
        }

        function releaseCapture(event) {
          const el = rootRef.current
          if (!el || !event) return
          try { el.releasePointerCapture(event.pointerId) } catch (err) { /* ignore */ }
        }

        function onPointerDown(event) {
          if (event.pointerType === 'mouse' && event.button !== 0) return
          const p = phys.current
          const d = drag.current
          const now = Date.now()
          d.down = true
          d.id = event.pointerId
          d.mode = 'pending'
          d.startX = event.clientX
          d.startY = event.clientY
          d.startTime = now
          d.lastX = event.clientX
          d.lastMoveT = now
          d.vel = 0
          d.p = 0
          p.vx = 0
          p.k = SPRING.home.k
          p.c = SPRING.home.c
          p.targetX = 0
          p.targetS = 1.06
          p.targetJ = 0
          wake()
        }

        function abortGesture(event) {
          const d = drag.current
          const p = phys.current
          d.down = false
          d.id = -1
          d.mode = 'idle'
          d.p = 0
          releaseCapture(event)
          p.targetX = 0
          p.targetS = 1
          p.targetJ = 0
          setDragging(false)
          setArmedState(false)
          wake()
        }

        function onPointerMove(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          const el = rootRef.current
          if (!el) return
          const p = phys.current
          const now = Date.now()
          const dx = event.clientX - d.startX
          const dy = event.clientY - d.startY
          if (d.mode === 'pending') {
            if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { abortGesture(event); return }
            if (Math.abs(dx) < TAP_MOVE) return
            d.mode = 'drag'
            d.startX = event.clientX
            d.lastX = event.clientX
            d.lastMoveT = now
            d.vel = 0
            setDragging(true)
            try { el.setPointerCapture(event.pointerId) } catch (err) { /* ignore */ }
          }
          const prog = clamp((event.clientX - d.startX) / RAIL_TRAVEL, 0, 1)
          const dt = Math.max(1, now - d.lastMoveT)
          const inst = ((event.clientX - d.lastX) / dt) * 1000
          d.vel = d.vel * 0.4 + inst * 0.6
          d.lastX = event.clientX
          d.lastMoveT = now
          d.p = prog
          p.targetX = prog * RAIL_NUDGE
          p.targetS = LIFT
          p.targetJ = clamp(Math.abs(d.vel) / 3800, 0, MAX_JELLY)
          setArmedState(prog >= DONE_AT)
          wake()
        }

        function onPointerUp(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          const p = phys.current
          const now = Date.now()
          const wasDrag = d.mode === 'drag'
          releaseCapture(event)
          d.down = false
          d.id = -1
          d.mode = 'idle'
          if (!wasDrag) {
            d.p = 0
            p.targetX = 0
            p.targetS = 1
            p.targetJ = 0
            setDragging(false)
            setArmedState(false)
            wake()
            if (now - d.startTime < TAP_MS && typeof onTapRef.current === 'function') onTapRef.current()
            return
          }
          const fresh = now - d.lastMoveT < 90
          const flick = fresh ? d.vel : 0
          const done = d.p >= DONE_AT || (d.p > 0.45 && flick > FLICK)
          setDragging(false)
          if (done) {
            p.targetX = RAIL_NUDGE
            p.targetS = 1.12
            p.targetJ = 0
            setArmedState(true)
            wake()
            if (typeof onDoneRef.current === 'function') onDoneRef.current()
          } else {
            d.p = 0
            p.targetX = 0
            p.targetS = 1
            p.targetJ = 0
            setArmedState(false)
            wake()
          }
        }

        function onPointerCancel(event) {
          const d = drag.current
          if (!d.down || event.pointerId !== d.id) return
          abortGesture(event)
        }

        function onKeyDown(event) {
          if (event.key === 'r' || event.key === 'R') {
            event.preventDefault()
            if (typeof onDoneRef.current === 'function') onDoneRef.current()
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            drag.current.p = 1
            setArmedState(true)
            const p = phys.current
            p.targetX = RAIL_NUDGE
            p.targetS = 1.12
            wake()
          }
        }

        function onKeyUp(event) {
          if (event.key !== 'ArrowRight' || !armedRef.current) return
          event.preventDefault()
          drag.current.p = 0
          setArmedState(false)
          const p = phys.current
          p.targetX = 0
          p.targetS = 1
          wake()
          if (typeof onDoneRef.current === 'function') onDoneRef.current()
        }

        function onClick(event) {
          // 键盘 Enter/Space 的 click 没有指针按压流程（detail === 0）
          if (event.detail !== 0) return
          if (typeof onTapRef.current === 'function') onTapRef.current()
        }

        React.useEffect(() => {
          applyVars()
          const ctrl = {
            el: rootRef.current,
            down: onPointerDown,
            move: onPointerMove,
            up: onPointerUp,
            cancel: onPointerCancel,
            tap: () => { if (typeof onTapRef.current === 'function') onTapRef.current() },
            lastPointerUpAt: 0,
          }
          overlayControllers.add(ctrl)
          return () => {
            overlayControllers.delete(ctrl)
            if (overlayCapture && overlayCapture.ctrl === ctrl) overlayCapture = null
            const p = phys.current
            if (p.raf) { cancelAnimationFrame(p.raf); p.raf = 0 }
          }
        }, [])

        const hint = armed ? '松开重启' : (dragging ? '右滑重启' : '')
        const classes = 'dsh-pwr-rail-btn' + (dragging ? ' is-dragging' : '') + (armed ? ' is-armed' : '')
        return React.createElement(
          'button',
          {
            type: 'button',
            ref: rootRef,
            className: classes,
            'aria-label': '电源：轻点关机，右滑重启 dsh',
            'data-dsh-power-rail': 'true',
            onPointerDown,
            onPointerMove,
            onPointerUp,
            onPointerCancel,
            onKeyDown,
            onKeyUp,
            onClick,
            onDragStart: (event) => { event.preventDefault() },
          },
          powerSvg(18, 2.4),
          hint ? React.createElement('span', { className: 'dsh-pwr-rail-hint', 'aria-hidden': 'true' }, hint) : null,
        )
      }

      /**
       * 宽侧栏：44px 玻璃胶囊（mini 滑条）——轻点直接关机，右滑直接重启。
       * 窄轨道（56px）：36×36 圆形玻璃电源钮（RailPowerButton）——轻点直接关机，右滑过阈值直接重启。
       */
      function FooterPowerSeat(props) {
        usePowerState()
        const layout = useWideFlag(props)
        const wide = layout[0]
        const wrapRef = layout[1]
        if (wide) {
          return React.createElement(
            'div',
            { className: 'dsh-pwr-seat dsh-pwr-seat--wide', ref: wrapRef, 'data-dsh-power': 'footer' },
            React.createElement(GlassSlider, {
              variant: 'mini',
              label: '轻点关机 · 右滑重启',
              labelDone: '松开重启',
              ariaLabel: '电源：轻点关机，右滑重启 dsh',
              onTap: runShutdown,
              onDone: runRestart,
            }),
          )
        }
        return React.createElement(
          'div',
          { className: 'dsh-pwr-seat dsh-pwr-seat--rail', ref: wrapRef, 'data-dsh-power': 'footer' },
          React.createElement(RailPowerButton, { onTap: runShutdown, onDone: runRestart }),
        )
      }

      /* ─────────────────────────── 全屏电源面板（shell.overlay） ─────────────────────────── */

      function warnSvg(size) {
        return React.createElement(
          'svg',
          { className: 'dsh-pwr-glyph', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false' },
          React.createElement('circle', { cx: '12', cy: '12', r: '9' }),
          React.createElement('path', { d: 'M12 7.4v5.8' }),
          React.createElement('path', { d: 'M12 16.5h.01' }),
        )
      }

      function badgeNode(kind, size) {
        let inner
        if (kind === 'busy') inner = React.createElement('span', { className: 'dsh-pwr-spinner', 'aria-hidden': 'true' })
        else if (kind === 'warn') inner = warnSvg(size)
        else inner = powerSvg(size, 2.1)
        return React.createElement('div', { key: 'badge', className: 'dsh-pwr-badge dsh-pwr-badge--' + kind, 'aria-hidden': 'true' }, inner)
      }

      /**
       * 全屏过程/结果屏（shell.overlay）：不再是交互入口，只在流程开始后亮出。
       *   shutting → 「正在关机…」；off → 「dsh 已关闭」+「好」
       *   restarting → 「正在重启 dsh…」（新 PID 上线后自动刷新）；failed → 原因 +「好」
       */
      function OverlayPower() {
        const state = usePowerState()
        const phase = state.phase
        const detail = state.detail
        if (phase === 'idle') return null

        let body
        if (phase === 'shutting') {
          body = [
            badgeNode('busy', 0),
            React.createElement('div', { className: 'dsh-pwr-title', key: 't' }, '正在关机…'),
            React.createElement('div', { className: 'dsh-pwr-sub', key: 's' }, 'dsh 正在关闭全部会话与终端'),
          ]
        } else if (phase === 'off') {
          body = [
            badgeNode('off', 30),
            React.createElement('div', { className: 'dsh-pwr-title', key: 't' }, 'dsh 已关闭'),
            React.createElement('div', { className: 'dsh-pwr-sub', key: 's' }, '可关闭此标签页；重新启动请在终端执行 dsh web'),
            React.createElement('button', { type: 'button', className: 'dsh-pwr-btn', key: 'ok', 'data-dsh-power-ok': 'true', onClick: dismissResult }, '好'),
          ]
        } else if (phase === 'restarting') {
          body = [
            badgeNode('busy', 0),
            React.createElement('div', { className: 'dsh-pwr-title', key: 't' }, '正在重启 dsh…'),
            React.createElement('div', { className: 'dsh-pwr-sub', key: 's' }, '完成后页面会自动刷新'),
          ]
        } else {
          body = [
            badgeNode('warn', 30),
            React.createElement('div', { className: 'dsh-pwr-title', key: 't' }, '操作没有完成'),
            React.createElement('div', { className: 'dsh-pwr-sub dsh-pwr-sub--detail', key: 's' }, detail || ('请查看 ' + LOG_HINT)),
            React.createElement('button', { type: 'button', className: 'dsh-pwr-btn', key: 'ok', 'data-dsh-power-ok': 'true', onClick: dismissResult }, '好'),
          ]
        }

        return React.createElement(
          'div',
          { className: 'dsh-pwr-overlay', 'data-dsh-power': 'overlay', 'data-phase': phase },
          React.createElement('div', { className: 'dsh-pwr-backdrop', 'aria-hidden': 'true' }),
          React.createElement(
            'div',
            { className: 'dsh-pwr-card', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': '电源状态' },
            body,
          ),
        )
      }

      /* ─────────────────────────── 样式（注入 <style id="dsh-power-button-style">） ─────────────────────────── */

      const CSS = `
body {
  --dsh-pwr-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Helvetica Neue", "Microsoft YaHei UI", "Segoe UI", sans-serif;
  --dsh-pwr-track: rgba(255,255,255,.62);
  --dsh-pwr-track-border: rgba(0,0,0,.06);
  --dsh-pwr-track-shadow: 0 1px 2px rgba(0,0,0,.06), 0 6px 18px rgba(0,0,0,.07), inset 0 .5px 0 rgba(255,255,255,.85);
  --dsh-pwr-fill-a: #0a84ff;
  --dsh-pwr-fill-b: #0071ec;
  --dsh-pwr-label: rgba(60,60,67,.64);
  --dsh-pwr-knob: rgba(255,255,255,.94);
  --dsh-pwr-knob-glyph: #1d1d1f;
  --dsh-pwr-knob-glyph-active: #007aff;
  --dsh-pwr-knob-ring: rgba(0,0,0,.07);
  --dsh-pwr-knob-shadow: 0 1px 2px rgba(0,0,0,.16), 0 5px 12px rgba(0,0,0,.12), inset 0 .5px 0 rgba(255,255,255,.95), inset 0 -.5px 1px rgba(0,0,0,.05);
  --dsh-pwr-danger: #ff3b30;
  --dsh-pwr-accent: #007aff;
  --dsh-pwr-card: rgba(255,255,255,.68);
  --dsh-pwr-card-border: rgba(255,255,255,.60);
  --dsh-pwr-hairline: rgba(0,0,0,.08);
  --dsh-pwr-title: #1d1d1f;
  --dsh-pwr-sub: rgba(60,60,67,.62);
  --dsh-pwr-badge-busy: rgba(0,122,255,.10);
  --dsh-pwr-badge-warn: rgba(255,149,0,.14);
  --dsh-pwr-badge-off: rgba(60,60,67,.10);
  --dsh-pwr-dim: rgba(0,0,0,.35);
  --dsh-pwr-card-shadow: 0 30px 80px rgba(0,0,0,.26), 0 2px 8px rgba(0,0,0,.08), inset 0 .5px 0 rgba(255,255,255,.70);
  --dsh-pwr-btn-bg: #007aff;
  --dsh-pwr-btn-bg-hover: #1a8cff;
  --dsh-pwr-rail-bg: rgba(255,255,255,.62);
  --dsh-pwr-rail-border: rgba(0,0,0,.06);
  --dsh-pwr-rail-shadow: 0 1px 2px rgba(0,0,0,.06), 0 4px 12px rgba(0,0,0,.07), inset 0 .5px 0 rgba(255,255,255,.85);
  --dsh-pwr-rail-glyph: #1d1d1f;
}
body[data-ds-dark-theme] {
  --dsh-pwr-track: rgba(255,255,255,.14);
  --dsh-pwr-track-border: rgba(255,255,255,.10);
  --dsh-pwr-track-shadow: 0 1px 2px rgba(0,0,0,.35), inset 0 .5px 0 rgba(255,255,255,.16);
  --dsh-pwr-label: rgba(255,255,255,.62);
  --dsh-pwr-knob: rgba(255,255,255,.22);
  --dsh-pwr-knob-glyph: #ffffff;
  --dsh-pwr-knob-glyph-active: #ffffff;
  --dsh-pwr-knob-ring: rgba(255,255,255,.16);
  --dsh-pwr-knob-shadow: 0 1px 2px rgba(0,0,0,.5), 0 6px 14px rgba(0,0,0,.35), inset 0 .5px 0 rgba(255,255,255,.35);
  --dsh-pwr-danger: #ff453a;
  --dsh-pwr-accent: #0a84ff;
  --dsh-pwr-card: rgba(30,30,32,.72);
  --dsh-pwr-card-border: rgba(255,255,255,.12);
  --dsh-pwr-hairline: rgba(255,255,255,.12);
  --dsh-pwr-title: #ffffff;
  --dsh-pwr-sub: rgba(255,255,255,.60);
  --dsh-pwr-badge-busy: rgba(10,132,255,.20);
  --dsh-pwr-badge-warn: rgba(255,159,10,.20);
  --dsh-pwr-badge-off: rgba(255,255,255,.10);
  --dsh-pwr-dim: rgba(0,0,0,.48);
  --dsh-pwr-card-shadow: 0 30px 80px rgba(0,0,0,.55), 0 2px 8px rgba(0,0,0,.30), inset 0 .5px 0 rgba(255,255,255,.14);
  --dsh-pwr-btn-bg: #0a84ff;
  --dsh-pwr-btn-bg-hover: #1a8fff;
  --dsh-pwr-rail-bg: rgba(255,255,255,.14);
  --dsh-pwr-rail-border: rgba(255,255,255,.10);
  --dsh-pwr-rail-shadow: 0 1px 2px rgba(0,0,0,.35), inset 0 .5px 0 rgba(255,255,255,.16);
  --dsh-pwr-rail-glyph: #ffffff;
}

.dsh-pwr-seat { box-sizing: border-box; font-family: var(--dsh-pwr-font); -webkit-font-smoothing: antialiased; }
.dsh-pwr-seat--wide { display: block; width: 100%; min-width: 0; flex: 1 1 auto; margin: 0 0 6px; }
.dsh-pwr-seat--rail { display: flex; align-items: center; justify-content: center; margin: 0 0 6px; }
.dsh-pwr-glyph { display: block; flex: none; }

.dsh-pwr-slider {
  position: relative; display: block; box-sizing: border-box; width: 100%; height: 44px;
  margin: 0; padding: 0; border: 0.5px solid var(--dsh-pwr-track-border); border-radius: 22px;
  background: var(--dsh-pwr-track);
  -webkit-backdrop-filter: blur(24px) saturate(1.4); backdrop-filter: blur(24px) saturate(1.4);
  box-shadow: var(--dsh-pwr-track-shadow);
  font-family: var(--dsh-pwr-font); color: var(--dsh-pwr-label);
  cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none;
  -webkit-appearance: none; appearance: none; text-align: left; line-height: 1;
  outline: none; -webkit-tap-highlight-color: transparent; isolation: isolate;
  transition: box-shadow .3s cubic-bezier(.32,.72,0,1), border-color .3s cubic-bezier(.32,.72,0,1);
}
.dsh-pwr-slider:focus-visible { box-shadow: var(--dsh-pwr-track-shadow), 0 0 0 3px rgba(0,122,255,.45); }
.dsh-pwr-slider.is-dragging { cursor: grabbing; }
.dsh-pwr-slider.is-armed { border-color: rgba(10,132,255,.50); box-shadow: var(--dsh-pwr-track-shadow), 0 0 0 3px rgba(10,132,255,.18); }
.dsh-pwr-fill {
  position: absolute; left: 0; top: 0; bottom: 0; z-index: 0; width: calc(var(--cx, 22px) + var(--rx, 18px));
  border-radius: inherit; pointer-events: none; opacity: var(--fill-o, 0);
  background: linear-gradient(180deg, var(--dsh-pwr-fill-a), var(--dsh-pwr-fill-b));
  box-shadow: inset 0 .5px 0 rgba(255,255,255,.32);
  will-change: width, opacity;
}
.dsh-pwr-label {
  position: absolute; left: 0; right: 0; top: 0; bottom: 0; z-index: 1; box-sizing: border-box;
  display: flex; flex-direction: row; align-items: center; justify-content: center; gap: 0;
  padding: 0 10px 0 46px; line-height: 1.15;
  white-space: nowrap; pointer-events: none; font-weight: 500; letter-spacing: .01em;
  color: var(--dsh-pwr-label); opacity: var(--label-o, 1);
  -webkit-mask-image: radial-gradient(var(--rx, 18px) var(--ry, 18px) at var(--cx, 22px) 50%, rgba(0,0,0,calc(1 - var(--lens, 0))) calc(100% - 1.5px), #000 100%);
  mask-image: radial-gradient(var(--rx, 18px) var(--ry, 18px) at var(--cx, 22px) 50%, rgba(0,0,0,calc(1 - var(--lens, 0))) calc(100% - 1.5px), #000 100%);
  will-change: opacity;
}
.dsh-pwr-slider--mini .dsh-pwr-label { font-size: 13px; }
.dsh-pwr-slider[data-dsh-power-slider="large"] .dsh-pwr-label { padding: 0 12px 0 62px; }
.dsh-pwr-slider.is-compact .dsh-pwr-label { flex-direction: column; gap: 0; }
.dsh-pwr-label-line { display: block; font-size: 12px; line-height: 1.15; }
.dsh-pwr-slider.is-armed .dsh-pwr-label { color: #ffffff; }
.dsh-pwr-knob {
  position: absolute; left: 4px; top: 4px; z-index: 2; box-sizing: border-box;
  display: flex; align-items: center; justify-content: center; width: 36px; height: 36px; border-radius: 50%;
  background: var(--dsh-pwr-knob); color: var(--dsh-pwr-knob-glyph);
  box-shadow: var(--dsh-pwr-knob-shadow), 0 0 0 .5px var(--dsh-pwr-knob-ring);
  -webkit-backdrop-filter: blur(8px) saturate(1.3); backdrop-filter: blur(8px) saturate(1.3);
  transform: translate3d(var(--x, 0px), 0, 0) scale(var(--sx, 1), var(--sy, 1)); transform-origin: 50% 50%;
  pointer-events: none; will-change: transform;
  transition: color .22s cubic-bezier(.32,.72,0,1);
}
.dsh-pwr-slider.is-dragging .dsh-pwr-knob { color: var(--dsh-pwr-knob-glyph-active); }

.dsh-pwr-rail-btn {
  position: relative; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
  width: 36px; height: 36px; padding: 0; margin: 0; border-radius: 50%;
  border: 0.5px solid var(--dsh-pwr-rail-border); background: var(--dsh-pwr-rail-bg); color: var(--dsh-pwr-rail-glyph);
  -webkit-backdrop-filter: blur(20px) saturate(1.4); backdrop-filter: blur(20px) saturate(1.4);
  box-shadow: var(--dsh-pwr-rail-shadow); cursor: pointer; outline: none;
  -webkit-appearance: none; appearance: none; -webkit-tap-highlight-color: transparent; touch-action: none;
  user-select: none; -webkit-user-select: none;
  transform: translate3d(var(--x, 0px), 0, 0) scale(var(--sx, 1), var(--sy, 1)); transform-origin: 50% 50%;
  will-change: transform;
  transition: background-color .22s cubic-bezier(.32,.72,0,1), color .22s, border-color .22s, box-shadow .22s, filter .2s;
}
.dsh-pwr-rail-btn:hover { filter: brightness(1.06); }
.dsh-pwr-rail-btn.is-dragging { cursor: grabbing; }
.dsh-pwr-rail-btn.is-armed {
  border-color: rgba(10,132,255,.55); background: linear-gradient(180deg, var(--dsh-pwr-fill-a), var(--dsh-pwr-fill-b));
  color: #ffffff; box-shadow: 0 0 0 3px rgba(10,132,255,.22), 0 8px 20px rgba(10,132,255,.35), inset 0 .5px 0 rgba(255,255,255,.35);
}
.dsh-pwr-rail-btn:focus-visible { box-shadow: var(--dsh-pwr-rail-shadow), 0 0 0 3px rgba(0,122,255,.45); }
.dsh-pwr-rail-hint {
  position: absolute; left: 50%; bottom: calc(100% + 8px); transform: translateX(-50%);
  padding: 3px 7px; border-radius: 10px; white-space: nowrap; pointer-events: none;
  font-family: var(--dsh-pwr-font); font-size: 10px; font-weight: 600; letter-spacing: .02em; line-height: 1.2;
  color: #ffffff; background: rgba(28,28,32,.86); box-shadow: 0 4px 12px rgba(0,0,0,.25);
  -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  animation: dsh-pwr-fade .18s cubic-bezier(.32,.72,0,1) both;
}

.dsh-pwr-overlay {
  position: absolute; inset: 0; z-index: 1; display: flex; align-items: center; justify-content: center;
  font-family: var(--dsh-pwr-font); -webkit-font-smoothing: antialiased;
}
.dsh-pwr-backdrop {
  position: absolute; inset: 0; background: var(--dsh-pwr-dim);
  -webkit-backdrop-filter: blur(8px) saturate(1.1); backdrop-filter: blur(8px) saturate(1.1);
  animation: dsh-pwr-fade .3s cubic-bezier(.32,.72,0,1) both;
}
.dsh-pwr-card {
  position: relative; z-index: 1; box-sizing: border-box; width: min(340px, calc(100vw - 48px)); max-height: calc(100vh - 48px); overflow: auto;
  display: flex; flex-direction: column; align-items: center; padding: 26px 24px 22px;
  border-radius: 30px; border: 0.5px solid var(--dsh-pwr-card-border); background: var(--dsh-pwr-card);
  -webkit-backdrop-filter: blur(30px) saturate(1.5); backdrop-filter: blur(30px) saturate(1.5);
  box-shadow: var(--dsh-pwr-card-shadow); color: var(--dsh-pwr-title); text-align: center; outline: none;
  animation: dsh-pwr-card-in .36s cubic-bezier(.32,.72,0,1) both;
}
.dsh-pwr-badge { display: flex; align-items: center; justify-content: center; width: 64px; height: 64px; border-radius: 50%; margin: 0 0 14px; }
.dsh-pwr-badge--busy { background: var(--dsh-pwr-badge-busy); color: var(--dsh-pwr-accent); }
.dsh-pwr-badge--warn { background: var(--dsh-pwr-badge-warn); color: #ff9500; }
.dsh-pwr-badge--off { background: var(--dsh-pwr-badge-off); color: var(--dsh-pwr-sub); }
.dsh-pwr-title { font-size: 20px; font-weight: 600; letter-spacing: .01em; line-height: 1.25; color: var(--dsh-pwr-title); }
.dsh-pwr-sub { margin-top: 6px; font-size: 13px; line-height: 1.5; color: var(--dsh-pwr-sub); max-width: 264px; }
.dsh-pwr-sub--detail { word-break: break-word; }
.dsh-pwr-btn {
  margin: 22px 0 0; height: 44px; width: 100%; padding: 0 16px; border: 0; border-radius: 22px;
  background: var(--dsh-pwr-btn-bg); color: #fff; font-family: var(--dsh-pwr-font); font-size: 15px; font-weight: 600;
  letter-spacing: .02em; cursor: pointer; outline: none; -webkit-appearance: none; appearance: none;
  box-shadow: 0 4px 14px rgba(0,122,255,.32); transition: background-color .2s, transform .3s cubic-bezier(.32,.72,0,1);
}
.dsh-pwr-btn:hover { background: var(--dsh-pwr-btn-bg-hover); }
.dsh-pwr-btn:active { transform: scale(.98); }
.dsh-pwr-btn:focus-visible { box-shadow: 0 4px 14px rgba(0,122,255,.32), 0 0 0 3px rgba(0,122,255,.45); }
.dsh-pwr-spinner {
  display: block; box-sizing: border-box; width: 34px; height: 34px; border-radius: 50%;
  border: 3px solid rgba(0,122,255,.22); border-top-color: currentColor; animation: dsh-pwr-spin .8s linear infinite;
}
@keyframes dsh-pwr-spin { to { transform: rotate(360deg); } }
@keyframes dsh-pwr-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes dsh-pwr-card-in { from { opacity: 0; transform: translateY(10px) scale(.92); } to { opacity: 1; transform: translateY(0) scale(1); } }

@media (prefers-reduced-motion: reduce) {
  .dsh-pwr-backdrop, .dsh-pwr-card { animation-duration: .01ms !important; }
  .dsh-pwr-slider, .dsh-pwr-knob, .dsh-pwr-rail-btn, .dsh-pwr-label, .dsh-pwr-fill, .dsh-pwr-btn, .dsh-pwr-rail-hint { transition: none !important; animation: none !important; }
}
@media (prefers-reduced-transparency: reduce) {
  .dsh-pwr-slider { background: #f2f2f7; -webkit-backdrop-filter: none; backdrop-filter: none; }
  .dsh-pwr-card { background: #ffffff; -webkit-backdrop-filter: none; backdrop-filter: none; }
  .dsh-pwr-backdrop { -webkit-backdrop-filter: none; backdrop-filter: none; }
  .dsh-pwr-rail-btn { background: #ffffff; -webkit-backdrop-filter: none; backdrop-filter: none; }
  .dsh-pwr-knob { -webkit-backdrop-filter: none; backdrop-filter: none; }
  body[data-ds-dark-theme] .dsh-pwr-slider { background: #2c2c2e; }
  body[data-ds-dark-theme] .dsh-pwr-card { background: #1c1c1e; }
  body[data-ds-dark-theme] .dsh-pwr-rail-btn { background: #2c2c2e; }
}
@media (prefers-contrast: more) {
  .dsh-pwr-slider, .dsh-pwr-card, .dsh-pwr-rail-btn { border-color: currentColor; }
}
`

      /* ─────────────────────────── 插件入口 ─────────────────────────── */

      function apply(ctx) {
        if (!React || typeof React.createElement !== 'function') {
          warn('React 不可用，跳过客户端注册')
          return
        }
        if (!ctx || !ctx.slots) {
          warn('ctx.slots 不可用，跳过客户端注册')
          return
        }

        try {
          ctx.effect(() => {
            const el = document.createElement('style')
            el.id = STYLE_ID
            el.textContent = CSS
            document.head.appendChild(el)
            return () => {
              try { el.remove() } catch (err) { /* ignore */ }
            }
          }, 'dsh-power-button:style')
        } catch (error) {
          warn('注入样式失败：' + ((error && error.message) || error))
        }

        try {
          ctx.effect(() => installOverlayBridge(), 'dsh-power-button:overlay-bridge')
        } catch (error) {
          warn('安装覆盖层遮挡兜底失败：' + ((error && error.message) || error))
        }

        try {
          ctx.slots.inject(FOOTER_SLOT, () => ctx.slots.register({
            name: FOOTER_SLOT,
            id: FOOTER_ID,
            order: 20,
            label: '电源',
          }, FooterPowerSeat))
        } catch (error) {
          warn('注册 ' + FOOTER_SLOT + ' 失败：' + ((error && error.message) || error))
        }

        try {
          ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
            name: OVERLAY_SLOT,
            id: OVERLAY_ID,
            order: 50,
            label: '电源状态',
          }, OverlayPower))
        } catch (error) {
          warn('注册 ' + OVERLAY_SLOT + ' 失败：' + ((error && error.message) || error))
        }
      }

      exports.inject = ['slots']
      exports.name = PLUGIN_ID
      exports.apply = apply
      return module.exports
    },
  })
}
