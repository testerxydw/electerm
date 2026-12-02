/**
 * `session-server.js` 的零丢弃链路外提后，源码契约断言面对的是**两个物理
 * 文件、一个逻辑单元**：`session-server.js`（上游骨架 + B 类改写 + 接线行）
 * 与 `session-flow.js`（零丢弃闭包工厂）。
 *
 * 所有断言都读这份拼接文本，而不是各自记一份文件路径 —— 否则下次再拆一个
 * 文件，就要改 N 个 spec，漏一个就变成"断言还在，但看的已经不是那块代码"。
 * 与 ipc-source.js（P1-1）/ init-state-source.js（P1-7）/ main-source.js
 * （P1-3）同一模式。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const FILES = [
  'src/app/server/session-server.js',
  'src/app/server/session-flow.js'
]

/**
 * @returns {string} 两个文件的源码，按依赖方向拼接
 */
function sessionServerSources () {
  return FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
}

module.exports = { sessionServerSources }
