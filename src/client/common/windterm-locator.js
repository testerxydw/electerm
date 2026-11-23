/**
 * WindTerm profiles 目录 → terminal/ 子目录定位（纯函数，不碰 fs）
 * 目录只来自主进程原生对话框；这里只做固定相对路径拼接，不猜盘、不递归扫描。
 * 渲染层不能 import Node 的 path（web 构建会炸），分隔符按入参形态推断。
 */
export const windtermFiles = Object.freeze({
  sessions: 'user.sessions',
  quickbar: 'quickbar.config',
  userConfig: 'user.config',
  onekeys: 'onekeys.config'
})

function joinPath (base, child) {
  if (!base) {
    return ''
  }
  const sep = base.indexOf('\\') >= 0 ? '\\' : '/'
  return base.replace(/[\\/]+$/, '') + sep + child
}

function lastPart (dir) {
  return dir.split(/[\\/]/).filter(Boolean).pop() || ''
}

/** 候选提示：只给 UI 展示，不自动读取 */
export function detectCandidates (dir) {
  if (typeof dir !== 'string' || !dir) {
    return []
  }
  const base = lastPart(dir).toLowerCase()
  const candidates = []
  if (base === 'terminal') {
    candidates.push(dir)
  }
  candidates.push(joinPath(dir, 'terminal'))
  return candidates.filter((v, i, arr) => arr.indexOf(v) === i)
}

/** 选到 profiles 根或 terminal 目录都能解析；其他目录交给上层明确报错 */
export function resolveTerminalDir (dir) {
  if (typeof dir !== 'string' || !dir) {
    return ''
  }
  return lastPart(dir).toLowerCase() === 'terminal' ? dir : joinPath(dir, 'terminal')
}

/** user.config 在 profiles 根；其余三个在 terminal/ 下 */
export function resolveWindtermFile (dir, name) {
  if (!dir || !Object.prototype.hasOwnProperty.call(windtermFiles, name)) {
    return ''
  }
  const terminal = resolveTerminalDir(dir)
  if (!terminal) {
    return ''
  }
  const file = windtermFiles[name]
  return name === 'userConfig'
    ? joinPath(dir, file)
    : joinPath(terminal, file)
}
