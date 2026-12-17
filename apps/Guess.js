import fs from 'fs'; 
import path from 'path';
import ffmpeg from 'ffmpeg';
import lodash from 'lodash';
import fetch from "node-fetch";
import sizeOf from 'image-size';
import { roleIdToName, starroleIdToName, zzzroleIdToName, nteroleIdToName, wwroleIdToName } from "../components/mysInfo.js";
import { liulianSafe } from "../components/liulianSafe.js";
import { roleId as roleIdData, starroleId as starroleIdData, zzzroleId as zzzroleIdData, nteroleId as nteroleIdData, wwroleId as wwroleIdData } from "../config/roleId.js";
import { guessRank, parseRankArgs } from "./guessrank.js";
import { startRound, finishRound, checkMember, fetchRanking, fetchGroupRanking } from "./rankmember.js";
import { getPluginRender, browserInit } from '../model/render.js';
import template from "art-template";
import { Data, Cfg, Common } from "#liulian";
import config from "../model/config/config.js"
// 对局上报辅助：本局结果收集（含0分参与），赢家结算时批量上报
// 结构：guessConfig.report={roundId,results}，每局独立对象，防快速重开时新旧局串扰
function roundRecord(guessConfig, e, score) {
  const rep = guessConfig && guessConfig.report;
  if (!rep) return;
  const qq = String(e.user_id);
  // 同一玩家多次作答只保留最新一条：先错后对以答对为准，避免服务端按"先到先得"把胜者条目判重丢弃
  const old = rep.results.find(r => r.qq === qq);
  if (old) {
    old.score = score;
    old.correct = score > 0;
    return;
  }
  // correct=本次作答是否命中角色名（答对，供服务端核对答对数）
  rep.results.push({ qq, score, correct: score > 0 });
}

// 赢家结算上报：一局恰好一个赢家，fire-and-forget 不阻塞回复
function roundFinish(guessConfig) {
  const rep = guessConfig && guessConfig.report;
  if (!rep || !rep.roundId) return;
  const { roundId, results } = rep;
  rep.roundId = '';
  rep.results = [];
  finishRound(roundId, results).catch(() => {});
}

const GAME_TIME_OUT = 30//游戏时长(秒)
const _path = process.cwd();
// 出题解析辅助：按条目首位（官方名）精确匹配 ID，图片名=官方名=首位强对应，不走会被覆盖的全局别名表
function findOfficialId(map, name) {
  for (const [id, names] of Object.entries(map)) {
    if (names[0] === name) return id;
  }
  return '';
}
// 难度档位：0=普通 1=困难 2=地狱 3=炼狱；答错任何档位都是 0 分
function difficultyLevel(hardMode, hellMode, purgatoryMode) {
  if (purgatoryMode) return 3;
  if (hellMode) return 2;
  if (hardMode) return 1;
  return 0;
}
// 难度档位 → 上报标识（开局传给排名服务）
function difficultyName(level) {
  return ['normal', 'hard', 'hell', 'purgatory'][level] || 'normal';
}
// 答案分级判定：官方名（首位）命中得 3+难度 分，别名命中得 1+难度 分，未命中 0 分（分值供排名统计使用）
function judgeAnswer(names, answer, level = 0) {
  if (!names || !answer) return 0;
  if (names[0] === answer) return 3 + level;
  if (names.includes(answer)) return 1 + level;
  return 0;
}
// 音源接口链（Meting 兼容，逐个尝试直到下载校验通过）：qijieya 主源（可完整解析会员歌），injahow 备源，moeyao 末备（仅音源端点可用）
const MUSIC_URL_SOURCES = [
  'https://api.qijieya.cn/meting/?server=netease&type=url&id=',
  'https://api.injahow.cn/meting/?server=netease&type=url&id=',
  'https://api.moeyao.cn/meting/?server=netease&type=url&id=',
]
// 歌单接口链（主接口挂掉时逐个兜底）：moeyao 歌单端点返回带 PHP 警告的脏 JSON，不入链
const MUSIC_PL_SOURCES = [
  'https://api.qijieya.cn/meting/?type=playlist&id=',
  'https://api.injahow.cn/meting/?type=playlist&id=',
]
// 下载音频并校验内容：网易云对无版权/已下架歌曲的外链会302到404页返回HTML，
// 不校验就会把网页当mp3写盘，发语音时转码失败；非音频一律返回null，由调用方明示失败
async function downloadAudio(url) {
  try {
    const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'follow' });
    if (!response.ok) return null;
    const ctype = (response.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('html') || ctype.includes('text')) return null;
    const buffer = await response.buffer();
    // 真歌曲远大于错误页/占位文件；再查文件头：ID3标签或MPEG帧同步（0xFFE连续11位）
    if (!buffer || buffer.length < 100 * 1024) return null;
    const isId3 = buffer.slice(0, 3).toString() === 'ID3';
    const isMpeg = buffer.length > 1 && buffer[0] === 0xFF && (buffer[1] & 0xE0) === 0xE0;
    if (!isId3 && !isMpeg) return null;
    return buffer;
  } catch (error) {
    console.error('下载音频失败:', error);
    return null;
  }
}

// 上传音频文件
export async function uploadRecord(url) {
  const buffer = await downloadAudio(url);
  if (!buffer) return null;
  try {
    const tempPath = path.join(_path, 'temp', `music_${Date.now()}.mp3`);

    // 确保temp目录存在
    const tempDir = path.join(_path, 'temp');
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    fs.writeFileSync(tempPath, buffer);
    return segment.record(tempPath);
  } catch (error) {
    console.error('上传音频失败:', error);
    return null;
  }
}
export const rule = {
  guessAvatar: {
    reg: '^#猜(头像|角色)(普通|困难|地狱)?(模式)?',
    priority: 99,
    describe: '#猜头像、#猜角色、#猜角色困难模式',
  },
  guessAvatarCheck: {
    reg: '(.*)',
    priority: 98,
    describe: '',
  },
  guessmusic: {
    reg: "^#?猜歌名$", //匹配消息正则，命令正则
    priority: 100, //优先级，越小优先度越高
    describe: "【猜歌名】", //【命令】功能说明
  },
  musicanswerCheck: {
    reg: "(.*)",
    priority: 1000,
    describe: "",
  },
  EndCheck: {
    reg: "^(结束猜歌名|投降)$",
    priority: 900,
    describe: "",
  },
   starguessAvatar: {
    reg: '^(?:\\*|星铁|#星铁|(?=.*星铁))猜角色(?:星铁)?(?:普通|困难|地狱)?(?:模式)?',
    priority: 99,
    describe: '猜星铁角色',
  },
  starguessAvatarCheck: {
    reg: '(.*)',
    priority: 98,
    describe: '',
  },
   zzzguessAvatar: {
    reg: '^(?:绝区零|%|[Zz][Zz][Zz]|#绝区零|#[Zz][Zz][Zz]|%绝区零|(?=.*(?:绝区零|[Zz][Zz][Zz]|%)))猜角色(?:ZZZ|绝区零)?(?:普通|困难|地狱)?(?:模式)?',
    priority: 99,
    describe: '猜ZZZ角色',
  },
  zzzguessAvatarCheck: {
    reg: '(.*)',
    priority: 98,
    describe: '',
  },
  miyu: {
    reg: '^#*猜谜语$',
    priority: 99,
    describe: '猜谜语',
  },
  miyuCheck: {
    reg: '(.*)',
    priority: 98,
    describe: '',
  }
};
const logoPath = path.join(_path, 'plugins/liulian-plugin/resources/genshin/logo/role');
const gachaPath = path.join(_path, 'plugins/liulian-plugin/resources/genshin/gacha/character');
const genshinSplashPath = path.join(_path, 'plugins/liulian-plugin/resources/genshin/logo/splash');
const starlogoPath = path.join(_path, 'plugins/liulian-plugin/resources/星铁/role');
const stargachaPath = path.join(_path, 'plugins/liulian-plugin/resources/星铁/side');
const starSplashPath = path.join(_path, 'plugins/liulian-plugin/resources/星铁/splash');
const zzzlogoPath = path.join(_path, 'plugins/liulian-plugin/resources/zzz/role');
const zzzgachaPath = path.join(_path, 'plugins/liulian-plugin/resources/zzz/gacha');
const wwlogoPath = path.join(_path, 'plugins/liulian-plugin/resources/wwroleId/role');
const wwgachaPath = path.join(_path, 'plugins/liulian-plugin/resources/wwroleId/character');
const wwSplashPath = path.join(_path, 'plugins/liulian-plugin/resources/wwroleId/splash');
const nteSplashPath = path.join(_path, 'plugins/liulian-plugin/resources/nteroleId/splash');
const version = '2.0';
const templateVersion = '2.0';
const templateName = `guessAvatar_${templateVersion}`;
const pluginName = 'games-template-plugin-zolay-liulian';
const render = getPluginRender(pluginName);
// 猜角色专用渲染：等裁切校验完成（#guess-ready 出现）再截图，避免盲选坐标被截图
// 题图（type=question）返回 {base64, lx, ty}，答案图返回 base64 字符串
async function guessRender(type, data, imgType = "jpeg") {
  const browser = await browserInit();
  if (!browser) return false;
  data._plugin = pluginName;
  if (lodash.isUndefined(data._res_path)) data._res_path = `../../../../../plugins/${pluginName}/resources/`;
  if (lodash.isUndefined(data._sys_res_path)) data._sys_res_path = `../../../../../resources/`;
  let saveId = data.save_id || type;
  let tplFile = _path + `/plugins/${pluginName}/resources/${templateName}/${type}.html`;
  Data.createDir(_path + '/data/', `html/plugin_${pluginName}/${templateName}/${type}`);
  let savePath = _path + `/data/html/plugin_${pluginName}/${templateName}/${type}/${saveId}.html`;
  // 读模板并替换
  let tplContent = fs.readFileSync(tplFile, "utf8");
  let tmpHtml = template.render(tplContent, data);
  fs.writeFileSync(savePath, tmpHtml);
  let base64 = "";
  let cropCoord = null;
  try {
    const page = await browser.newPage();
    // 转发页面内 console.log 到主进程，便于调试裁切校验逻辑
    page.on('console', msg => console.log(msg.text()));
    await page.goto("file://" + savePath);
    await page.waitForSelector("#container");
    // 等裁切校验完成标记出现，最多等 15 秒（兜底避免死等，给大图校验留足时间）
    await page.waitForSelector("#guess-ready", { visible: true, timeout: 15000 });
    // 题图阶段：读出校验后的裁切框坐标，供答案图高亮用
    if (type === 'question') {
      cropCoord = await page.evaluate(() => {
        const imgEl = document.getElementById('img');
        // style.top/left 是 "-typx"/"-lxpx"，转回数字坐标
        const ty = parseInt(imgEl.style.top) || 0;
        const lx = parseInt(imgEl.style.left) || 0;
        return { lx: -lx, ty: -ty };
      });
    }
    let body = await page.$("#container");
    // 截图前把视口扩到元素实际大小：超出视口的内容在 captureBeyondViewport 下可能不绘制（normal 模式题图曾整张只剩底色）
    const box = await body.boundingBox();
    if (box) {
      await page.setViewport({ width: Math.ceil(box.width), height: Math.ceil(box.height) });
    }
    let randData = { type: imgType, encoding: "base64" };
    if (imgType === "jpeg") randData.quality = 90;
    if (imgType === "png") randData.omitBackground = true;
    base64 = await body.screenshot(randData);
    page.close().catch(() => {});
  } catch (error) {
    console.error(`猜角色渲染失败:${type}:${error}`);
    base64 = "";
  }
  // 题图返回坐标+图片，答案图只返回图片
  return type === 'question' ? { base64, coord: cropCoord } : base64;
}
init();
const guessConfigMap = new Map();
function getGuessConfig(e) {
  let key = e.message_type + e[e.isGroup ? 'group_id' : 'user_id'];
  let config = guessConfigMap.get(key);
  if (config == null) {
    config = {
      playing: false,
      gameType: '',   // 当前游戏类型：genshin/star/zzz/nte/ww，避免不同游戏状态混淆
      roleId: '',
      starroleId: '',
      zzzroleId: '',
      nteroleId: '',
      wwroleId: '',
      timer: null,
      answer: null,
      delete: () => guessConfigMap.delete(key),
    };
    guessConfigMap.set(key, config);
  }
  return config;
}

