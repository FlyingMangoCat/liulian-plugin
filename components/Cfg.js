import fs from 'fs'
import lodash from 'lodash'

const _path = process.cwd()
const _cfgPath = `${_path}/plugins/liulian-plugin/components/`
let cfg = {}

try {
  if (fs.existsSync(_cfgPath + 'cfg.json')) {
    cfg = JSON.parse(fs.readFileSync(_cfgPath + 'cfg.json', 'utf8')) || {}
  }
} catch (e) {
  // do nth
}

// 原子落盘：先写 .tmp 再 rename 覆盖，进程在写一半崩溃时 cfg.json 保持完好（旧内容或新内容，不会截断）
function atomicWriteJson () {
  const tmpPath = _cfgPath + 'cfg.json.tmp'
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, '\t'))
  fs.renameSync(tmpPath, _cfgPath + 'cfg.json')
}

let Cfg = {
  get (rote, def = '') {
    return lodash.get(cfg, rote, def)
  },
  set (rote, val) {
    lodash.set(cfg, rote, val)
    atomicWriteJson()
  },
  del (rote) {
    lodash.set(cfg, rote, undefined)
    atomicWriteJson()
  },
  scale (pct = 1) {
    let scale = Cfg.get('sys.scale', 100)
    scale = Math.min(2, Math.max(0.5, scale / 100))
    pct = pct * scale
    return `style=transform:scale(${pct})`
  },
  isDisable (e, rote) {
    if (Cfg.get(rote, true)) {
      return false
    }
    if (/^#*榴莲/.test(e.msg || '')) {
      return false
    }
    return true
  }
}

export default Cfg
