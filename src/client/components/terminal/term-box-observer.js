/**
 * termBox 观察组（P1-2 组 1，A 类外提）。
 *
 * 从 terminal.jsx 外提出来，判据：整套观察链路（ResizeObserver 实测容器、
 * #4216 可见性/焦点补 fit、隐藏标签守卫、proposeDimensions 判等）在上游
 * 基线（6f0ec43c）里全部不存在，且只被 Term 实例消费。
 *
 * 形态约定：**纯函数 + 实例参数**，不做 mixin（避免碰 mixins 生命周期
 * 约定，见 ./mixins/index.js）。实例态只用宿主类字段区的现有字段名
 * `termBoxObserver` / `termBoxEl` / `termBoxSize`（三个字段声明 + 顶部
 * 注释留在宿主）。
 *
 * 引用稳定性：`onWindowBack` / `onTermBoxResize` / `fitToContainer` 在
 * 宿主保留一行转发类字段 —— addEventListener/removeEventListener 配对
 * 需要同一引用；`fitToContainer` 还被 mixins/term-resize.js 以
 * `this.fitToContainer()` 调用、被 mixins/term-init.js 作为回调传给
 * `onDimensionsChange`，必须保持实例方法形态。
 */

/**
 * #4216：最小化后恢复，容器像素尺寸没变 → ResizeObserver 不触发，
 * xterm 重绘器留白。补可见性/焦点通道，恢复可见时强制一次 fit + refresh。
 * 隐藏态（最小化/切到后台）不处理：真正回到前台那一次才重绘。
 * 用 rAF 等浏览器完成恢复后的布局，fitAndRefresh 内部会跳过 display:none
 * 的隐藏标签，不会算出 0 列。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function onWindowBack (term) {
  if (term.onClose || document.visibilityState !== 'visible') {
    return
  }
  requestAnimationFrame(() => {
    if (!term.onClose) {
      term.fitAndRefresh()
    }
  })
}

/**
 * 挂 ResizeObserver 观察 xterm 挂载点（.term-wrap-2）的实测尺寸，并补
 * #4216 的可见性/焦点通道。挂载前先卸旧观察（重挂/重连场景）。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function observeTermBox (term) {
  const el = term.domRef.current
  if (!el || el === term.termBoxEl) {
    return
  }
  unobserveTermBox(term)
  term.termBoxEl = el
  term.termBoxObserver = new ResizeObserver(term.onTermBoxResize)
  term.termBoxObserver.observe(el)
  term.onTermBoxResize()
  // #4216：最小化后恢复，容器像素尺寸没变 → ResizeObserver 不触发，
  // xterm 重绘器留白。补可见性/焦点通道，恢复可见时强制一次 fit + refresh。
  document.addEventListener('visibilitychange', term.onWindowBack)
  window.addEventListener('focus', term.onWindowBack)
}

/**
 * 卸 ResizeObserver 与 #4216 的可见性/焦点通道（三者同生命周期：都在
 * observeTermBox 挂、都在这里卸；重挂时先卸后挂，引用同一
 * term.onWindowBack，remove 不存在的 listener 无害）。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function unobserveTermBox (term) {
  term.termBoxObserver?.disconnect()
  term.termBoxObserver = null
  term.termBoxEl = null
  term.termBoxSize = null
  document.removeEventListener('visibilitychange', term.onWindowBack)
  window.removeEventListener('focus', term.onWindowBack)
}

/**
 * 容器尺寸变化 → 一次 fit。隐藏标签（display:none）的实测尺寸为 0，
 * fitAndRefresh 里的 isElementVisible 守卫会跳过 —— 0 列 fit 会把 shell
 * 提示符逐字符折行，这是历史 bug 的根因，不能靠 RO 绕开。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function onTermBoxResize (term) {
  const el = term.domRef.current
  if (!el) {
    return
  }
  const width = el.clientWidth
  const height = el.clientHeight
  const prev = term.termBoxSize
  if (prev && prev.width === width && prev.height === height) {
    return
  }
  term.termBoxSize = { width, height }
  fitToContainer(term)
}

/**
 * 字体/连字异步加载完成后单元格尺寸会变（xterm 重测并触发
 * onDimensionsChange），容器尺寸却没变 —— 只靠 RO 会留下"少几列"的空带。
 * 用 proposeDimensions 判等，只在不一致时补一次 fit，避免自己 fit 出来的
 * 尺寸再触发一轮。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function fitToContainer (term) {
  if (!term.term || !term.fitAddon) {
    return
  }
  const dims = term.fitAddon.proposeDimensions()
  if (!dims || (dims.cols === term.term.cols && dims.rows === term.term.rows)) {
    return
  }
  term.fitAndRefresh()
}
