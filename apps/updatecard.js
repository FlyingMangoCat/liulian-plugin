import os from 'os';
import schedule from "node-schedule";
import { Cfg, liulianSafe } from '#liulian'
import { featureOffReply } from "../components/bcommon.js"
import config from "../model/config/config.js"

// 名字来源二选一：'realtime'=实时QQ昵称（可被篡改，2022年"荒泷天下第一绿斗"事件源头），'botname'=botname.yaml配置（默认"榴莲"，全项目惯例）。切换开关暂缓，当前默认 botname
const NAME_SOURCE = 'botname'
const cfgBot = config.getconfig('liulian', 'botname', 'config')
const botname = (cfgBot && cfgBot.botname) || ''

// 名片文案占位符：自定义入口（聊天命令/配置文件）暂缓，当前改这里一行即可换文案；
// 接入配置后此处换成 Cfg.get('sys.qmpPrefix', CARD_PREFIX_DEFAULT) 单一读取口
const CARD_PREFIX_DEFAULT = '系统占用'
const CARD_PREFIX = CARD_PREFIX_DEFAULT

// 拼名片名：手动/自动两条路径共用，格式统一为 `名字｜文案xx.xx%`（全角竖线）
function buildCardName() {
  const totalMem = os.totalmem();
  const freeMen = os.freemem();
  const persent = (totalMem - freeMen) / totalMem * 100;
  const name = NAME_SOURCE === 'realtime' ? liulianSafe.nickname : botname;
  return `${name}｜${CARD_PREFIX}${persent.toFixed(2)}%`;
}

// 带超时的 Promise 包装函数
function withTimeout(promise, timeoutMs = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('操作超时')), timeoutMs)
    )
  ])
}

// 更新单个群的名片
async function updateGroupCard(groupId, cardName) {
  try {
    const groupObj = liulianSafe.pickGroup(groupId);

    // 尝试多种方式调用 setCard
    let result = false;
    if (typeof groupObj.setCard === 'function') {
      result = await withTimeout(groupObj.setCard(liulianSafe.uin, cardName), 3000)
    } else if (global.Bot?.setGroupCard && typeof global.Bot.setGroupCard === 'function') {
      result = await withTimeout(global.Bot.setGroupCard(groupId, liulianSafe.uin, cardName), 3000)
    }

    return { groupId, success: !!result }
  } catch (e) {
    console.error(`[更新群名片] 群 ${groupId} 更新失败:`, e.message)
    return { groupId, success: false, error: e.message }
  }
}

// 自动更新全群名片（定时任务）
// 开关 sys.qmpAuto 默认关闭；每次触发时实时读取，改开关无需重启
schedule.scheduleJob("0 0/10 * * * ?", async () => {
  try {
    if (!Cfg.get('sys.qmpAuto', false)) {
      return false
    }

    if (Array.from(liulianSafe.gl.keys()).length === 0) {
      console.log(`[更新群名片] 定时任务：没有群需要更新`)
      return true
    }

    const cardName = buildCardName()
    console.log(`[更新群名片] 定时任务开始，${cardName}`)

    const { successCount, failCount } = await refreshAllGroupCards(cardName)

    console.log(`[更新群名片] 定时任务完成，成功: ${successCount}, 失败: ${failCount}`)
    return true
  } catch (e) {
    console.error(`[更新群名片] 定时任务执行失败:`, e)
    return false
  }
})

// 手动/自动共用的刷名片流程：拼名字 -> 逐群 setCard -> 返回成功/失败计数
async function refreshAllGroupCards(cardName) {
  const groups = Array.from(liulianSafe.gl.keys())
  if (groups.length === 0) return { total: 0, successCount: 0, failCount: 0 }

  const promises = groups.map(groupId => updateGroupCard(groupId, cardName))
  const results = await Promise.allSettled(promises)

  const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length
  return { total: groups.length, successCount, failCount: groups.length - successCount }
}

export const rule = {
  qmp : {
    reg : "^更新群名片",
    priority: 10,
    describe : "",
  }
}

export async function qmp (e){
  try {
    if (!e.isMaster) {
      e.reply('只有主人才能命令榴莲哦~')
      return true
    }

    if (!/榴莲/.test(e.msg) && !Cfg.get('sys.qmp', false))  {
      if (featureOffReply(e, 'sys.qmp')) e.reply (`该功能已被关闭，请通过榴莲设置开启！`)
      return false
    }

    const groups = Array.from(liulianSafe.gl.keys())

    if (groups.length === 0) {
      e.reply('没有群需要更新')
      return true
    }

    const cardName = buildCardName()
    console.log(`[更新群名片] 手动触发，${cardName}，共 ${groups.length} 个群`)
    e.reply(`准备更新 ${groups.length} 个群的名片...`)

    const { successCount, failCount } = await refreshAllGroupCards(cardName)

    console.log(`[更新群名片] 完成，成功: ${successCount}, 失败: ${failCount}`)
    e.reply(`更新完成，成功: ${successCount}, 失败: ${failCount}`)
    return true
  } catch (e) {
    console.error(`[更新群名片] 执行失败:`, e)
    e.reply(`更新失败: ${e.message}`)
    return false
  }
}
