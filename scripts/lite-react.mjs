/**
 * lite-react.mjs — 自测用的极简 React + 假 DOM + 虚拟时钟。
 * 只覆盖 dsh-power-button/lib/client.js 用到的 API：
 *   React.createElement / useRef / useState / useEffect / useSyncExternalStore
 * 以及组件触碰的 DOM 面：style.setProperty、getBoundingClientRect、setPointerCapture、
 * appendChild/remove、window.addEventListener/removeEventListener、location.reload、fetch。
 */

export function createClock() {
  let now = 0
  let seq = 1
  const timers = []
  let rafQueue = []
  const clock = {
    get now() { return now },
    setTimeout(fn, ms) {
      const id = seq++
      timers.push({ id, at: now + Math.max(0, Number(ms) || 0), fn })
      return id
    },
    clearTimeout(id) {
      const i = timers.findIndex((t) => t.id === id)
      if (i >= 0) timers.splice(i, 1)
    },
    requestAnimationFrame(fn) {
      const id = seq++
      rafQueue.push({ id, fn })
      return id
    },
    cancelAnimationFrame(id) {
      rafQueue = rafQueue.filter((r) => r.id !== id)
    },
    /** 推进虚拟时间 ms 毫秒；每 16ms 触发一次 rAF，随后执行到期定时器；每步后冲洗微任务。 */
    async advance(ms) {
      const target = now + ms
      while (now < target) {
        const step = Math.min(16, target - now)
        now += step
        const raf = rafQueue
        rafQueue = []
        for (const r of raf) r.fn(now)
        for (;;) {
          timers.sort((a, b) => a.at - b.at)
          if (timers.length === 0 || timers[0].at > now) break
          const t = timers.shift()
          try { t.fn() } catch (err) { clock.errors.push(err) }
        }
        await flushMicrotasks()
      }
      await flushMicrotasks()
    },
    pendingTimers() { return timers.length },
    errors: [],
  }
  return clock
}

export async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

class FakeText {
  constructor(text) {
    this.nodeType = 3
    this.nodeValue = String(text)
    this.parentNode = null
  }
}

class FakeElement {
  constructor(tag) {
    this.nodeType = 1
    this.tagName = String(tag).toUpperCase()
    this.childNodes = []
    this.parentNode = null
    this.styleVars = {}
    this.attrs = {}
    this.listeners = {}
    this.className = ''
    this.id = ''
    this.disabled = false
    this.textContent = ''
    this._rect = { left: 0, top: 0, width: 0, height: 0 }
    this.captured = new Set()
    this._listeners = {}
    const self = this
    this.style = {
      setProperty(name, value) { self.styleVars[name] = String(value) },
      removeProperty(name) { delete self.styleVars[name] },
      getPropertyValue(name) { return self.styleVars[name] || '' },
    }
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child)
    if (i >= 0) this.childNodes.splice(i, 1)
    child.parentNode = null
    return child
  }
  replaceChild(oldChild, newChild) {
    const i = this.childNodes.indexOf(oldChild)
    if (i < 0) return this.appendChild(newChild)
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild)
    newChild.parentNode = this
    this.childNodes[i] = newChild
    oldChild.parentNode = null
    return oldChild
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }
  setAttribute(name, value) { this.attrs[name] = String(value) }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null }
  addEventListener(type, fn, capture) {
    const key = (capture ? 'c:' : 'b:') + type
    const list = this._listeners[key] || (this._listeners[key] = [])
    if (list.indexOf(fn) < 0) list.push(fn)
  }
  removeEventListener(type, fn, capture) {
    const key = (capture ? 'c:' : 'b:') + type
    const list = this._listeners[key]
    if (!list) return
    const i = list.indexOf(fn)
    if (i >= 0) list.splice(i, 1)
  }
  contains(node) {
    let cur = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  setPointerCapture(id) { this.captured.add(id) }
  releasePointerCapture(id) { this.captured.delete(id) }
  focus() { this.focused = true }
  getBoundingClientRect() {
    const r = this._rect
    return { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height, width: r.width, height: r.height, x: r.left, y: r.top }
  }
  setText(value) { this.textContent = String(value) }
}

export function createDom() {
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  const document = {
    head,
    body,
    _listeners: {},
    addEventListener(type, fn, capture) {
      const key = (capture ? 'c:' : 'b:') + type
      const list = this._listeners[key] || (this._listeners[key] = [])
      if (list.indexOf(fn) < 0) list.push(fn)
    },
    removeEventListener(type, fn, capture) {
      const key = (capture ? 'c:' : 'b:') + type
      const list = this._listeners[key]
      if (!list) return
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    },
    createElement(tag) { return new FakeElement(tag) },
    createTextNode(text) { return new FakeText(text) },
  }
  return { document, FakeElement, FakeText }
}

