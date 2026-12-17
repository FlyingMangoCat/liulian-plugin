// 配置项专属分支回归测试
// 用法: node test/cfg-regression.mjs
// 校验 apps/admin.js 的 sysCfg 值处理链：
//   凡值不是布尔的配置项（数值/文本/数组）必须有专属处理分支（cfgKey === 'sys.xxx'），
//   否则会被 else 兜底 `val = !/关闭/.test(val)` 压成 true/false。
// 新增配置项时：值非布尔 → 加专属分支；并把 key 登记到本脚本 NON_BOOLEAN_KEYS。
// 有失败则退出码为 1。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const adminSrc = fs.readFileSync(path.join(ROOT, 'apps', 'admin.js'), 'utf8');

// 值非布尔的配置项清单（新增数值/文本/数组配置时在此登记）
const NON_BOOLEAN_KEYS = [
  'sys.scale',
  'sys.wife',
  'sys.gl',
  'sys.expression',
  'sys.limit',
  'sys.PluginName',
  'sys.adProbability',
  'sys.musicList',
  // 'sys.qmpPrefix',  // 名片文案自定义接入后取消注释
];

const failures = [];

// 1) 每个非布尔键必须有专属分支（cfgKey === 'xxx' 或 == 'xxx'）
for (const key of NON_BOOLEAN_KEYS) {
  const escaped = key.replace(/\./g, '\\.');
  const hasBranch =
    new RegExp(`cfgKey\\s*===?\\s*["']${escaped}["']`).test(adminSrc);
  if (!hasBranch) {
    failures.push(`${key} 是数值/文本配置但没有专属处理分支，值会被 else 兜底转成布尔`);
  }
}

// 2) cfgMap 里每个键的值都应被识别：要么在 NON_BOOLEAN_KEYS（有专属分支），
//    要么是布尔开关（走 else 兜底）。登记遗漏的键提醒补清单。
const cfgMapBlock = adminSrc.slice(
  adminSrc.indexOf('let cfgMap'),
  adminSrc.indexOf('}', adminSrc.indexOf('let cfgMap'))
);
const cfgValues = [...cfgMapBlock.matchAll(/:\s*'([^']+)'/g)].map(m => m[1]);
const KNOWN_BOOL = new Set([
  'sys.help', 'sys.bq', 'sys.dk', 'sys.qmp', 'sys.qmpAuto', 'sys.dw', 'sys.xx',
  'sys.forge', 'sys.jtm', 'sys.qqy', 'sys.shutup', 'sys.aits', 'sys.aiEnabled',
  'sys.guessRankHint', 'sys.telemetry', 'aysCfgReg',
]);
for (const val of cfgValues) {
  const isNonBool = NON_BOOLEAN_KEYS.includes(val);
  const isBool = KNOWN_BOOL.has(val);
  if (!isNonBool && !isBool) {
    failures.push(`cfgMap 键 ${val} 既不在 NON_BOOLEAN_KEYS 也不在布尔开关清单，请确认类型并登记`);
  }
}

// 3) else 兜底必须是布尔转换（防止有人误改兜底逻辑）
if (!/else\s*\{?\s*\n?\s*val\s*=\s*!\/关闭\/\.test\(val\)/.test(adminSrc)) {
  failures.push('sysCfg 的 else 兜底不是预期的布尔转换 `val = !/关闭/.test(val)`，值处理链可能被改动');
}

if (failures.length) {
  console.error('配置项回归测试 FAIL:');
  for (const f of failures) console.error('  - ' + f);
  process.exit(1);
}
console.log(`配置项回归测试 PASS: ${NON_BOOLEAN_KEYS.length} 个非布尔键均有专属分支，cfgMap ${cfgValues.length} 个键类型已登记`);