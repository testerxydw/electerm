/**
 * multi language support
 */

const { isDev, defaultLang } = require('../common/runtime-constants')
const { resolve } = require('path')
const localesExtra = require('../common/locales-extra')

/**
 * 合并本地补充词条（src/app/common/locales-extra.js）。
 * 语言包 @electerm/electerm-locales 是外部依赖，无法就地新增 key，
 * 缺失时 translate() 会直接返回 key 原文；这里：
 *   1. 先用英文兜底补齐所有语言缺失项；
 *   2. 再用该语言自己的词条覆盖；
 *   3. 语言包已有翻译始终优先（只补缺失，不覆盖上游）。
 * 合并在主进程完成 → 主进程菜单与渲染进程共用同一 langMap，天然一致。
 */
function applyExtraLang (id, lang) {
  const res = { ...lang }
  for (const [k, v] of Object.entries(localesExtra.en)) {
    if (res[k] === undefined) {
      res[k] = v
    }
  }
  const own = localesExtra[id]
  if (own) {
    for (const [k, v] of Object.entries(own)) {
      // 判断语言包原值，而不是已被英文兜底填过的 res
      if (lang[k] === undefined) {
        res[k] = v
      }
    }
  }
  return res
}

function getOsLocale () {
  const { LC_ALL, LC_MESSAGES, LANG, LANGUAGE } = process.env
  const override = LC_ALL || LC_MESSAGES || LANG || LANGUAGE
  if (override) {
    // Strip the encoding or LANGUAGE fallback list before matching a locale.
    return (override.split(/[.:]/, 1)[0] || 'en_US').replace(/_/g, '-')
  }
  try {
    return require('electron').app.getSystemLocale() || defaultLang
  } catch {
    return defaultLang
  }
}

async function loadLocales () {
  const sysLocale = getOsLocale()
  const path = (isDev
    ? '../../'
    : '') +
    '../node_modules/@electerm/electerm-locales/dist/cjs'
  const localeFolder = resolve(__dirname, path)
  // languages array
  const langs = require(resolve(localeFolder, 'list.json'))
    .map(fileName => {
      const filePath = resolve(localeFolder, fileName)
      const raw = require(filePath)
      const id = fileName.replace('.js', '')
      return {
        path: filePath,
        id,
        name: raw.name,
        reg: raw.match,
        lang: applyExtraLang(id, raw.lang)
      }
    })
  const langMap = langs.reduce((prev, l) => {
    prev[l.id] = l
    return prev
  }, {})
  return {
    langs,
    langMap,
    sysLocale
  }
}

const getLang = (config, sysLocale, langs) => {
  if (config.language) {
    return config.language
  }
  let locale
  try {
    locale = new Intl.Locale(sysLocale.split('@')[0].replace(/_/g, '-'))
  } catch {
    return defaultLang
  }
  let candidates = langs.filter(({ id }) => id.split('_')[0] === locale.language)
  if (locale.script) {
    // The explicit script distinguishes translations such as zh-Hant and zh-Hans.
    const sameScript = candidates.filter(({ id }) =>
      new Intl.Locale(id.replace(/_/g, '-')).maximize().script === locale.script
    )
    if (sameScript.length) {
      candidates = sameScript
    }
  }
  const tag = [locale.language, locale.region].filter(Boolean).join('-').toLowerCase()
  return (candidates.find(l => new RegExp(l.reg).test(tag)) || candidates[0])?.id || defaultLang
}

exports.getLang = getLang
exports.loadLocales = loadLocales
