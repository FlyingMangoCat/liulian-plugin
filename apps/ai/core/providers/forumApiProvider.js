import axios from 'axios';

// 榴莲论坛 AI 开放 API 接入（/api/ai/consumer/*，API Key 认证，与 OpenAI 兼容接口并列的第三种接入）
// 协议要点（对齐 AI开放API使用文档 v1.2.0）：
//   - 认证只认请求头：X-API-Key（不支持查询参数传 Key）
//   - 非流式 chat 响应是裸 JSON { model, content }，不带 v/s/d 信封
//   - 错误响应是 v2 失败信封 { v, s:0, c, m, details }：按 c 机读错误码分支，绝不解析 m 文案
//   - model 传"对外模型名"，留空则平台默认模型兜底（请求体干脆不带 model 字段）
//   - 失败调用也按输入 token 计费：重试只针对网络层抖动，且次数压到最低
// 服务地址硬编码（配置只选源不改地址；换地址改这里发版，不留配置位）
const FORUM_API_BASE_URL = 'https://api-forum.liulian-ai.top/api/ai/consumer';

// 主人提示挂钩：调用失败时记录待提示原因，ai.js 取走后清空（只对主人提示一次，群里不打扰）
let pendingMasterHint = null;
export function takeForumErrorHint() {
    const h = pendingMasterHint;
    pendingMasterHint = null;
    return h;
}

// 错误码 → 主人提示文案（用户可读，不暴露内部细节；对齐文档"错误码"表的处理建议）
const FORUM_ERROR_HINTS = {
    MISSING_API_KEY: 'AI密钥未绑定，请私信发送 #榴莲绑定AI密钥 绑定',
    INVALID_API_KEY: 'AI密钥无效（可能已被删除），请重新发送 #榴莲绑定AI密钥 绑定',
    KEY_EXPIRED: 'AI密钥已过期，请重新发送 #榴莲绑定AI密钥 绑定',
    BALANCE_EXHAUSTED: 'AI账户余额耗尽，请充值或兑换后重试',
    IP_NOT_ALLOWED: 'AI密钥绑定了IP白名单，当前服务器IP不在允许范围',
    MODEL_NOT_ALLOWED: 'AI模型未对当前密钥开放，请联系平台配置模型',
    RATE_LIMIT_EXCEEDED: 'AI服务触发限流，稍后自动恢复',
    OLLAMA_CONNECTION_ERROR: 'AI上游服务不可达，稍后重试',
    AI_SERVICE_ERROR: 'AI服务处理异常，稍后重试',
    NETWORK_ERROR: 'AI服务网络异常，稍后重试',
};

// 结构化平台错误：errorCode 是 v2 信封的 c 字段（或本地归类的 NETWORK_ERROR 等）
class ForumApiError extends Error {
    constructor(errorCode, message, status, retryAfterSec) {
        super(message || errorCode);
        this.errorCode = errorCode;
        this.httpStatus = status || 0;
        this.retryAfterSec = retryAfterSec || 0;
    }
}

