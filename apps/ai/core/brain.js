import config from '#liulian.config'
import * as chatState from '#liulian.chatState'
import provider from '#liulian.provider'
import { chat as cloudChat, getBrainCfg } from './cloudBrainClient.js'

// 大脑适配器层：门禁/决策/单飞锁/清理/分条发送是 ai.js 的通用链路，
// "怎么拿到回复"按 brain.mode 在这里分流，接入方式换成什么都不影响后面
// 统一口径：ask(e, msg) → { reply, source } | { silent:true, source }
// source = 回复实际从哪返回（cloud 后端地址 / provider 源类型+地址），日志打标排查用

// cloud 源标：模型选择在后端，插件侧只知道后端地址这一级
function cloudSource () {
  const c = getBrainCfg()
  return `cloud(${c.baseUrl || '?'})`
}

function chatIdOf (e) {
  return e.group_id ? `g${e.group_id}` : `p${e.user_id}`
}

// force：插件端已知的强制场景（私聊/@bot/叫触发名），后端跳过硬规则直接接话
function buildForce (e, messageContent) {
  return !e.group_id ||
    (Array.isArray(e.message) && e.message.some(m => m.type === 'at' && String(m.qq) === String(e.self_id))) ||
    (config.ai?.triggers?.names || []).some(n => n && messageContent.includes(n))
}

// cloud 适配器：记忆/人设/prompt/模型全在云端，插件只带结构化消息
async function askCloud (e, { messageContent, messageType, imageUrl }) {
  const { context, summary } = chatState.buildContextPayload(e)
  const r = await cloudChat({
    chatId: chatIdOf(e),
    force: buildForce(e, messageContent),
    personaId: getBrainCfg().personaId,
    replyTo: { userId: String(e.user_id), senderName: (e.sender?.card || e.sender?.nickname || '').slice(0, 12) },
    message: { type: messageType, text: messageContent, imageUrl: imageUrl || undefined },
    context, summary
  })
  if (r.silent || !r.reply) return { silent: true, source: cloudSource() }
  return { reply: String(r.reply), source: cloudSource() }
}

// local 适配器：本地 ollama 模型，含目录复读兜底与取阅重试等本地特有行为
// 静默出口统一走 silentExit：日志带上当时的 reply 状态，未接话死因不再无据可查
function silentExit (where, reply) {
  console.log(`[榴莲AI] local 适配器静默[${where}] reply:`, JSON.stringify(reply ?? null).substring(0, 80))
  return { silent: true, source: provider.sourceLabel }
}

async function askLocal (e, { messageContent, messageType, imageUrl, contextText }) {
  const { AIManager } = await import('#liulian.ai')
  let reply = await AIManager.generalChat(messageContent, messageType, e.user_id?.toString(), imageUrl, contextText || null)
  if (!reply) return silentExit('generalChat空', reply)

  // 目录复读检测：整标题复述或单行复述（"#6 名字: 原话"）都是把记录当正文——
  // 去掉上下文重试一次，仍复读则静默
  const isEcho = (s) => /【近期群聊记录/.test(s) || /^\s*#\d+\s+\S+[:：]/m.test(s)
  if (isEcho(String(reply))) {
    console.log('[榴莲AI] 检测到目录复读，去掉上下文重试')
    reply = await AIManager.generalChat(messageContent, messageType, e.user_id?.toString(), imageUrl, null)
    if (!reply || isEcho(String(reply))) return silentExit('复读重试', reply)
  }

  // 取阅：模型要求查看某条原文时，补拉一次再给一次正式回复机会（最多一轮）
  // 宽进严出：[查看 #3]、[查看 3]、查看#3、裸 #3 都认——弱模型格式记不全，认意图不认写法；
  // 命中意图但原文拉不到时直接沉默，绝不把残缺标记当正文发出去
  const lookMatch = String(reply).match(/^\s*\[?\s*查看\s*#?\s*(\d+)\s*\]?\s*$|^\s*#\s*(\d+)\s*$/)
  // 模型还会把指令转述成人话（如"点开群聊记录第3条消息查看详情？"），带人设壳子所以整条不长；
  // 只在短回复里认这种转述，长正文里提到"第3条"不误伤
  const paraMatch = !lookMatch && String(reply).length <= 100
    ? String(reply).match(/查看?\s*(?:群聊记录)?\s*第?\s*[#＃]?\s*(\d+)\s*条?\s*(?:消息)?.*?查看详情|点开.{0,8}第\s*(\d+)\s*条/)
    : null
  const fetchId = lookMatch ? (lookMatch[1] || lookMatch[2]) : (paraMatch ? (paraMatch[1] || paraMatch[2]) : null)
  if (fetchId) {
    console.log('[榴莲AI] 模型要求查看消息 #' + fetchId)
    const content = await chatState.fetchMsgContent(chatIdOf(e), fetchId)
    if (content) {
      reply = await AIManager.generalChat(messageContent, messageType, e.user_id?.toString(), imageUrl,
        `${contextText ? contextText + '\n\n' : ''}【你要求查看的原文】\n${content}\n（已查看，现在必须给出正式回复）`)
    } else {
      return silentExit('取阅编号无原文', reply)
    }
  }
  if (!reply) return silentExit('取阅后空', reply)
  // 兜底：模型没学会约定时会自己发明括号标记（如 [回应]、[引用]），剥掉再发；
  // 剥完剩不下正经内容就沉默，宁可少说一句不发出 CraP 标记
  const stripped = String(reply).replace(/^\s*[\[【][^\]】]{1,8}[\]】]\s*/, '').trim()
  if (stripped) {
    reply = stripped
  } else {
    return silentExit('仅剩括号标记', reply)
  }
  return { reply: String(reply), source: provider.sourceLabel }
}

export async function askBrain (e, msg) {
  const adapter = getBrainCfg().mode === 'cloud' ? askCloud : askLocal
  return adapter(e, msg)
}
