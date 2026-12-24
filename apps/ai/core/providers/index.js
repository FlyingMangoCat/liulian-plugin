import config from '#liulian.config';
import LocalProvider from './localProvider.js';
import ApiProvider from './apiProvider.js';
import ForumApiProvider from './forumApiProvider.js';

// 接入层统一入口：根据配置选择接入方式，上层只依赖本入口的统一接口
// 配置每次现读：impl 按当前配置惰性重建（配置签名变了才重建），ai.yaml 改完下一条消息即生效，
// 不再有"启动时快照"——此前 impl 冻结在导入时刻，改配置不重启不生效（消息发向旧地址）
class Provider {
    constructor() {
        this._impl = null;
        this._sig = '';
        this._isApiMode = false;
        this._isForumMode = false;
    }

    _current() {
        const apiCfg = config.ai?.api || {};
        const localCfg = config.ai?.local || {};
        const timeout = config.ai?.performance?.max_response_time || 30000;
        const sig = JSON.stringify([apiCfg, localCfg, timeout]);
        if (this._sig !== sig) {
            // 可选源判别（地址硬编码在各自 provider 里，配置只选源）；留空按默认顺序自动判：
            // forum（有 api_key 即启用，绑定命令写入）> openai 兼容（base_url + api_key 齐全）> 本地 ollama；
            // 显式 provider 值可覆盖自动判别
            const isForum = !!apiCfg.api_key && (apiCfg.provider === 'forum' || !apiCfg.provider);
            this._isForumMode = isForum;
            // 显式取反赋值：源切换时旧标记必须清掉（if(isForum) 单赋会让 forum→openai 切换后
            // isForumMode 残留 true，isApiMode 跟着误判，请求又发回 forum 地址）
            this._isApiMode = !isForum && !!(apiCfg.base_url && apiCfg.api_key);
            this._impl = isForum
                ? new ForumApiProvider({ ...apiCfg, timeout })
                : this._isApiMode
                    ? new ApiProvider({ ...apiCfg, timeout })
                    : new LocalProvider({ ...localCfg, timeout });
            this._sig = sig;
        }
        return this._impl;
    }

    // 接口模式 = OpenAI 兼容接口 或 榴莲论坛开放 API 任一（服务可用性判定/模型表据此走接口分支）
    get isApiMode() {
        this._current();
        return this._isApiMode || this._isForumMode;
    }

    get isForumMode() {
        this._current();
        return this._isForumMode;
    }

    // 当前生效接入源描述（源类型 + 实际地址）：回复日志打标用，排查每条回复实际从哪发出返回
    get sourceLabel() {
        const impl = this._current();
        const kind = this._isForumMode ? 'forum' : (this._isApiMode ? 'openai' : 'ollama');
        return `${kind}(${impl.baseUrl || impl.apiUrl || '?'})`;
    }

    async generate(model, prompt, options = {}) {
        return this._current().generate(model, prompt, options);
    }

    async chat(model, messages, options = {}) {
        return this._current().chat(model, messages, options);
    }

    async generateWithImage(model, prompt, image, options = {}) {
        return this._current().generateWithImage(model, prompt, image, options);
    }

    async listModels() {
        return this._current().listModels();
    }

    async pullModel(model) {
        return this._current().pullModel(model);
    }

    async isModelAvailable(model) {
        return this._current().isModelAvailable(model);
    }
}

export { Provider, LocalProvider, ApiProvider, ForumApiProvider };
export default new Provider();