// 可重试抖动判定（文档"超时与重试指引"）：
// 重试——超时/连接失败/502/504（网络层抖动）+ 500 AI_SERVICE_ERROR（上游瞬时异常，≤2 次，可能已扣费）；
// 不重试——4xx（参数/鉴权/余额/权限问题，重试结果相同需人工介入）
function isRetriable(err) {
    const status = err?.response?.status;
    if (status) return status === 500 || status === 502 || status === 504;
    const code = err?.code || '';
    return ['ECONNABORTED', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND'].includes(code);
}

export default class ForumApiProvider {
    constructor(config = {}) {
        // 地址硬编码，不读配置 base_url（那是 openai 源的配置位，混用会把请求发错地方）
        this.baseUrl = FORUM_API_BASE_URL;
        this.apiKey = config.api_key || '';
        // 文档建议非流式读超时 ≥90s：大模型生成耗时随输出长度增长，过短会误杀正常请求；
        // 显式配置（performance.max_response_time）优先，缺省 90s
        this.timeout = Number(config.timeout) || 90000;
        this.maxRetries = 2;
    }

    _headers() {
        return { 'X-API-Key': this.apiKey, 'Content-Type': 'application/json' };
    }

    // 带重试退避的请求：仅网络层抖动重试，指数退避 1s→2s→4s + 随机抖动（防重试风暴）；
    // 注意 chat/generate 非幂等，超时重试可能重复扣费——次数压到 2 次封顶，日志留痕供对账
    async _request(method, url, data, extraTimeout) {
        let lastErr = null;
        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            if (attempt > 0) {
                const backoff = Math.min(1000 * 2 ** (attempt - 1), 4000);
                const jitter = Math.floor(Math.random() * 500);
                console.log(`[榴莲AI] forum 接口第 ${attempt} 次重试，退避 ${backoff + jitter}ms`);
                await new Promise(r => setTimeout(r, backoff + jitter));
            }
            try {
                return await axios({
                    method, url, data,
                    headers: this._headers(),
                    timeout: extraTimeout || this.timeout
                });
            } catch (err) {
                lastErr = err;
                // 429 限流：按 Retry-After 头等待后重试（文档指引），不计入普通退避序列
                if (err?.response?.status === 429 && attempt < this.maxRetries) {
                    const waitSec = Number(err.response.headers?.['retry-after']) || 2;
                    console.log(`[榴莲AI] forum 接口限流，按 Retry-After 等待 ${waitSec}s`);
                    await new Promise(r => setTimeout(r, waitSec * 1000));
                    continue;
                }
                if (!isRetriable(err) || attempt === this.maxRetries) break;
            }
        }
        throw this._normalizeError(lastErr);
    }

    // 错误归一化：平台 v2 信封按 c 字段取错误码；网络层错误归类 NETWORK_ERROR；
    // VALIDATION_ERROR 再读 details.code 细分（MODEL_NOT_ALLOWED=模型未开放，文档明确是 400 不是 403）
    _normalizeError(err) {
        if (!err?.response) {
            return new ForumApiError('NETWORK_ERROR', err?.message || '网络异常', 0);
        }
        const res = err.response;
        let body = res.data;
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch { body = null; }
        }
        let errorCode = (body && typeof body === 'object' && body.c) || '';
        if (!errorCode) {
            // 非 JSON 错误页/网关错误：按 HTTP 状态归类
            errorCode = res.status === 401 ? 'INVALID_API_KEY'
                : res.status === 402 ? 'BALANCE_EXHAUSTED'
                : res.status === 403 ? 'IP_NOT_ALLOWED'
                : res.status === 429 ? 'RATE_LIMIT_EXCEEDED'
                : res.status >= 500 ? 'AI_SERVICE_ERROR'
                : `HTTP_${res.status}`;
        }
        if (errorCode === 'VALIDATION_ERROR') {
            const detailCode = body?.details?.code;
            errorCode = detailCode === 'MODEL_NOT_ALLOWED' ? 'MODEL_NOT_ALLOWED' : 'VALIDATION_ERROR';
        }
        const retryAfterSec = Number(res.headers?.['retry-after']) || 0;
        return new ForumApiError(errorCode, (body && body.m) || '', res.status, retryAfterSec);
    }

    async chat(model, messages, options = {}) {
        if (!this.apiKey) {
            throw new ForumApiError('MISSING_API_KEY', 'AI密钥未绑定', 0);
        }
        const body = { messages, stream: false };
        // 模型留空不传字段：平台默认模型兜底（文档：model 缺省用平台默认模型）
        if (model) body.model = model;
        try {
            const res = await this._request('post', `${this.baseUrl}/chat`, body, options.timeout);
            const content = res.data?.content;
            if (typeof content !== 'string' || !content.trim()) {
                console.error('[榴莲AI] forum chat 响应无 content:', JSON.stringify(res.data).substring(0, 200));
                throw new ForumApiError('AI_SERVICE_ERROR', '平台响应为空', res.status);
            }
            return content;
        } catch (err) {
            const errorCode = err instanceof ForumApiError ? err.errorCode : 'NETWORK_ERROR';
            const hint = FORUM_ERROR_HINTS[errorCode] || FORUM_ERROR_HINTS.AI_SERVICE_ERROR;
            console.error(`[榴莲AI] forum chat 失败 [${errorCode}] http:${err.httpStatus || err.response?.status || '-'}`);
            pendingMasterHint = hint; // ai.js 静默出口取走对主人提示一次
            throw err;
        }
    }

    async generate(model, prompt, options = {}) {
        return this.chat(model, [{ role: 'user', content: prompt }], options);
    }

    async generateWithImage(model, prompt, image, options = {}) {
        // 开放 API 的 chat 只认 { role, content } 纯文本消息，无多模态通道；
        // 识图总开关（modelRouter VISION_ENABLED）当前关闭，此路径不会被调用——留显式报错防静默吞图
        console.warn('[榴莲AI] forum 接入不支持视觉模型，忽略图片输入');
        return this.chat(model, [{ role: 'user', content: prompt }], options);
    }

    // 模型列表：响应是裸 JSON 数组（非 { models:[...] } 包裹），每项 { name, model }
    async listModels() {
        const res = await this._request('get', `${this.baseUrl}/models`, undefined, 15000);
        const list = res.data;
        if (!Array.isArray(list)) {
            throw new ForumApiError('AI_SERVICE_ERROR', '模型列表响应格式异常', res.status);
        }
        return list.map(m => ({ name: m.name }));
    }

    async pullModel() {
        return { done: true };
    }

    async isModelAvailable(model) {
        try {
            const models = await this.listModels();
            return models.some(m => m.name === model);
        } catch (error) {
            return false;
        }
    }
}

export { ForumApiError };