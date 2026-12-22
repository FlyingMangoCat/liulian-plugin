// 榴莲AI密钥绑定 —— 对接榴莲论坛 AI 开放 API（X-API-Key 认证）
// 仅主人私信可用（密钥关联余额扣费，不落群聊记录），与榴莲会员绑定同款权限口径
// 流程：#榴莲绑定AI密钥 [sk-xxx] → 校验（GET /models）→ 写入 ai.yaml 的 api 段 → 热生效
// 校验口径：401=密钥无效不保存；200 空模型列表=密钥有效但模型未开放，照样保存并提示；
// 网络错误不保存（避免把可能有效的密钥误判作废）

import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import axios from 'axios';
import configStore from '../model/config/config.js';
import { takeForumErrorHint } from './ai/core/providers/forumApiProvider.js';
import { count } from './telemetry.js';

// 校验用接口地址：与 provider 硬编码同源（绑定校验走官方地址，不读配置）
const FORUM_API_BASE_URL = 'https://api-forum.liulian-ai.top/api/ai/consumer';
const VALIDATE_TIMEOUT_MS = 15000;

// 处于"等待发密钥"状态的主人（发过绑定命令但没带密钥，下一条私信当密钥处理）
const pendingKeyBinds = new Set();

function extractKey(text) {
  // 密钥形态：sk- 前缀（平台签发格式）；容错接受任意 ≥16 位无空白串（防平台换前缀）
  const m = String(text || '').match(/sk-[A-Za-z0-9_-]{8,}/) || String(text || '').match(/\S{16,}/);
  return m ? m[0].trim() : '';
}

// 校验密钥可用性：GET /models（文档"快速上手"第 2 步的官方校验口径）
// 返回 { ok, models, errorCode, errorMessage }；ok=true 含"密钥有效但模型未开放"（空列表）
async function validateKey(apiKey) {
  try {
    const res = await axios.get(`${FORUM_API_BASE_URL}/models`, {
      headers: { 'X-API-Key': apiKey },
      timeout: VALIDATE_TIMEOUT_MS
    });
    const list = res.data;
    if (!Array.isArray(list)) {
      return { ok: false, errorCode: 'BAD_RESPONSE', errorMessage: '平台响应格式异常' };
    }
    return { ok: true, models: list.map(m => m.name).filter(Boolean) };
  } catch (err) {
    const status = err?.response?.status;
    let body = err?.response?.data;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = null; }
    }
    const code = (body && body.c) || (status === 401 ? 'INVALID_API_KEY' : status ? `HTTP_${status}` : 'NETWORK_ERROR');
    return { ok: false, errorCode: code, httpStatus: status || 0 };
  }
}

// 校验错误码 → 用户侧友好提示（真实原因只记日志，不暴露内部细节）
function validateFailMessage(errorCode) {
  const msgMap = {
    INVALID_API_KEY: '密钥无效，请核对后重试',
    MISSING_API_KEY: '未检测到密钥，请把密钥直接发给我',
    KEY_EXPIRED: '密钥已过期，请到网站重新创建后再绑定',
    IP_NOT_ALLOWED: '该密钥绑定了 IP 白名单，当前服务器 IP 不在允许范围，请联系平台',
    RATE_LIMIT_EXCEEDED: '操作太频繁，请稍后再试',
    NETWORK_ERROR: '网络波动，请稍后再试',
    BAD_RESPONSE: '平台响应异常，请稍后再试',
  };
  if (msgMap[errorCode]) return msgMap[errorCode];
  if (/^HTTP_5\d\d$/.test(errorCode)) return '平台服务暂时繁忙，请稍后再试';
  return '请确认密钥无误后再试，若多次失败请联系发放方';
}

// 校验通过 → 写入 ai.yaml 的 ai.api 段（provider/api_key；地址硬编码在 provider 里不写配置），
// chokidar 热生效免重启。整文件重写会丢用户注释（配置系统既有口径，aiConfig 模板补齐同款）；
// 只动目标键，其余键值原样保留
function saveAiKey(apiKey) {
  const file = configStore.getFilePath('liulian', 'ai', 'config');
  let doc = {};
  if (fs.existsSync(file)) {
    doc = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
  }
  if (!doc.ai || typeof doc.ai !== 'object') doc.ai = {};
  const api = doc.ai.api && typeof doc.ai.api === 'object' ? doc.ai.api : {};
  api.provider = 'forum';
  api.api_key = apiKey;
  doc.ai.api = api;

  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, YAML.stringify(doc), 'utf8');
  fs.renameSync(tmp, file); // 原子落盘：写一半崩溃时旧文件保持完好
}

// 绑定主流程：校验 → 落盘 → 分情况回复。errorCode 分支都给出对应提示
async function doBind(e, apiKey) {
  // 清掉之前调用失败挂起的主人提示：重新绑定后旧原因不再适用
  takeForumErrorHint();
  const ret = await validateKey(apiKey);
  if (!ret.ok) {
    console.log(`[榴莲AI密钥] 绑定校验未通过: ${ret.errorCode}`);
    e.reply(`绑定未成功：${validateFailMessage(ret.errorCode)}`);
    return;
  }
  try {
    saveAiKey(apiKey);
  } catch (err) {
    console.error('[榴莲AI密钥] 密钥写入失败:', err.message);
    e.reply('校验通过，但本地保存失败，请稍后重试');
    return;
  }
  count('AI密钥', 'aiKeyBind'); // 遥测口径：校验通过并落盘的真实绑定
  console.log(`[榴莲AI密钥] 绑定成功，可用模型 ${ret.models.length} 个`);
  if (ret.models.length === 0) {
    e.reply('密钥已绑定，但平台尚未给你的账号开放任何模型，AI 调用会失败——请联系平台配置模型后再试');
    return;
  }
  e.reply(`绑定成功！可用模型 ${ret.models.length} 个：\n${ret.models.join('、')}\n之后 AI 回复将走榴莲论坛接口（按余额扣费）`);
}

// #榴莲绑定AI密钥 [密钥] —— 仅主人私信；带密钥一步绑定，不带则等下一条私信发密钥
export async function aiKeyBind(e) {
  if (!e.isMaster) {
    e.reply('只有主人才可以绑定AI密钥哦~');
    return true;
  }
  if (e.isGroup) {
    e.reply('必须私信我才能绑定AI密钥（密钥关联扣费，不留群聊记录），请私信发送 榴莲绑定AI密钥~');
    return true;
  }
  const apiKey = extractKey(e.msg || '');
  if (!apiKey) {
    // 不带密钥：进入等待态，下一条私信当密钥处理
    pendingKeyBinds.add(String(e.user_id));
    e.reply('请把 AI 密钥直接发给我（sk- 开头），校验通过自动绑定~');
    return true;
  }
  await doBind(e, apiKey);
  return true;
}

// 等待态密钥消息：仅主人私信且处于等待态时生效，其余消息原样放行（返回 false 不吞消息）
export async function aiKeyBindKey(e) {
  if (!e.isMaster || e.isGroup) return false;
  const uid = String(e.user_id);
  if (!pendingKeyBinds.has(uid)) return false;
  pendingKeyBinds.delete(uid);
  const apiKey = extractKey(e.msg || '');
  if (!apiKey) {
    e.reply('没识别到密钥，请重新发送 榴莲绑定AI密钥~');
    return true;
  }
  await doBind(e, apiKey);
  return true;
}