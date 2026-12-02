/**
 * `ipc.js` 的本地增量外提后，源码契约断言面对的是**两个物理文件、一个逻辑单元**：
 * `ipc.js`（上游骨架 + 三处 spread）与 `ipc-local-ops.js`（本地增量）。
 *
 * 所有断言都读这份拼接文本，而不是各自记一份文件路径 —— 否则下次再拆一个
 * 文件，就要改 N 个 spec，漏一个就变成"断言还在，但看的已经不是那块代码"。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const FILES = [
  'src/app/lib/ipc.js',
  'src/app/lib/ipc-local-ops.js'
]

/**
 * @returns {string} 两个文件的源码，按分发链顺序拼接
 */
function ipcSources () {
  return FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
}

module.exports = { ipcSources }