/**
 * 极简 React 运行时：函数组件 + 按路径定位的 hooks + 按 index 对账的 host DOM。
 * 不追求生产级正确性，只求把 client.js 的状态机、指针手势、物理循环如实跑一遍。
 */
export function createMiniReact(clock, document) {
  const errors = []
  const instances = new Map()
  let currentInst = null
  let rootElement = null
  let rootContainer = null
  let rootPath = 'r'
  let prevVdom = null
  let rendering = false
  let dirty = false
  const pendingEffectCells = []
  let renderedPaths = new Set()

  function schedule() {
    if (rendering) { dirty = true; return }
    paint()
  }

  function hookSlot(kind, init) {
    const inst = currentInst
    const idx = inst.hooksIndex++
    if (inst.hooks.length <= idx) {
      const cell = kind === 'effect' ? { type: 'effect', mounted: false, deps: undefined, nextDeps: undefined, fn: null, cleanup: null } : init()
      inst.hooks.push(cell)
    }
    return inst.hooks[idx]
  }

  function useRef(init) { return hookSlot('ref', () => ({ current: init })) }

  function useState(init) {
    const cell = hookSlot('state', () => ({ type: 'state', value: typeof init === 'function' ? init() : init }))
    const setState = (next) => {
      const value = typeof next === 'function' ? next(cell.value) : next
      if (Object.is(value, cell.value)) return
      cell.value = value
      schedule()
    }
    return [cell.value, setState]
  }

  function useEffect(fn, deps) {
    const cell = hookSlot('effect')
    cell.fn = fn
    cell.nextDeps = deps
    pendingEffectCells.push(cell)
  }

  function useSyncExternalStore(subscribe, getSnapshot) {
    useEffect(function () {
      return subscribe(() => schedule())
    }, [subscribe])
    return getSnapshot()
  }

  function createElement(type, props, ...kids) {
    const out = { ...(props || {}) }
    const flat = []
    const push = (k) => {
      if (k === null || k === undefined || k === false || k === true) return
      if (Array.isArray(k)) { k.forEach(push); return }
      flat.push(k)
    }
    kids.forEach(push)
    out.children = flat.length <= 1 ? flat[0] : flat
    return { type, props: out }
  }

  const React = { createElement, useRef, useState, useEffect, useSyncExternalStore, version: '18.3.1-lite' }

  function depsChanged(a, b) {
    if (a === undefined || b === undefined) return true
    if (a.length !== b.length) return true
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return true
    return false
  }

  function runEffectCell(cell) {
    if (cell.mounted && !depsChanged(cell.deps, cell.nextDeps)) return
    if (typeof cell.cleanup === 'function') {
      try { cell.cleanup() } catch (error) { errors.push(error) }
    }
    cell.cleanup = null
    cell.mounted = true
    cell.deps = cell.nextDeps
    try {
      const cleanup = cell.fn()
      if (typeof cleanup === 'function') cell.cleanup = cleanup
    } catch (error) {
      errors.push(error)
    }
  }

  function cleanupInstance(inst) {
    for (const cell of inst.hooks) {
      if (cell && cell.type === 'effect' && typeof cell.cleanup === 'function') {
        try { cell.cleanup() } catch (error) { errors.push(error) }
        cell.cleanup = null
      }
    }
  }

  function vdomOf(el, path) {
    if (el === null || el === undefined || el === false || el === true) return null
    if (typeof el === 'string' || typeof el === 'number') return { tag: '#text', text: String(el), __dom: null }
    if (Array.isArray(el)) {
      const out = []
      el.forEach((child, i) => { const v = vdomOf(child, path + '/' + i); if (v) out.push(v) })
      return out
    }
    if (typeof el.type === 'function') {
      let inst = instances.get(path)
      if (!inst) { inst = { hooks: [], hooksIndex: 0 }; instances.set(path, inst) }
      renderedPaths.add(path)
      inst.hooksIndex = 0
      const prev = currentInst
      currentInst = inst
      let out
      try {
        out = el.type({ ...el.props, children: el.props.children })
      } finally {
        currentInst = prev
      }
      return vdomOf(out, path)
    }
    const props = el.props || {}
    const kids = []
    const push = (k) => {
      if (k === null || k === undefined || k === false || k === true) return
      if (Array.isArray(k)) { k.forEach(push); return }
      const v = vdomOf(k, path + '/' + kids.length)
      if (Array.isArray(v)) kids.push(...v)
      else if (v) kids.push(v)
    }
    push(props.children)
    return { tag: el.type, props, children: kids, __dom: null }
  }

  function applyProps(dom, prevProps, nextProps) {
    for (const key of Object.keys(nextProps)) {
      if (key === 'children' || key === 'key') continue
      const value = nextProps[key]
      if (value === prevProps[key]) continue
      if (key === 'ref') {
        if (value && typeof value === 'object') value.current = dom
        continue
      }
      if (key === 'className') { dom.className = value === undefined || value === null ? '' : String(value); continue }
      if (key === 'disabled') { dom.disabled = Boolean(value); continue }
      if (key === 'style' && value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) dom.style.setProperty(k, v)
        continue
      }
      if (key.startsWith('on') && typeof value === 'function') { dom.listeners[key] = value; continue }
      if (value === undefined || value === null || value === false) { delete dom.attrs[key]; continue }
      dom.attrs[key] = value
    }
    for (const key of Object.keys(prevProps)) {
      if (key in nextProps || key === 'children' || key === 'key') continue
      if (key.startsWith('on')) delete dom.listeners[key]
      else if (key !== 'ref' && key !== 'className' && key !== 'disabled' && key !== 'style') delete dom.attrs[key]
    }
  }

  function createDom(vnode) {
    if (vnode.tag === '#text') {
      const node = document.createTextNode(vnode.text)
      vnode.__dom = node
      return node
    }
    const node = document.createElement(vnode.tag)
    applyProps(node, {}, vnode.props)
    for (const child of vnode.children) node.appendChild(createDom(child))
    vnode.__dom = node
    return node
  }

  function patch(prev, next, parentDom) {
    if (!prev) {
      const dom = createDom(next)
      parentDom.appendChild(dom)
      return
    }
    if (!next) {
      parentDom.removeChild(prev.__dom)
      return
    }
    if (prev.tag !== next.tag) {
      const dom = createDom(next)
      parentDom.replaceChild(prev.__dom, dom)
      return
    }
    const dom = prev.__dom
    next.__dom = dom
    if (next.tag === '#text') {
      if (prev.text !== next.text && typeof dom.nodeValue === 'string') dom.nodeValue = next.text
      return
    }
    applyProps(dom, prev.props, next.props)
    const max = Math.max(prev.children.length, next.children.length)
    for (let i = 0; i < max; i += 1) {
      const p = prev.children[i]
      const n = next.children[i]
      if (!p && n) dom.appendChild(createDom(n))
      else if (p && !n) dom.removeChild(p.__dom)
      else if (p && n) patch(p, n, dom)
    }
  }

  function paint() {
    if (rendering) { dirty = true; return }
    rendering = true
    try {
      do {
        dirty = false
        pendingEffectCells.length = 0
        renderedPaths = new Set()
        const nextVdom = rootElement === null || rootElement === undefined ? null : vdomOf(rootElement, rootPath)
        if (prevVdom === null) {
          if (nextVdom !== null) rootContainer.appendChild(createDom(nextVdom))
        } else if (nextVdom === null) {
          rootContainer.removeChild(prevVdom.__dom)
        } else {
          patch(prevVdom, nextVdom, rootContainer)
        }
        prevVdom = nextVdom
        for (const [path, inst] of Array.from(instances.entries())) {
          if (!renderedPaths.has(path)) {
            cleanupInstance(inst)
            instances.delete(path)
          }
        }
        for (const cell of pendingEffectCells.slice()) runEffectCell(cell)
      } while (dirty)
    } finally {
      rendering = false
    }
  }

  return {
    React,
    errors,
    render(element, container, path) {
      rootElement = element
      rootContainer = container
      rootPath = path || 'r'
      prevVdom = null
      paint()
    },
    rerender() { paint() },
    instances,
  }
}

/** 在 fake DOM 树里深度优先找节点。 */
export function findAll(root, predicate, out = []) {
  if (!root || typeof root !== 'object') return out
  for (const node of root.childNodes || []) {
    if (node.nodeType === 1) {
      if (predicate(node)) out.push(node)
      findAll(node, predicate, out)
    }
  }
  return out
}

export function textOf(node) {
  if (!node) return ''
  if (node.nodeType === 3) return node.nodeValue
  let out = ''
  for (const child of node.childNodes || []) out += textOf(child)
  return out
}