// 导出 getGuessConfig 供外部使用
export { getGuessConfig };

const colors = [// 随机背景颜色
  '#F5F5F5',
  '#FFEDED',
  '#F7F0D7',
  '#C0E2F5',
  '#FFCDCA',
  '#D0FFC3',
  '#D9D6FF',
];
export async function guessAvatar(e) {
  // 原神猜角色：消息含其他游戏名/前缀时跳过，交给对应游戏处理
  if (/[异环nte鸣潮ww~%*星铁]/.test(e.msg)) return false;
  // 查排名的消息绝不新开一局
  if (/排名/.test(e.msg)) return false;
  let guessConfig = getGuessConfig(e);
  if (guessConfig.playing) {
    e.reply('猜角色游戏正在进行哦');
    return true;
  }
  let hardMode = e.msg.includes('困难');
  let hellMode = e.msg.includes('地狱');
  let purgatoryMode = e.msg.includes('炼狱');
  let normalMode = (!hardMode && !hellMode && !purgatoryMode);
  let helpText;
  if (hardMode) {
    helpText = '%s\n在『困难模式』下，发送的图片将会变成黑白色。';
  } else if (hellMode) {
    helpText = '%s\n在『地狱模式』下，发送的图片将会变成反色。';
  } else if (purgatoryMode) {
    helpText = '%s\n在『炼狱模式』下，发送的图片将会变成反色并随机旋转。';
  } else {
    helpText = '%s';
  }
  helpText = helpText.replace('%s', `即将发送一张『随机角色』的『随机一角』，${GAME_TIME_OUT}秒之后揭晓答案！\n回答格式：#我猜[角色名]`);
  e.reply(helpText);
  let fileNames = [];
  let ffn = (n) => !/(未知)/.test(n);
  // 随机选图目录：logo头像、gacha立绘、splash Splash插画
  let imgPaths = [logoPath, gachaPath, genshinSplashPath];
  let imgPath = imgPaths[lodash.random(0, imgPaths.length - 1)];
  fs.readdirSync(imgPath).filter(ffn).forEach(n => fileNames.push(n));
  let fileName = fileNames[Math.round(Math.random() * (fileNames.length - 1))];
  let roleName = fileName.replace(/\.[^.]+$/, '');
  // 皮肤后缀为固定格式（01/02…09），不影响角色名，先清洗皮肤后缀
  let stripped = roleName.replace(/0\d$/, '');
  if (stripped !== roleName) roleName = stripped;
  // 首位精确匹配 → 别名兜底
  let roleId = findOfficialId(roleIdData, roleName) || roleIdToName(roleName);
  // 清空其他游戏残留ID，设置当前游戏类型，避免不同游戏状态混淆
  guessConfig.starroleId = '';
  guessConfig.zzzroleId = '';
  guessConfig.gameType = 'genshin';
  guessConfig.playing = true;
  guessConfig.roleId = roleId;
  // 对局上报登记（异步不阻塞出图），结算时上报本局结果
  // 独立上报对象：对局被快速重开替换后，旧局迟到回填只回收旧局，不串扰新局
  const report = { roundId: '', results: [] };
  guessConfig.report = report;
  guessConfig.difficulty = difficultyLevel(hardMode, hellMode, purgatoryMode);
  startRound(e, 'genshin', difficultyName(guessConfig.difficulty)).then(id => {
    report.roundId = id;
    // 回填时本局已结束（竞态窗口内答对/超时/出图失败）或已被新对局替换：立即补结算或弃局，防止悬挂与串局
    if (id && (guessConfig.report !== report || !guessConfig.playing)) {
      const results = report.results;
      report.roundId = '';
      report.results = [];
      finishRound(id, results).catch(() => {});
    }
  }).catch(() => {});
  console.group('猜角色');
  console.log('ID:', roleId);
  console.log('角色:', roleName);
  console.groupEnd();
  let imgSrc = path.join(imgPath, fileName);
  let minTop = 0, limitTop = 0, minLeft = 0, limitLeft = 0;
  if (imgPath === gachaPath) {
    minTop = 50;
  } else {
    minLeft = 30;
    limitLeft = 30;
  }
  let imgSize = sizeOf(imgSrc);
  // 裁切框按图片短边比例动态计算：普通最大、困难次之、地狱炼狱更小，并限制上下限避免太小或几乎全图
  let shortSide = Math.min(imgSize.width, imgSize.height);
  let sizeRatio;
  if (hardMode) sizeRatio = lodash.random(0.20, 0.30);
  else if (hellMode) sizeRatio = lodash.random(0.16, 0.26);
  else if (purgatoryMode) sizeRatio = lodash.random(0.14, 0.24);
  else sizeRatio = lodash.random(0.25, 0.35);
  let size = Math.round(shortSide * sizeRatio);
  size = Math.max(30, Math.min(200, size));
  let imgTop = lodash.random(minTop, Math.max(minTop, imgSize.height - size - limitTop));
  let imgLeft = lodash.random(minLeft, Math.max(minLeft, imgSize.width - size - limitLeft));
  let imgColor = colors[lodash.random(0, colors.length - 1)];
  let props = {
    src: `file:///${imgSrc}`,
    size, imgTop, imgLeft, imgColor,
    imgWidth: imgSize.width,
    imgHeight: imgSize.height,
    hardMode, hellMode, normalMode, purgatoryMode,
    rotate: purgatoryMode ? lodash.random(-180, 180) : 0,
    minTop, limitTop, minLeft, limitLeft
  };
  let base64 = null;
  let promise = guessRender('question', props);
  setTimeout(async () => {
    // 渲染 promise 若 reject（模板读取等异常）也走失败分支，防止回调炸掉后 playing 卡死锁群
    const result = await promise.catch(() => null);
    base64 = result ? result.base64 : null;
    if (base64) {
      // 题图校验后的裁切坐标写回 props，答案图高亮框与题图实际位置对齐
      if (result.coord) {
        props.imgTop = result.coord.ty;
        props.imgLeft = result.coord.lx;
      }
      e.reply(segment.image(`base64://${base64}`));
      guessConfig.normalMode = normalMode;
      guessConfig.answer = guessRender('answer', props);
      guessConfig.timer = setTimeout(() => {
        if (guessConfig.playing) {
          replayAnswer(e, ['很遗憾，还没有人答对哦，正确答案是：' + (roleIdToName(String(roleId), true) || roleName) + '\n(名称不对或缺角色？欢迎 PR 贡献别名/新增角色~)\n[猜角色贡献指南]https://gitee.com/huifeidemangguomao/liulian-plugin/blob/master/docs/%E7%8C%9C%E8%A7%92%E8%89%B2%E8%B4%A1%E7%8C%AE%E6%8C%87%E5%8D%97.md'], guessConfig);
        }
      }, GAME_TIME_OUT * 1000);
    } else {
      guessConfig.playing = false;
      // 出图失败：立即回收本局对局，防止孤儿对局留到下次开局才补报
      const rep = guessConfig.report;
      if (rep && rep.roundId) {
        const rid = rep.roundId;
        const results = rep.results;
        rep.roundId = '';
        rep.results = [];
        finishRound(rid, results).catch(() => {});
      }
      e.reply('呜~ 图片生成失败了… 请稍后重试 〒▽〒');
    }
  }, 1500);
  return true;
}
export async function guessAvatarCheck(e) {
  let guessConfig = getGuessConfig(e);
  let {playing, roleId, normalMode, gameType} = guessConfig;
  // 只处理原神猜角色，避免与其他游戏状态混淆
  if (playing && gameType === 'genshin' && roleId && e.msg) {
    let guessed = e.msg.replace(/^#?我猜/, '');
    let isGuess = guessed !== e.msg; // 带"我猜"前缀=明确答题，未命中也计参与
    let answer = guessed.trim();
    let score = judgeAnswer(roleIdData[roleId], answer, guessConfig.difficulty || 0);
    if (score > 0) {
      guessRank.record({ gameType: 'genshin', e, score, isCorrect: true });
      roundRecord(guessConfig, e, score);
      roundFinish(guessConfig);
      await replayAnswer(e, ['恭喜你答对了！'], guessConfig, true);
      if (normalMode && lodash.random(0, 100) <= 8) {
        e.reply('如果感觉太简单了的话，可以对我说“#猜角色困难模式”或者“#猜角色地狱模式”哦！');
      }
      return true;
    }
    if (isGuess) {
      guessRank.record({ gameType: 'genshin', e, score: 0, isCorrect: false });
      roundRecord(guessConfig, e, 0);
    }
  }
  return false;
}
export async function replayAnswer(e, message, cfg, isReply = false) {
  clearTimeout(cfg.timer);
  cfg.playing = false;
  // 本局上报仍在 = 超时无人答对的弃局落账：把作答者以 0 分参与条目上报（服务端计入 parts，参与不丢失）
  // 纯弃局（无人作答）时 results 为空数组，服务端按纯弃局销毁
  const rep = cfg.report;
  if (rep && rep.roundId) {
    const rid = rep.roundId;
    const results = rep.results;
    rep.roundId = '';
    rep.results = [];
    finishRound(rid, results).catch(() => {});
  }
  // 答案图渲染若 reject 也不影响揭晓与状态清理（渲染失败仅少发一张图）
  // 注意：answer 模板返回裸 base64 字符串（题图才是 {base64, coord} 对象），此处不可取 .base64
  let answer = await Promise.resolve(cfg.answer).catch(() => null);
  if (answer) {
    message.push('\n');
    message.push(segment.image(`base64://${answer}`));
  }
  await e.reply(message, isReply);
  cfg.delete();
}
function init() {
  let pluginPath = path.join(_path, 'plugins', pluginName);
  let templatePath = path.join(pluginPath, `resources`, templateName);
  let questionPath = path.join(templatePath, 'question.html');
  let answerPath = path.join(templatePath, 'answer.html');
  if (!fs.existsSync(templatePath)) {
    Data.createDir(_path, `/plugins/${pluginName}/resources/${templateName}`);
  }
  // 每次启动都用最新模板覆盖，避免更新代码后仍用老模板
  fs.writeFileSync(questionPath, getTemplate());
  fs.writeFileSync(answerPath, getTemplate(false));
}
function getTemplate(flag = true) {
  return `
<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>猜头像</title>
  <style>
      *, html, body {padding: 0;margin: 0;}
      .container {overflow: hidden;position: relative;transform-origin: 0 0;}
      .container img {position: absolute;}
      .container .invert {filter: invert(100%);}
      .container .grayscale {filter: grayscale(100%);}
      #answer-wrap {position:absolute;top:0;left:0;width:100%;height:100%;overflow:hidden;}
      #answer-wrap #shade{position:absolute;top:0;left:0;width:100%;height:100%;z-index: 1;display:block;}
      #answer-wrap #mask{position:absolute;z-index: 2;border: 1px solid white;}
  </style>
</head>

<body>
<div class="container" id="container">
  <img id="img" src="{{src}}" alt="头像">
  <div id="answer-wrap" style="display: none;">
    <img id="answer-img" src="{{src}}" alt="头像">
    <svg id="shade" preserveAspectRatio="none"><path id="shade-hole" fill="rgba(0,0,0,0.6)" fill-rule="evenodd"/></svg>
    <div id="mask"></div>
  </div>
</div>
<!-- 裁切校验完成标记，puppeteer 等它出现再截图 -->
<div id="guess-ready" style="display:none;width:1px;height:1px;"></div>
<script>
// 图片大小
const flag = ${flag};
const size = {{size}};
const imgTop = {{imgTop}};
const imgLeft = {{imgLeft}};
const imgWidth = {{imgWidth}};
const imgHeight = {{imgHeight}};
const imgColor = "{{imgColor}}";
const hardMode = {{hardMode}};
const hellMode = {{hellMode}};
const purgatoryMode = {{purgatoryMode}};
const rotate = {{rotate}};
// 裁切框可选范围的上下界（来自 Guess.js 的 minTop/minLeft/limitTop/limitLeft）
const minTop = {{minTop}};
const limitTop = {{limitTop}};
const minLeft = {{minLeft}};
const limitLeft = {{limitLeft}};

// 等图片加载完后，用 canvas 读像素，优先 alpha 校验，失效时用 RGB 方差兜底
// 同步返回裁切框左上角坐标 [lx, ty]，不再用回调异步
function pickCenterOnRole(imgEl) {
  // 裁切框左上角可选范围（保护下界，避免负数）
  const maxTop = Math.max(minTop, imgHeight - size - limitTop);
  const maxLeft = Math.max(minLeft, imgWidth - size - limitLeft);
  let data;
  try {
    const cvs = document.createElement('canvas');
    cvs.width = imgWidth; cvs.height = imgHeight;
    const ctx = cvs.getContext('2d');
    ctx.drawImage(imgEl, 0, 0);
    data = ctx.getImageData(0, 0, imgWidth, imgHeight).data;
  } catch (e) {
    // canvas 读不了，兜底用原坐标
    console.log('[guess-debug] canvas读取失败走兜底, err:', e.message, '坐标:', imgLeft, imgTop);
    return [imgLeft, imgTop];
  }
  // 主逻辑：收集"裁切框中心落在非透明像素上"的候选
  const threshold = 128;
  const candidates = [];
  const half = size >> 1;
  for (let y = minTop; y <= maxTop; y++) {
    const cy = y + half;
    if (cy < 0 || cy >= imgHeight) continue;
    for (let x = minLeft; x <= maxLeft; x++) {
      const cx = x + half;
      if (cx < 0 || cx >= imgWidth) continue;
      const idx = (imgWidth * cy + cx) * 4;
      if (data[idx + 3] > threshold) {
        candidates.push([x, y]);
      }
    }
  }
  // alpha 校验有效（有候选且没占满整张图）→ 从候选里随机选
  const total = (maxTop - minTop + 1) * (maxLeft - minLeft + 1);
  if (candidates.length > 0 && candidates.length < total * 0.8) {
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    console.log('[guess-debug] alpha校验生效, 候选数:', candidates.length, '/', total, '坐标:', pick[0], pick[1]);
    return pick;
  }
  console.log('[guess-debug] alpha校验失效, candidates:', candidates.length, '/', total, '走RGB方差兜底');
  // 兜底：alpha 校验失效（全透明或全非透明如 Splash 插画）→ 用 RGB 方差判断角色区
  const varianceThreshold = 1000;
  const sampleSize = 30;
  const validPicks = [];
  for (let i = 0; i < sampleSize; i++) {
    const x = minLeft + Math.floor(Math.random() * (maxLeft - minLeft + 1));
    const y = minTop + Math.floor(Math.random() * (maxTop - minTop + 1));
    let sumR = 0, sumG = 0, sumB = 0, count = 0;
    for (let py = y; py < y + size && py < imgHeight; py++) {
      for (let px = x; px < x + size && px < imgWidth; px++) {
        const idx = (imgWidth * py + px) * 4;
        sumR += data[idx]; sumG += data[idx + 1]; sumB += data[idx + 2];
        count++;
      }
    }
    if (count === 0) continue;
    const avgR = sumR / count, avgG = sumG / count, avgB = sumB / count;
    let varR = 0, varG = 0, varB = 0;
    for (let py = y; py < y + size && py < imgHeight; py++) {
      for (let px = x; px < x + size && px < imgWidth; px++) {
        const idx = (imgWidth * py + px) * 4;
        varR += (data[idx] - avgR) * (data[idx] - avgR);
        varG += (data[idx + 1] - avgG) * (data[idx + 1] - avgG);
        varB += (data[idx + 2] - avgB) * (data[idx + 2] - avgB);
      }
    }
    if (varR + varG + varB > varianceThreshold) {
      validPicks.push([x, y]);
    }
  }
  if (validPicks.length > 0) {
    const pick = validPicks[Math.floor(Math.random() * validPicks.length)];
    console.log('[guess-debug] RGB方差兜底生效, 有效候选:', validPicks.length, '/', sampleSize, '坐标:', pick[0], pick[1]);
    return pick;
  }
  // 最终兜底：用原 imgTop/imgLeft
  console.log('[guess-debug] RGB方差兜底也失效, 用原坐标:', imgLeft, imgTop);
  return [imgLeft, imgTop];
}

const boxEl = document.getElementById("container");
if (flag) {
  boxEl.style.width = size + 'px';
  boxEl.style.height = size + 'px';
  boxEl.style.transform = 'scale(3)';
} else {
  boxEl.style.width = imgWidth + 'px';
  boxEl.style.height = imgHeight + 'px';
  boxEl.style.transform = 'scale(1.5)';
  document.getElementById('answer-wrap').style.display = 'block';
}
boxEl.style.backgroundColor = imgColor;

let controlEl ;
if (flag) {
  controlEl = document.getElementById('img');
  if (hardMode) {
    controlEl.classList.add('grayscale')
  } else if (hellMode) {
    controlEl.classList.add('invert')
  } else if (purgatoryMode) {
    controlEl.classList.add('invert')
    controlEl.style.transform = 'rotate(' + rotate + 'deg)'
  }
  const imgEl = controlEl;
  // 等图片解码完，同步跑校验，跑完设置标记让 puppeteer 截图
  const readyEl = document.getElementById('guess-ready');
  imgEl.decode().then(() => {
    const [lx, ty] = pickCenterOnRole(imgEl);
    imgEl.style.top = "-" + ty + "px";
    imgEl.style.left = "-" + lx + "px";
    readyEl.style.display = 'block';
  }).catch(() => {
    // 解码失败兜底：用原坐标，并标记完成避免 puppeteer 死等
    imgEl.style.top = "-" + imgTop + "px";
    imgEl.style.left = "-" + imgLeft + "px";
    readyEl.style.display = 'block';
  });
} else {
  // 答案图：container、answer-wrap、底图都用 imgWidth×imgHeight 像素值，尺寸完全一致不露边
  const answerImg = document.getElementById('answer-img');
  answerImg.style.top = '0px';
  answerImg.style.left = '0px';
  answerImg.style.width = imgWidth + 'px';
  answerImg.style.height = imgHeight + 'px';
  answerImg.style.objectFit = 'fill';
  controlEl = document.getElementById('mask');
  controlEl.style.top =  imgTop + "px";
  controlEl.style.left =  imgLeft + "px";
  controlEl.style.width =  size + "px";
  controlEl.style.height =  size + "px";
  // 炼狱模式：题目图 img 旋转后，答案高亮框需以图片中心为原点反向旋转，与题图实际显示区域对齐
  if (purgatoryMode && rotate !== 0) {
    controlEl.style.transformOrigin = (imgWidth / 2 - imgLeft) + "px " + (imgHeight / 2 - imgTop) + "px";
    controlEl.style.transform = 'rotate(' + (-rotate) + 'deg)';
  }
  // 全图暗化层用 SVG evenodd 挖出高亮框（含旋转），不用 box-shadow 大范围扩散（旋转下盖不住容器四角），
  // 也不用 clip-path（元素截图下光栅化不可靠）
  const shadeSvg = document.getElementById('shade');
  shadeSvg.setAttribute('viewBox', '0 0 ' + imgWidth + ' ' + imgHeight);
  const rad = -rotate * Math.PI / 180;
  const cosR = Math.cos(rad), sinR = Math.sin(rad);
  const cx = imgWidth / 2, cy = imgHeight / 2;
  const corners = [[imgLeft, imgTop], [imgLeft + size, imgTop], [imgLeft + size, imgTop + size], [imgLeft, imgTop + size]]
    .map(([x, y]) => {
      const dx = x - cx, dy = y - cy;
      return (cx + dx * cosR - dy * sinR).toFixed(2) + ' ' + (cy + dx * sinR + dy * cosR).toFixed(2);
    });
  document.getElementById('shade-hole').setAttribute('d', 'M0 0 H' + imgWidth + ' V' + imgHeight + ' H0 Z M' + corners.join(' L ') + ' Z');
  // 答案图不校验裁切坐标，但必须等底图 decode 完再标记完成：
  // 大图未解码完就截图，未绘制部分会露出容器背景色（偶发底部空白条）
  const answerReadyEl = document.getElementById('guess-ready');
  answerImg.decode().then(() => {
    answerReadyEl.style.display = 'block';
  }).catch(() => {
    // decode 失败兜底直接标记完成，避免 puppeteer 死等 15 秒
    answerReadyEl.style.display = 'block';
  });
}
</script>
</body>
</html>
  `;
}
export async function guessmusic(e) {
  let guessConfig = getGuessConfig(e)
  if (guessConfig.gameing) {
    e.reply('猜歌名正在进行哦!')
    return true;
  }
  // 从配置的网易云歌单中随机取歌（每次出题实时读取，修改设置立即生效）
  let musicCfg = Cfg.get('sys.musicList')
  let playlists = Array.isArray(musicCfg) && musicCfg.length ? musicCfg : null
  if (!playlists) {
    e.reply('未配置网易云歌单，请先通过 #榴莲设置网易云歌单 配置');
    return true;
  }
  let pid = playlists[Math.floor(Math.random() * playlists.length)]
  // 候选歌单：主接口取整单歌曲，主接口挂掉时备用接口接管，统一走下载校验取歌
  let candidates = []
  // 主接口取歌单全部歌曲（音频下载走音源接口链，官方外链已失效）
  try {
    let listRes = await(await fetch(`https://music.163.com/api/v6/playlist/detail?id=${pid}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })).json()
    let allIds = listRes && listRes.playlist && listRes.playlist.trackIds ? listRes.playlist.trackIds.map(t => t.id) : []
    if (allIds.length) {
      // 批量获取歌单全部歌曲信息
      let c = JSON.stringify(allIds.map(id => ({ id })))
      let detailRes = await(await fetch(`https://music.163.com/api/v3/song/detail?c=${encodeURIComponent(c)}`, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://music.163.com' } })).json()
      let songs = detailRes && detailRes.songs ? detailRes.songs : []
      songs.forEach(track => {
        if (!track || !track.id) return;
        candidates.push({
          id: String(track.id),
          name: track.name,
          artist: (track.ar || []).map(a => a.name).join('/')
        })
      })
    }
  } catch (err) {
    console.error('歌单主接口取歌失败:', err);
  }
  // 主接口不可用时，歌单接口链逐个兜底取歌
  if (!candidates.length) {
    for (let plSrc of MUSIC_PL_SOURCES) {
      try {
        let backupRes = await(await fetch(`${plSrc}${pid}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })).json()
        if (Array.isArray(backupRes) && backupRes.length) {
          backupRes.forEach(track => {
            if (!track || !track.url) return;
            let idMatch = String(track.url).match(/[?&]id=(\d+)/);
            if (!idMatch) return; // 无数字ID无法走音源链，跳过
            candidates.push({ id: idMatch[1], name: track.name, artist: track.artist })
          })
          if (candidates.length) break;
        }
      } catch (err) {
        console.error(`歌单接口取歌失败(${plSrc}):`, err);
      }
    }
  }
  if (!candidates.length) {
    e.reply('获取歌曲失败，请稍后重试');
    return true;
  }
  // 打乱后逐首逐源下载校验，命中第一首可用歌曲即止；会员歌优先完整解析源，实在取不到才落下一源（可能是试听片段）；尝试次数设上限防止连续刷公共接口
  lodash.shuffle(candidates)
  let song = null
  let audioBuf = null
  let attempts = 0
  const MAX_DOWNLOAD_ATTEMPTS = 12
  for (let cand of candidates) {
    // 已命中可用歌曲或达到尝试上限即停止，命中后不再继续刷其余歌曲
    if (song || attempts >= MAX_DOWNLOAD_ATTEMPTS) break;
    for (let src of MUSIC_URL_SOURCES) {
      attempts++;
      let buffer = await downloadAudio(src + cand.id)
      if (buffer) {
        song = cand
        audioBuf = buffer
        break;
      }
      if (attempts >= MAX_DOWNLOAD_ATTEMPTS) break;
    }
  }
  if (!song) {
    e.reply('歌曲音频获取失败（可能是会员独占或已下架），请稍后重试');
    return true;
  }
   console.log("歌名是:"+song.name);
    e.reply( `游戏开始啦,请听语音猜出歌名！\n游戏区分大小写,猜的歌名必须跟答案一样才算你对噢~\n结束游戏指令【投降】`,true);
    // 校验通过的音频落盘发语音
    try {
      const tempPath = path.join(_path, 'temp', `music_${Date.now()}.mp3`);
      const tempDir = path.join(_path, 'temp');
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
      }
      fs.writeFileSync(tempPath, audioBuf);
      e.reply(segment.record(tempPath));
    } catch (error) {
      console.error('上传音频失败:', error);
      e.reply('歌曲音频发送失败，请稍后重试');
      return true;
    }
    setTimeout(() => {
      e.reply(`提示：\n歌手:${song.artist}`);
    }, 2000)//毫秒数
  guessConfig.gameing = true;
  guessConfig.current = song.name;
    guessConfig.timer = setTimeout(() => {
      if (guessConfig.gameing) {
        guessConfig.gameing = false;
        e.reply(`嘿嘿,猜歌名结束啦,很遗憾没有人猜中噢！歌名是【${song.name}】`);
		return true;
      }
    }, 120000)//毫秒数
  return true; //返回true 阻挡消息不再往下
}
export async function musicanswerCheck(e) {
    let guessConfig = getGuessConfig(e);
    let {gameing, current } = guessConfig;
  if (gameing && e.msg == guessConfig.current) {
      e.reply(`猜歌名结束,这也能猜中？\n蒙的吧~~榴莲才不信呢`, true);
      guessConfig.gameing = false;
      clearTimeout(guessConfig.timer)
      return true;
    }
  return false;
}
  export async function EndCheck(e) {
    let guessConfig = getGuessConfig(e);
    let {gameing, current } = guessConfig;
    if(gameing){
         guessConfig.gameing = false
         clearTimeout(guessConfig.timer);
         e.reply(`猜歌名已结束\n歌名是:` + guessConfig.current);
         return true;
    }else{
        e.reply(`猜歌名游戏都没开始,你结束锤子呢？`)
        return true;
    }
  }

export async function starguessAvatar(e) {
  // 星铁猜角色：消息含其他游戏名/前缀时跳过，交给对应游戏处理
  if (/[异环nte鸣潮ww~绝区零%]/.test(e.msg)) return false;
  // 查排名的消息绝不新开一局
  if (/排名/.test(e.msg)) return false;
  let guessConfig = getGuessConfig(e);
  if (guessConfig.playing) {
    e.reply('猜角色游戏正在进行哦');
    return true;
  }
  let hardMode = e.msg.includes('困难');
  let hellMode = e.msg.includes('地狱');
  let purgatoryMode = e.msg.includes('炼狱');
  let normalMode = (!hardMode && !hellMode && !purgatoryMode);
  let helpText;
  if (hardMode) {
    helpText = '%s\n在『困难模式』下，发送的图片将会变成黑白色。';
  } else if (hellMode) {
    helpText = '%s\n在『地狱模式』下，发送的图片将会变成反色。';
  } else if (purgatoryMode) {
    helpText = '%s\n在『炼狱模式』下，发送的图片将会变成反色并随机旋转。';
  } else {
    helpText = '%s';
  }
  helpText = helpText.replace('%s', `即将发送一张『随机角色』的『随机一角』，${GAME_TIME_OUT}秒之后揭晓答案！\n回答格式：#我猜[角色名]`);
  e.reply(helpText);
  let fileNames = [];
  let ffn = (n) => !/(未知)/.test(n);
  // 随机选图目录：logo头像、gacha立绘、splash Splash插画
  let imgPaths = [starlogoPath, stargachaPath, starSplashPath];
  let imgPath = imgPaths[lodash.random(0, imgPaths.length - 1)];
  fs.readdirSync(imgPath).filter(ffn).forEach(n => fileNames.push(n));
  let fileName = fileNames[Math.round(Math.random() * (fileNames.length - 1))];
  // 只去扩展名，保留带点号/数字的角色名（如「银狼LV.999」），查不到再去末尾数字后缀重试
  let roleName = fileName.replace(/\.[^.]+$/, '');
  // 皮肤后缀为固定格式（01/02…09），不影响角色名，先清洗皮肤后缀
  let stripped = roleName.replace(/0\d$/, '');
  if (stripped !== roleName) roleName = stripped;
  // 首位精确匹配 → 别名兜底
  let roleId = findOfficialId(starroleIdData, roleName) || starroleIdToName(roleName);
  // 清空其他游戏残留ID，设置当前游戏类型，避免不同游戏状态混淆
  guessConfig.roleId = '';
  guessConfig.zzzroleId = '';
  guessConfig.gameType = 'star';
  guessConfig.playing = true;
  guessConfig.starroleId = roleId;
  // 对局上报登记（异步不阻塞出图），结算时上报本局结果
  // 独立上报对象：对局被快速重开替换后，旧局迟到回填只回收旧局，不串扰新局
  const report = { roundId: '', results: [] };
  guessConfig.report = report;
  guessConfig.difficulty = difficultyLevel(hardMode, hellMode, purgatoryMode);
  startRound(e, 'star', difficultyName(guessConfig.difficulty)).then(id => {
    report.roundId = id;
    // 回填时本局已结束（竞态窗口内答对/超时/出图失败）或已被新对局替换：立即补结算或弃局，防止悬挂与串局
    if (id && (guessConfig.report !== report || !guessConfig.playing)) {
      const results = report.results;
      report.roundId = '';
      report.results = [];
      finishRound(id, results).catch(() => {});
    }
  }).catch(() => {});
  console.group('猜角色');
  console.log('ID:', roleId);
  console.log('角色:', roleName);
  console.groupEnd();
  let imgSrc = path.join(imgPath, fileName);
  let minTop = 0, limitTop = 0, minLeft = 0, limitLeft = 0;
  if (imgPath === stargachaPath) {
    minTop = 50;
  } else {
    minLeft = 30;
    limitLeft = 30;
  }
  let imgSize = sizeOf(imgSrc);
  // 裁切框按图片短边比例动态计算：普通最大、困难次之、地狱炼狱更小，并限制上下限避免太小或几乎全图
  let shortSide = Math.min(imgSize.width, imgSize.height);
  let sizeRatio;
  if (hardMode) sizeRatio = lodash.random(0.20, 0.30);
  else if (hellMode) sizeRatio = lodash.random(0.16, 0.26);
  else if (purgatoryMode) sizeRatio = lodash.random(0.14, 0.24);
  else sizeRatio = lodash.random(0.25, 0.35);
  let size = Math.round(shortSide * sizeRatio);
  size = Math.max(30, Math.min(200, size));
  let imgTop = lodash.random(minTop, Math.max(minTop, imgSize.height - size - limitTop));
  let imgLeft = lodash.random(minLeft, Math.max(minLeft, imgSize.width - size - limitLeft));
  let imgColor = colors[lodash.random(0, colors.length - 1)];
  let props = {
    src: `file:///${imgSrc}`,
    size, imgTop, imgLeft, imgColor,
    imgWidth: imgSize.width,
    imgHeight: imgSize.height,
    hardMode, hellMode, normalMode, purgatoryMode,
    rotate: purgatoryMode ? lodash.random(-180, 180) : 0,
    minTop, limitTop, minLeft, limitLeft
  };
  let base64 = null;
  let promise = guessRender('question', props);
  setTimeout(async () => {
    // 渲染 promise 若 reject（模板读取等异常）也走失败分支，防止回调炸掉后 playing 卡死锁群
    const result = await promise.catch(() => null);
    base64 = result ? result.base64 : null;
    if (base64) {
      // 题图校验后的裁切坐标写回 props，答案图高亮框与题图实际位置对齐
      if (result.coord) {
        props.imgTop = result.coord.ty;
        props.imgLeft = result.coord.lx;
      }
      e.reply(segment.image(`base64://${base64}`));
      guessConfig.normalMode = normalMode;
      guessConfig.answer = guessRender('answer', props);
      guessConfig.timer = setTimeout(() => {
        if (guessConfig.playing) {
          replayAnswer(e, ['很遗憾，还没有人答对哦，正确答案是：' + (starroleIdToName(String(roleId), true) || roleName) + '\n(名称不对或缺角色？欢迎 PR 贡献别名/新增角色~)\n[猜角色贡献指南]https://gitee.com/huifeidemangguomao/liulian-plugin/blob/master/docs/%E7%8C%9C%E8%A7%92%E8%89%B2%E8%B4%A1%E7%8C%AE%E6%8C%87%E5%8D%97.md'], guessConfig);
        }
      }, GAME_TIME_OUT * 1000);
    } else {
      guessConfig.playing = false;
      // 出图失败：立即回收本局对局，防止孤儿对局留到下次开局才补报
      const rep = guessConfig.report;
      if (rep && rep.roundId) {
        const rid = rep.roundId;
        const results = rep.results;
        rep.roundId = '';
        rep.results = [];
        finishRound(rid, results).catch(() => {});
      }
      e.reply('呜~ 图片生成失败了… 请稍后重试 〒▽〒');
    }
  }, 1500);
  return true;
}
export async function starguessAvatarCheck(e) {
  let guessConfig = getGuessConfig(e);
  let {playing, starroleId, normalMode, gameType} = guessConfig;
  // 只处理星铁猜角色，避免与其他游戏状态混淆
  if (playing && gameType === 'star' && starroleId && e.msg) {
    let guessed = e.msg.replace(/^#?我猜/, '');
    let isGuess = guessed !== e.msg; // 带"我猜"前缀=明确答题，未命中也计参与
    let answer = guessed.trim();
    let score = judgeAnswer(starroleIdData[starroleId], answer, guessConfig.difficulty || 0);
    if (score > 0) {
      guessRank.record({ gameType: 'star', e, score, isCorrect: true });
      roundRecord(guessConfig, e, score);
      roundFinish(guessConfig);
      await replayAnswer(e, ['恭喜你答对了！'], guessConfig, true);
      if (normalMode && lodash.random(0, 100) <= 8) {
        e.reply('如果感觉太简单了的话，可以对我说“#星铁猜角色困难模式”或者“#星铁猜角色地狱模式”哦！');
      }
      return true;
    }
    if (isGuess) {
      guessRank.record({ gameType: 'star', e, score: 0, isCorrect: false });
      roundRecord(guessConfig, e, 0);
    }
      }
      return false;
    }
    
    
    export async function zzzguessAvatar(e) {
  // 绝区零猜角色：消息含其他游戏名/前缀时跳过，交给对应游戏处理
  if (/[异环nte鸣潮ww~星铁]/.test(e.msg)) return false;
  // 查排名的消息绝不新开一局
  if (/排名/.test(e.msg)) return false;
  let guessConfig = getGuessConfig(e);
  if (guessConfig.playing) {
    e.reply('猜角色游戏正在进行哦');
    return true;
  }
  let hardMode = e.msg.includes('困难');
  let hellMode = e.msg.includes('地狱');
  let purgatoryMode = e.msg.includes('炼狱');
  let normalMode = (!hardMode && !hellMode && !purgatoryMode);
  let helpText;
  if (hardMode) {
    helpText = '%s\n在『困难模式』下，发送的图片将会变成黑白色。';
  } else if (hellMode) {
    helpText = '%s\n在『地狱模式』下，发送的图片将会变成反色。';
  } else if (purgatoryMode) {
    helpText = '%s\n在『炼狱模式』下，发送的图片将会变成反色并随机旋转。';
  } else {
    helpText = '%s';
  }
  helpText = helpText.replace('%s', `即将发送一张『随机角色』的『随机一角』，${GAME_TIME_OUT}秒之后揭晓答案！\n回答格式：#我猜[角色名]`);
  e.reply(helpText);
  let fileNames = [];
  let ffn = (n) => !/(未知)/.test(n);
  let imgPath = lodash.random(0, 100) <= 30 ? zzzlogoPath : zzzgachaPath;
  fs.readdirSync(imgPath).filter(ffn).forEach(n => fileNames.push(n));
  let fileName = fileNames[Math.round(Math.random() * (fileNames.length - 1))];
  // 绝区零角色名本身可能带数字（如「11号」「零号·安比」），不能删数字
  // 只去扩展名，查不到再去末尾数字后缀重试（如「简01」→「简」）
  let roleName = fileName.replace(/\.[^.]+$/, '');
  // 皮肤后缀为固定格式（01/02…09），不影响角色名，先清洗皮肤后缀
  let stripped = roleName.replace(/0\d$/, '');
  if (stripped !== roleName) roleName = stripped;
  // 首位精确匹配 → 别名兜底
  let roleId = findOfficialId(zzzroleIdData, roleName) || zzzroleIdToName(roleName);
  guessConfig.playing = true;
  // 清空其他游戏残留ID，设置当前游戏类型，避免不同游戏状态混淆
  guessConfig.roleId = '';
  guessConfig.starroleId = '';
  guessConfig.gameType = 'zzz';
  guessConfig.zzzroleId = roleId;
  // 对局上报登记（异步不阻塞出图），结算时上报本局结果
  // 独立上报对象：对局被快速重开替换后，旧局迟到回填只回收旧局，不串扰新局
  const report = { roundId: '', results: [] };
  guessConfig.report = report;
  guessConfig.difficulty = difficultyLevel(hardMode, hellMode, purgatoryMode);
  startRound(e, 'zzz', difficultyName(guessConfig.difficulty)).then(id => {
    report.roundId = id;
    // 回填时本局已结束（竞态窗口内答对/超时/出图失败）或已被新对局替换：立即补结算或弃局，防止悬挂与串局
    if (id && (guessConfig.report !== report || !guessConfig.playing)) {
      const results = report.results;
      report.roundId = '';
      report.results = [];
      finishRound(id, results).catch(() => {});
    }
  }).catch(() => {});
  console.group('猜角色');
  console.log('ID:', roleId);
  console.log('角色:', roleName);
  console.groupEnd();
  let imgSrc = path.join(imgPath, fileName);
  let minTop = 0, limitTop = 0, minLeft = 0, limitLeft = 0;
  if (imgPath === zzzgachaPath) {
    minTop = 50;
  } else {
    minLeft = 30;
    limitLeft = 30;
  }
  let imgSize = sizeOf(imgSrc);
  // 裁切框按图片短边比例动态计算：普通最大、困难次之、地狱炼狱更小，并限制上下限避免太小或几乎全图
  let shortSide = Math.min(imgSize.width, imgSize.height);
  let sizeRatio;
  if (hardMode) sizeRatio = lodash.random(0.20, 0.30);
  else if (hellMode) sizeRatio = lodash.random(0.16, 0.26);
  else if (purgatoryMode) sizeRatio = lodash.random(0.14, 0.24);
  else sizeRatio = lodash.random(0.25, 0.35);
  let size = Math.round(shortSide * sizeRatio);
  size = Math.max(30, Math.min(200, size));
  let imgTop = lodash.random(minTop, Math.max(minTop, imgSize.height - size - limitTop));
  let imgLeft = lodash.random(minLeft, Math.max(minLeft, imgSize.width - size - limitLeft));
  let imgColor = colors[lodash.random(0, colors.length - 1)];
  let props = {
    src: `file:///${imgSrc}`,
    size, imgTop, imgLeft, imgColor,
    imgWidth: imgSize.width,
    imgHeight: imgSize.height,
    hardMode, hellMode, normalMode, purgatoryMode,
    rotate: purgatoryMode ? lodash.random(-180, 180) : 0,
    minTop, limitTop, minLeft, limitLeft
  };
  let base64 = null;
  let promise = guessRender('question', props);
  setTimeout(async () => {
    // 渲染 promise 若 reject（模板读取等异常）也走失败分支，防止回调炸掉后 playing 卡死锁群
    const result = await promise.catch(() => null);
    base64 = result ? result.base64 : null;
    if (base64) {
      // 题图校验后的裁切坐标写回 props，答案图高亮框与题图实际位置对齐
      if (result.coord) {
        props.imgTop = result.coord.ty;
        props.imgLeft = result.coord.lx;
      }
      e.reply(segment.image(`base64://${base64}`));
      guessConfig.normalMode = normalMode;
      guessConfig.answer = guessRender('answer', props);
      guessConfig.timer = setTimeout(() => {
        if (guessConfig.playing) {
          replayAnswer(e, ['很遗憾，还没有人答对哦，正确答案是：' + (zzzroleIdToName(String(roleId), true) || roleName) + '\n(名称不对或缺角色？欢迎 PR 贡献别名/新增角色~)\n[猜角色贡献指南]https://gitee.com/huifeidemangguomao/liulian-plugin/blob/master/docs/%E7%8C%9C%E8%A7%92%E8%89%B2%E8%B4%A1%E7%8C%AE%E6%8C%87%E5%8D%97.md'], guessConfig);
        }
      }, GAME_TIME_OUT * 1000);
    } else {
      guessConfig.playing = false;
      // 出图失败：立即回收本局对局，防止孤儿对局留到下次开局才补报
      const rep = guessConfig.report;
      if (rep && rep.roundId) {
        const rid = rep.roundId;
        const results = rep.results;
        rep.roundId = '';
        rep.results = [];
        finishRound(rid, results).catch(() => {});
      }
      e.reply('呜~ 图片生成失败了… 请稍后重试 〒▽〒');
    }
  }, 1500);
  return true;
}
export async function zzzguessAvatarCheck(e) {
  let guessConfig = getGuessConfig(e);
  let {playing, zzzroleId, normalMode, gameType} = guessConfig;
  // 只处理绝区零猜角色，避免与其他游戏状态混淆
  if (playing && gameType === 'zzz' && zzzroleId && e.msg) {
    let guessed = e.msg.replace(/^#?我猜/, '');
    let isGuess = guessed !== e.msg; // 带"我猜"前缀=明确答题，未命中也计参与
    let answer = guessed.trim();
    let score = judgeAnswer(zzzroleIdData[zzzroleId], answer, guessConfig.difficulty || 0);
    if (score > 0) {
      guessRank.record({ gameType: 'zzz', e, score, isCorrect: true });
      roundRecord(guessConfig, e, score);
      roundFinish(guessConfig);
      await replayAnswer(e, ['恭喜你答对了！'], guessConfig, true);
      if (normalMode && lodash.random(0, 100) <= 8) {
        e.reply('如果感觉太简单了的话，可以对我说“#绝区零猜角色困难模式”或者“#绝区零猜角色地狱模式”哦！');
      }
      return true;
    }
    if (isGuess) {
      guessRank.record({ gameType: 'zzz', e, score: 0, isCorrect: false });
      roundRecord(guessConfig, e, 0);
    }
  }
  return false;
}

export async function wwguessAvatar(e) {
  // 鸣潮猜角色：消息含其他游戏名/前缀时跳过，交给对应游戏处理
  if (/[异环nte绝区零%Zz星铁]/.test(e.msg)) return false;
  // 查排名的消息绝不新开一局
  if (/排名/.test(e.msg)) return false;
  let guessConfig = getGuessConfig(e);
  if (guessConfig.playing) {
    e.reply('猜角色游戏正在进行哦');
    return true;
  }
  let hardMode = e.msg.includes('困难');
  let hellMode = e.msg.includes('地狱');
  let purgatoryMode = e.msg.includes('炼狱');
  let normalMode = (!hardMode && !hellMode && !purgatoryMode);
  let helpText;
  if (hardMode) {
    helpText = '%s\n在『困难模式』下，发送的图片将会变成黑白色。';
  } else if (hellMode) {
    helpText = '%s\n在『地狱模式』下，发送的图片将会变成反色。';
  } else if (purgatoryMode) {
    helpText = '%s\n在『炼狱模式』下，发送的图片将会变成反色并随机旋转。';
  } else {
    helpText = '%s';
  }
  helpText = helpText.replace('%s', `即将发送一张『随机角色』的『随机一角』，${GAME_TIME_OUT}秒之后揭晓答案！\n回答格式：~我猜[角色名]`);
  e.reply(helpText);
  let fileNames = [];
  let ffn = (n) => !/(未知)/.test(n);
  // 随机选图目录：头像、抽卡图、立绘
  let imgPaths = [wwlogoPath, wwgachaPath, wwSplashPath];
  let imgPath = imgPaths[lodash.random(0, imgPaths.length - 1)];
  fs.readdirSync(imgPath).filter(ffn).forEach(n => fileNames.push(n));
  let fileName = fileNames[Math.round(Math.random() * (fileNames.length - 1))];
  // 鸣潮角色名可能带数字（如「漂泊者·湮灭」），不能删数字
  // 只去扩展名，查不到再去末尾数字后缀重试（如「椿01」→「椿」）
  let roleName = fileName.replace(/\.[^.]+$/, '');
  // 皮肤后缀为固定格式（01/02…09），不影响角色名，先清洗皮肤后缀
  let stripped = roleName.replace(/0\d$/, '');
  if (stripped !== roleName) roleName = stripped;
  // 首位精确匹配 → 别名兜底
  let roleId = findOfficialId(wwroleIdData, roleName) || wwroleIdToName(roleName);
  guessConfig.playing = true;
  // 清空其他游戏残留ID，设置当前游戏类型，避免不同游戏状态混淆
  guessConfig.roleId = '';
  guessConfig.starroleId = '';
  guessConfig.zzzroleId = '';
  guessConfig.nteroleId = '';
  guessConfig.gameType = 'ww';
  guessConfig.wwroleId = roleId;
  // 对局上报登记（异步不阻塞出图），结算时上报本局结果
  // 独立上报对象：对局被快速重开替换后，旧局迟到回填只回收旧局，不串扰新局
  const report = { roundId: '', results: [] };
  guessConfig.report = report;
  guessConfig.difficulty = difficultyLevel(hardMode, hellMode, purgatoryMode);
  startRound(e, 'ww', difficultyName(guessConfig.difficulty)).then(id => {
    report.roundId = id;
    // 回填时本局已结束（竞态窗口内答对/超时/出图失败）或已被新对局替换：立即补结算或弃局，防止悬挂与串局
    if (id && (guessConfig.report !== report || !guessConfig.playing)) {
      const results = report.results;
      report.roundId = '';
      report.results = [];
      finishRound(id, results).catch(() => {});
    }
  }).catch(() => {});
  console.group('猜角色');
  console.log('ID:', roleId);
  console.log('角色:', roleName);
  console.groupEnd();
  let imgSrc = path.join(imgPath, fileName);
  let minTop = 0, limitTop = 0, minLeft = 0, limitLeft = 0;
  if (imgPath === wwgachaPath) {
    minTop = 50;
  } else {
    minLeft = 30;
    limitLeft = 30;
  }
  let imgSize = sizeOf(imgSrc);
  // 裁切框按图片短边比例动态计算：普通最大、困难次之、地狱炼狱更小，并限制上下限避免太小或几乎全图
  let shortSide = Math.min(imgSize.width, imgSize.height);
  let sizeRatio;
  if (hardMode) sizeRatio = lodash.random(0.20, 0.30);
  else if (hellMode) sizeRatio = lodash.random(0.16, 0.26);
  else if (purgatoryMode) sizeRatio = lodash.random(0.14, 0.24);
  else sizeRatio = lodash.random(0.25, 0.35);
  let size = Math.round(shortSide * sizeRatio);
  size = Math.max(30, Math.min(200, size));
  let imgTop = lodash.random(minTop, Math.max(minTop, imgSize.height - size - limitTop));
  let imgLeft = lodash.random(minLeft, Math.max(minLeft, imgSize.width - size - limitLeft));
  let imgColor = colors[lodash.random(0, colors.length - 1)];
  let props = {
    src: `file:///${imgSrc}`,
    size, imgTop, imgLeft, imgColor,
    imgWidth: imgSize.width,
    imgHeight: imgSize.height,
    hardMode, hellMode, normalMode, purgatoryMode,
    rotate: purgatoryMode ? lodash.random(-180, 180) : 0,
    minTop, limitTop, minLeft, limitLeft
  };
  let base64 = null;
  let promise = guessRender('question', props);
  setTimeout(async () => {
    // 渲染 promise 若 reject（模板读取等异常）也走失败分支，防止回调炸掉后 playing 卡死锁群
    const result = await promise.catch(() => null);
    base64 = result ? result.base64 : null;
    if (base64) {
      // 题图校验后的裁切坐标写回 props，答案图高亮框与题图实际位置对齐
      if (result.coord) {
        props.imgTop = result.coord.ty;
        props.imgLeft = result.coord.lx;
      }
      e.reply(segment.image(`base64://${base64}`));
      guessConfig.normalMode = normalMode;
      guessConfig.answer = guessRender('answer', props);
      guessConfig.timer = setTimeout(() => {
        if (guessConfig.playing) {
          replayAnswer(e, ['很遗憾，还没有人答对哦，正确答案是：' + (wwroleIdToName(String(roleId), true) || roleName) + '\n(名称不对或缺角色？欢迎 PR 贡献别名/新增角色~)\n[猜角色贡献指南]https://gitee.com/huifeidemangguomao/liulian-plugin/blob/master/docs/%E7%8C%9C%E8%A7%92%E8%89%B2%E8%B4%A1%E7%8C%AE%E6%8C%87%E5%8D%97.md'], guessConfig);
        }
      }, GAME_TIME_OUT * 1000);
    } else {
      guessConfig.playing = false;
      // 出图失败：立即回收本局对局，防止孤儿对局留到下次开局才补报
      const rep = guessConfig.report;
      if (rep && rep.roundId) {
        const rid = rep.roundId;
        const results = rep.results;
        rep.roundId = '';
        rep.results = [];
        finishRound(rid, results).catch(() => {});
      }
      e.reply('呜~ 图片生成失败了… 请稍后重试 〒▽〒');
    }
  }, 1500);
  return true;
}

export async function wwguessAvatarCheck(e) {
  let guessConfig = getGuessConfig(e);
  let {playing, wwroleId, normalMode, gameType} = guessConfig;
  // 只处理鸣潮猜角色，避免与其他游戏状态混淆
  if (playing && gameType === 'ww' && wwroleId && e.msg) {
    let guessed = e.msg.replace(/^[~#]?我猜/, '');
    let isGuess = guessed !== e.msg; // 带"我猜"前缀=明确答题，未命中也计参与
    let answer = guessed.trim();
    let score = judgeAnswer(wwroleIdData[wwroleId], answer, guessConfig.difficulty || 0);
    if (score > 0) {
      guessRank.record({ gameType: 'ww', e, score, isCorrect: true });
      roundRecord(guessConfig, e, score);
      roundFinish(guessConfig);
      await replayAnswer(e, ['恭喜你答对了！'], guessConfig, true);
      if (normalMode && lodash.random(0, 100) <= 8) {
        e.reply('如果感觉太简单了的话，可以对我说“~猜角色困难模式”或者“~猜角色地狱模式”哦！');
      }
      return true;
    }
    if (isGuess) {
      guessRank.record({ gameType: 'ww', e, score: 0, isCorrect: false });
      roundRecord(guessConfig, e, 0);
    }
  }
  return false;
}

export async function nteguessAvatar(e) {
  // 异环猜角色：消息含其他游戏名/前缀时跳过，交给对应游戏处理
  if (/[鸣潮ww~绝区零%Zz星铁]/.test(e.msg)) return false;
  // 查排名的消息绝不新开一局
  if (/排名/.test(e.msg)) return false;
  let guessConfig = getGuessConfig(e);
  if (guessConfig.playing) {
    e.reply('猜角色游戏正在进行哦');
    return true;
  }
  let hardMode = e.msg.includes('困难');
  let hellMode = e.msg.includes('地狱');
  let purgatoryMode = e.msg.includes('炼狱');
  let normalMode = (!hardMode && !hellMode && !purgatoryMode);
  let helpText;
  if (hardMode) {
    helpText = '%s\n在『困难模式』下，发送的图片将会变成黑白色。';
  } else if (hellMode) {
    helpText = '%s\n在『地狱模式』下，发送的图片将会变成反色。';
  } else if (purgatoryMode) {
    helpText = '%s\n在『炼狱模式』下，发送的图片将会变成反色并随机旋转。';
  } else {
    helpText = '%s';
  }
  helpText = helpText.replace('%s', `即将发送一张『随机角色』的『随机一角』，${GAME_TIME_OUT}秒之后揭晓答案！\n回答格式：#我猜[角色名]`);
  e.reply(helpText);
  let fileNames = [];
  let ffn = (n) => !/(未知)/.test(n);
  // 异环只有立绘目录
  let imgPath = nteSplashPath;
  fs.readdirSync(imgPath).filter(ffn).forEach(n => fileNames.push(n));
  let fileName = fileNames[Math.round(Math.random() * (fileNames.length - 1))];
  // 异环角色名可能带数字（如「11号」），不能删数字
  // 只去扩展名，查不到再去末尾数字后缀重试（如「零01」→「零」）
  let roleName = fileName.replace(/\.[^.]+$/, '');
  // 皮肤后缀为固定格式（01/02…09），不影响角色名，先清洗皮肤后缀
  let stripped = roleName.replace(/0\d$/, '');
  if (stripped !== roleName) roleName = stripped;
  // 首位精确匹配 → 别名兜底
  let roleId = findOfficialId(nteroleIdData, roleName) || nteroleIdToName(roleName);
  guessConfig.playing = true;
  // 清空其他游戏残留ID，设置当前游戏类型，避免不同游戏状态混淆
  guessConfig.roleId = '';
  guessConfig.starroleId = '';
  guessConfig.zzzroleId = '';
  guessConfig.wwroleId = '';
  guessConfig.gameType = 'nte';
  guessConfig.nteroleId = roleId;
  // 对局上报登记（异步不阻塞出图），结算时上报本局结果
  // 独立上报对象：对局被快速重开替换后，旧局迟到回填只回收旧局，不串扰新局
  const report = { roundId: '', results: [] };
  guessConfig.report = report;
  guessConfig.difficulty = difficultyLevel(hardMode, hellMode, purgatoryMode);
  startRound(e, 'nte', difficultyName(guessConfig.difficulty)).then(id => {
    report.roundId = id;
    // 回填时本局已结束（竞态窗口内答对/超时/出图失败）或已被新对局替换：立即补结算或弃局，防止悬挂与串局
    if (id && (guessConfig.report !== report || !guessConfig.playing)) {
      const results = report.results;
      report.roundId = '';
      report.results = [];
      finishRound(id, results).catch(() => {});
    }
  }).catch(() => {});
  console.group('猜角色');
  console.log('ID:', roleId);
  console.log('角色:', roleName);
  console.groupEnd();
  let imgSrc = path.join(imgPath, fileName);
  let minTop = 0, limitTop = 0, minLeft = 0, limitLeft = 0;
  minLeft = 30;
  limitLeft = 30;
  let imgSize = sizeOf(imgSrc);
  // 裁切框按图片短边比例动态计算：普通最大、困难次之、地狱炼狱更小，并限制上下限避免太小或几乎全图
  let shortSide = Math.min(imgSize.width, imgSize.height);
  let sizeRatio;
  if (hardMode) sizeRatio = lodash.random(0.20, 0.30);
  else if (hellMode) sizeRatio = lodash.random(0.16, 0.26);
  else if (purgatoryMode) sizeRatio = lodash.random(0.14, 0.24);
  else sizeRatio = lodash.random(0.25, 0.35);
  let size = Math.round(shortSide * sizeRatio);
  size = Math.max(30, Math.min(200, size));
  let imgTop = lodash.random(minTop, Math.max(minTop, imgSize.height - size - limitTop));
  let imgLeft = lodash.random(minLeft, Math.max(minLeft, imgSize.width - size - limitLeft));
  let imgColor = colors[lodash.random(0, colors.length - 1)];
  let props = {
    src: `file:///${imgSrc}`,
    size, imgTop, imgLeft, imgColor,
    imgWidth: imgSize.width,
    imgHeight: imgSize.height,
    hardMode, hellMode, normalMode, purgatoryMode,
    rotate: purgatoryMode ? lodash.random(-180, 180) : 0,
    minTop, limitTop, minLeft, limitLeft
  };
  let base64 = null;
  let promise = guessRender('question', props);
  setTimeout(async () => {
    // 渲染 promise 若 reject（模板读取等异常）也走失败分支，防止回调炸掉后 playing 卡死锁群
    const result = await promise.catch(() => null);
    base64 = result ? result.base64 : null;
    if (base64) {
      // 题图校验后的裁切坐标写回 props，答案图高亮框与题图实际位置对齐
      if (result.coord) {
        props.imgTop = result.coord.ty;
        props.imgLeft = result.coord.lx;
      }
      e.reply(segment.image(`base64://${base64}`));
      guessConfig.normalMode = normalMode;
      guessConfig.answer = guessRender('answer', props);
      guessConfig.timer = setTimeout(() => {
        if (guessConfig.playing) {
          replayAnswer(e, ['很遗憾，还没有人答对哦，正确答案是：' + (nteroleIdToName(String(roleId), true) || roleName) + '\n(名称不对或缺角色？欢迎 PR 贡献别名/新增角色~)\n[猜角色贡献指南]https://gitee.com/huifeidemangguomao/liulian-plugin/blob/master/docs/%E7%8C%9C%E8%A7%92%E8%89%B2%E8%B4%A1%E7%8C%AE%E6%8C%87%E5%8D%97.md'], guessConfig);
        }
      }, GAME_TIME_OUT * 1000);
    } else {
      guessConfig.playing = false;
      // 出图失败：立即回收本局对局，防止孤儿对局留到下次开局才补报
      const rep = guessConfig.report;
      if (rep && rep.roundId) {
        const rid = rep.roundId;
        const results = rep.results;
        rep.roundId = '';
        rep.results = [];
        finishRound(rid, results).catch(() => {});
      }
      e.reply('呜~ 图片生成失败了… 请稍后重试 〒▽〒');
    }
  }, 1500);
  return true;
}

export async function nteguessAvatarCheck(e) {
  let guessConfig = getGuessConfig(e);
  let {playing, nteroleId, normalMode, gameType} = guessConfig;
  // 只处理异环猜角色，避免与其他游戏状态混淆
  if (playing && gameType === 'nte' && nteroleId && e.msg) {
    let guessed = e.msg.replace(/^#?我猜/, '');
    let isGuess = guessed !== e.msg; // 带"我猜"前缀=明确答题，未命中也计参与
    let answer = guessed.trim();
    let score = judgeAnswer(nteroleIdData[nteroleId], answer, guessConfig.difficulty || 0);
    if (score > 0) {
      guessRank.record({ gameType: 'nte', e, score, isCorrect: true });
      roundRecord(guessConfig, e, score);
      roundFinish(guessConfig);
      await replayAnswer(e, ['恭喜你答对了！'], guessConfig, true);
      if (normalMode && lodash.random(0, 100) <= 8) {
        e.reply('如果感觉太简单了的话，可以对我说“#异环猜角色困难模式”或者“#异环猜角色地狱模式”哦！');
      }
      return true;
    }
    if (isGuess) {
      guessRank.record({ gameType: 'nte', e, score: 0, isCorrect: false });
      roundRecord(guessConfig, e, 0);
    }
  }
  return false;
}
// 谜语游戏状态管理
const miyuGames = new Map();

export async function miyu(e) {
  // 检查是否有正在进行的游戏
  if (miyuGames.has(e.group_id)) {
    e.reply('猜谜语游戏正在进行中，请先回答当前的谜语！');
    return true;
  }
  
  const cfg = config.getconfig('liulian', 'token', 'config');
  const apikeys = cfg.apikeys;
  const apikey = apikeys.miyu_apikey || '';
  
  let url = `https://api.oick.cn/api/miyu?apikey=${apikey}`;
  let response = await fetch(url);
  let res = await response.json();
  
  if (!res || !res.topic || !res.answer) {
    e.reply('获取谜语失败，请稍后重试');
    return true;
  }
  
  const gameTime = 30; // 游戏时长30秒
  
  // 显示谜语
  let msg = `🧩 猜谜语游戏开始！
  
${res.topic}

提示：${res.tip}

${gameTime}秒后公布答案！
回答格式：#谜底[答案]`;
  e.reply(msg);
  
  // 保存游戏状态
  miyuGames.set(e.group_id, {
    answer: res.answer,
    timer: null
  });
  
  // 设置超时公布答案
  const gameTimer = setTimeout(() => {
    if (miyuGames.has(e.group_id)) {
      const game = miyuGames.get(e.group_id);
      e.reply(`⏰ 时间到！正确答案是：${game.answer}`);
      miyuGames.delete(e.group_id);
    }
  }, gameTime * 1000);
  
  // 保存定时器
  const game = miyuGames.get(e.group_id);
  game.timer = gameTimer;
  
  return true;
}

export async function miyuCheck(e) {
  // 检查是否有正在进行的游戏
  if (!miyuGames.has(e.group_id)) {
    return false;
  }
  
  const game = miyuGames.get(e.group_id);
  const userAnswer = e.msg.replace(/^#?谜底/, '').trim();
  
  if (userAnswer === game.answer) {
    // 回答正确
    clearTimeout(game.timer);
    e.reply(`🎉 恭喜你答对了！正确答案就是：${game.answer}`);
    miyuGames.delete(e.group_id);
    return true;
  }

  return false;
}

// ============ 猜角色排名查询 ============
const RANK_GAME_NAMES = { genshin: '原神', star: '星穹铁道', zzz: '绝区零', ww: '鸣潮', nte: '异环', total: '综合' };
const RANK_PERIOD_NAMES = { day: '日榜', week: '周榜', month: '月榜', year: '年榜' };

// 实时取用户昵称：群名片优先，其次各Bot的群成员/好友缓存，取不到用QQ号兜底
// 实时取群名：各Bot的群列表缓存优先，取不到用群号兜底
function getGroupName(e, groupId) {
  const gid = String(groupId);
  try {
    const bots = liulianSafe.clients.filter(b => b && (b.gl || b.fl));
    for (const bot of bots) {
      const g = bot.gl?.get?.(gid);
      if (g && (g.group_name || g.groupName)) return g.group_name || g.groupName;
    }
  } catch {}
  return `群${gid}`;
}

// 实时取用户昵称：群名片优先，其次群成员列表，取不到用QQ号兜底
async function getRankName(e, userId) {
  const uid = String(userId);
  try {
    if (e.group && e.group.pickMember) {
      const mem = e.group.pickMember(uid);
      const name = mem?.card || mem?.nickname || mem?.info?.card || mem?.info?.nickname;
      if (name) return name;
    }
  } catch {}
  try {
    if (e.group && e.group.getMemberMap) {
      const mmap = await e.group.getMemberMap();
      const mem = mmap?.get?.(uid);
      if (mem && (mem.card || mem.nickname)) return mem.card || mem.nickname;
    }
  } catch {}
  try {
    const bots = liulianSafe.clients.filter(b => b && (b.fl || b.gml));
    for (const bot of bots) {
      const f = bot.fl?.get?.(uid);
      if (f?.nickname) return f.nickname;
      if (bot.gml) {
        for (const members of bot.gml.values()) {
          const info = members?.get?.(uid);
          if (info && (info.card || info.nickname)) return info.card || info.nickname;
        }
      }
    }
  } catch {}
  return uid;
}

// ============ 总排名接口钩子 ============
// 后端就绪后在此配置接口地址与密钥，请求时带密钥做验证，按返回错误码给出对应提示
// 兼容取答对数字段（不同后端版本字段名可能不同）
function pickWins(r) {
  return r.wins ?? r.winCount ?? r.answerCount ?? r.correct ?? 0;
}

export async function guessRankCmd(e, { render }) {
  // 关键词可能出现在"排名"前后（如 星铁猜角色排名 / 猜角色星铁全服周排名），全量交给解析器
  // 注意不能预删"排名"二字，否则"群聊排名/总排名"这类自带"排名"的范围词会被破坏
  const rest = e.msg.replace(/^[#*~%]+/, '');
  // 是否已组合多类参数（用于提示语跳过"参数组合"教学：已组合的不教，裸命令/单维度才教）
  const hasGame = /原神|星铁|星穹|绝区零|鸣潮|异环|综合|总分|总榜|总计|genshin|star|zzz|ww|nte|hsr/i.test(rest);
  const hasScope = /群聊|全服|全域|全区|全平台|总排名/.test(rest);
  const hasPeriod = /周|月|年/.test(rest);
  const hasTop = /(?:top|前)\s*\d{1,2}/i.test(rest);
  const hasArg = [hasGame, hasScope, hasPeriod, hasTop].filter(Boolean).length >= 2;
  const parsed = parseRankArgs(rest);
  let { game, scope, period, topN } = parsed;
  // 前缀游戏约定（与各猜角色入口一致）：*=星铁、~=鸣潮、%=绝区零
  const prefixRet = e.msg.match(/^[#]*([*~%])/);
  if (prefixRet && game === 'all') {
    game = { '*': 'star', '~': 'ww', '%': 'zzz' }[prefixRet[1]];
  }

  // 会员验证只管总排名（bot 自身会员），本地群/全服排名不设门槛
  const myId = String(e.user_id);
  // 接口只认五个游戏枚举，综合/未知一律查加总榜
  const apiGame = ['genshin', 'star', 'zzz', 'ww', 'nte'].includes(game) ? game : '';

  // 私聊没有群维度，自动转全服
  if (scope === 'group' && !e.group_id) scope = 'server';

  // 群聊总排名：跨机器人所有群的大排名（中央接口，需 bot 会员验证）
  if (scope === 'grouptotal') {
    if (!(await checkMember())) {
      e.reply('群聊总排名需榴莲会员资格，请先绑定或续费榴莲会员～');
      return true;
    }
    // 接口返回：{ total, list: [{rank, groupId, points, parts}], me: {rank, groupId, ...} }
    const granking = await fetchGroupRanking(topN, String(e.group_id || ''), apiGame, period);
    if (granking) {
      const rows = (granking.list || []).map(r => ({
        rank: r.rank,
        name: getGroupName(e, r.groupId),
        avatar: `https://p.qlogo.cn/gh/${r.groupId}/${r.groupId}/100`,
        score: r.points, wins: pickWins(r), parts: r.parts,
        me: String(r.groupId) === String(e.group_id),
      }));
      // 本群名次不在榜内时页尾补"我的群排名"
      const meRow = granking.me && granking.me.rank
        ? { rank: granking.me.rank, score: granking.me.points, wins: pickWins(granking.me), parts: granking.me.parts, inList: rows.some(r => r.me) }
        : null;
      if (!rows.length && !meRow) {
        const alt = period === 'year' ? '，快开始猜角色吧～'
          : period === 'month' ? '，可发送 #猜角色群聊总排名年 查看'
          : '，可发送 #猜角色群聊总排名月 或 #猜角色群聊总排名年 查看';
        e.reply(`群聊总排名${RANK_PERIOD_NAMES[period]}暂无记录${alt}`);
        return true;
      }
      await Common.render('guess/rank', {
        title: '猜角色群聊总排名',
        scopeLabel: '群聊总排名',
        periodLabel: RANK_PERIOD_NAMES[period],
        period,
        groups: [{
          game: 'grouprank',
          title: '群聊总排名',
          rows,
          mine: meRow,
        }],
        updateTime: new Date().toLocaleString('zh-CN', { hour12: false })
      }, { e, render, scale: 1.2 });
      sendRankHint(e, { scope, period, game, topN, hasArg });
      return true;
    }
    e.reply('群聊总排名查询失败，请稍后再试～');
    return true;
  }

  // 群聊全服排名：本地数据按群汇总总分（本 bot 的群互相比），需 bot 会员验证
  if (scope === 'groupserver') {
    if (!(await checkMember())) {
      e.reply('群聊全服排名需榴莲会员资格，请先绑定或续费榴莲会员～');
      return true;
    }
    const list = guessRank.getGroupRank({ period, game: game === 'all' ? 'total' : game, topN });
    if (!list.length) {
      const alt = period === 'year' ? '，快开始猜角色吧～'
        : period === 'month' ? '，可发送 #猜角色群聊全服排名年 查看'
        : '，可发送 #猜角色群聊全服排名月 或 #猜角色群聊全服排名年 查看';
      e.reply(`群聊全服排名${RANK_PERIOD_NAMES[period]}暂无记录${alt}`);
      return true;
    }
    await Common.render('guess/rank', {
      title: '猜角色群聊全服排名',
      scopeLabel: '群聊全服排名',
      periodLabel: RANK_PERIOD_NAMES[period],
      period,
      groups: [{
        game: 'grouprank',
        title: '群聊全服排名',
        rows: list.map(r => ({
          rank: r.rank,
          name: getGroupName(e, r.groupId),
          avatar: `https://p.qlogo.cn/gh/${r.groupId}/${r.groupId}/100`,
          score: r.score, wins: r.wins, parts: r.parts,
          me: String(r.groupId) === String(e.group_id),
        })),
        mine: null,
      }],
      updateTime: new Date().toLocaleString('zh-CN', { hour12: false })
    }, { e, render, scale: 1.2 });
    sendRankHint(e, { scope, period, game, topN, hasArg });
    return true;
  }

  // 总排名：走中央接口，需 bot 会员验证；本地群/全服排名不设门槛
  if (scope === 'total') {
    if (!(await checkMember())) {
      e.reply('总排名需榴莲会员资格，请先绑定或续费榴莲会员～\n可先发送 #猜角色全服排名 查看全服榜');
      return true;
    }
    // 接口返回：{ total, list: [{rank, qq, points, parts}], me: {rank, qq, points, parts} }
    const ranking = await fetchRanking(topN, myId, apiGame, period);
    if (ranking) {
      const rows = [];
      for (const r of (ranking.list || [])) {
        rows.push({
          rank: r.rank, name: await getRankName(e, r.qq),
          avatar: `https://q1.qlogo.cn/g?b=qq&nk=${r.qq}&s=100`,
          score: r.points, wins: pickWins(r), parts: r.parts,
          me: String(r.qq) === myId,
        });
      }
      // 我的名次不在榜单内时页尾补"我的排名"
      const meRow = ranking.me && ranking.me.rank
        ? { rank: ranking.me.rank, score: ranking.me.points, wins: pickWins(ranking.me), parts: ranking.me.parts, inList: rows.some(r => r.me) }
        : null;
      if (!rows.length && !meRow) {
        // 当前周期没有记录时引导查更长周期，而不是裸报错
        const alt = period === 'year' ? '，快开始猜角色吧～'
          : period === 'month' ? '，可发送 #猜角色总排名年 查看'
          : '，可发送 #猜角色总排名月 或 #猜角色总排名年 查看';
        e.reply(`总排名${RANK_PERIOD_NAMES[period]}暂无记录${alt}`);
        return true;
      }
      await Common.render('guess/rank', {
        title: '猜角色排名',
        scopeLabel: '总排名',
        periodLabel: RANK_PERIOD_NAMES[period],
        period,
        groups: [{ game: 'total', title: '总排名', rows, mine: meRow }],
        updateTime: new Date().toLocaleString('zh-CN', { hour12: false })
      }, { e, render, scale: 1.2 });
      sendRankHint(e, { scope, period, game, topN, hasArg });
      return true;
    }
    e.reply('总排名查询失败，请稍后再试～');
    return true;
  }

  const scopeLabel = scope === 'server' ? '全服' : '本群';
  const groupId = scope === 'group' ? e.group_id : undefined;

  // 不带游戏名 = 五游戏分数加总的一张榜（total 桶），不是各游戏分组全展示；带游戏名 = 该游戏单独榜
  const gameList = game === 'all' ? ['total'] : [game];
  const groups = [];

  for (const g of gameList) {
    const list = guessRank.getRank({ period, scope, groupId, game: g, topN });
    const rows = [];
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      rows.push({
        rank: i + 1,
        name: await getRankName(e, u.userId),
        avatar: `https://q1.qlogo.cn/g?b=qq&nk=${u.userId}&s=100`,
        score: u.score, wins: u.wins, parts: u.parts,
        me: u.userId === myId,
      });
    }
    // 进榜时行内高亮即可；未进榜但有数据时页尾补"我的排名"
    let mine = null;
    if (!rows.some(r => r.me)) {
      const ur = guessRank.getUserRank({ period, scope, groupId, game: g, userId: myId });
      if (ur) mine = { rank: ur.rank, score: ur.score, wins: ur.wins, parts: ur.parts, inList: false };
    }
    groups.push({ game: g, title: g === 'total' ? '综合排名' : RANK_GAME_NAMES[g], rows, mine });
  }

  if (groups.every(g => g.rows.length === 0)) {
    e.reply(`暂无${scopeLabel}${RANK_PERIOD_NAMES[period]}数据，快开始猜角色吧～`);
    return true;
  }

  await Common.render('guess/rank', {
    title: '猜角色排名',
    scopeLabel,
    periodLabel: RANK_PERIOD_NAMES[period],
    period,
    groups,
    updateTime: new Date().toLocaleString('zh-CN', { hour12: false })
  }, { e, render, scale: 1.2 });

  sendRankHint(e, { scope, period, game, topN, hasArg });
  return true;
}

// 发排名图后随机附带一条玩法提示（开关控制），跳过与本次查询重复的（查了全服就不推全服，互补范围的照发）
const RANK_HINTS = [
  // 范围类
  { key: 'server', text: '发送 #猜角色全服排名 可查看全服榜' },
  { key: 'group', text: '发送 #猜角色群排名 可查看群友榜' },
  { key: 'total', text: '发送 #猜角色总排名 可查看全网总排名（需榴莲会员）' },
  { key: 'grouprank', text: '发送 #猜角色群聊总排名 可查看群与群的总分比拼（需榴莲会员）' },
  // 周期类（后缀式，默认日榜）
  { key: 'week', text: '发送 #猜角色全服排名周 可查看周榜（日/周/月/年均可查）' },
  { key: 'month', text: '发送 #猜角色全服排名月 可查看月榜' },
  { key: 'year', text: '发送 #猜角色全服排名年 可查看年榜' },
  // 游戏类（含前缀写法）
  { key: 'game', text: '发送 #猜角色全服排名星铁 可查看指定游戏的排名' },
  { key: 'game', text: '发送 #猜角色总排名原神/绝区零/鸣潮/异环 均可单独查看' },
  { key: 'game', text: '游戏名可用前缀代替：#星铁猜角色全服排名，或 *星铁 ~鸣潮 %绝区零' },
  // 组合类
  { key: 'combo', text: '参数可组合，如 #猜角色总排名星铁 周' },
  { key: 'combo', text: '参数可组合，如 #猜角色群聊全服排名原神 月 前20' },
  { key: 'top', text: '发送 #猜角色全服排名前20 可查看更多名次' },
  // 计分类
  { key: 'score', text: '使用官方名称答对得3分，别名答对得1分' },
  { key: 'score', text: '猜角色答错不扣分，放心大胆猜' },
  { key: 'score', text: '群聊排名按群内成员总分计算，人多力量大' },
];

function sendRankHint(e, { scope, period, game, topN, hasArg }) {
  try {
    if (Cfg.get('sys.guessRankHint', true) === false) return;
    const pool = RANK_HINTS.filter(h => {
      if (h.key === 'server') return scope !== 'server';
      if (h.key === 'group') return scope !== 'group' && !!e.group_id;
      if (h.key === 'total') return scope !== 'total';
      if (h.key === 'grouprank') return scope !== 'grouptotal' && scope !== 'groupserver';
      if (h.key === 'week') return period !== 'week';
      if (h.key === 'month') return period !== 'month';
      if (h.key === 'year') return period !== 'year';
      if (h.key === 'game') return game === 'all';
      if (h.key === 'combo') return !hasArg;
      if (h.key === 'top') return topN < 20;
      return true;
    });
    if (!pool.length) return;
    e.reply(pool[Math.floor(Math.random() * pool.length)].text);
  } catch (err) {
    logger.warn(`[猜角色排名] 提示语发送失败: ${err.message}`);
  }
}