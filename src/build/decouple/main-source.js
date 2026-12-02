/**
 * `main.jsx` 的本地挂载外提后，源码契约断言面对的是**两个物理文件、一个
 * 逻辑单元**：`main.jsx`（上游骨架 + B 类值篡改 + 两处一行接线）与
 * `local-boot-registry.jsx`（本地弹层/右面板内容挂载）。
 *
 * 所有断言都读这份拼接文本，而不是各自记一份文件路径 —— 否则下次再拆一个
 * 文件，就要改 N 个 spec，漏一个就变成"断言还在，但看的已经不是那块代码"。
 * 与 ipc-source.js（P1-1）/ init-state-source.js（P1-7）同一模式。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const FILES = [
  'src/client/components/main/main.jsx',
  'src/client/components/main/local-boot-registry.jsx'
]

/**
 * @returns {string} 两个文件的源码，按挂载顺序拼接
 */
function mainSources () {
  return FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
}

module.exports = { mainSources }
