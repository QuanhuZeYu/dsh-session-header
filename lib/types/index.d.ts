/**
 * dsh-session-header —— 给每一次模型请求盖上一个稳定的会话头。
 *
 * pi-ai 通过官方 llm-pi-ai/request-headers 事件直接获得单次调用身份。
 * 配置 fetchFallback=false 时，仅使用该事件，不包装全局 fetch。
 *
 * 默认保留其它 HTTP 传输的兼容路径：llm/stream 传递异步调用作用域，
 * fetch 在出站时补头。已由官方事件处理的调用跳过兼容写入，避免重复注入。
 * 主会话、子代理、压缩及标题调用使用各自的会话 ID；请求体兜底仅用于
 * 兼容路径。插件只改自己的代码与请求头，不修改 harness 源码。
 *
 * 头名默认 x-session-id。刻意避开 x-deepseek-harness-*：那是官方 provider
 * 路由成套发送的归因头族，第三方补其中一个等于留下半套归因的畸形流量。
 *
 * 要把它送到真实上游，还需要在网关侧改名转发（new-api 渠道 header_override）：
 *   { "x-opencode-session": "{client_header:x-session-id}" }
 * 注意 new-api 的渠道「测试」会跳过 client_header 占位符，别拿测试结果当证据。
 *
 * @module dsh-session-header
 */
import type { Context } from '@deepseek-ai/cordis';
import { type InjectorConfig } from './inject.js';
/** 插件 fiber 名，与 cordis.patch.yml 里的 id 一致。 */
export declare const name = "llm-session-header";
/** 拦 'llm/stream' 需要 llm 服务在册。 */
export declare const inject: string[];
/** 会话头插件的配置；全部字段都有默认值。 */
export interface SessionHeaderConfig extends InjectorConfig {
    /** 保留非 pi-ai HTTP 传输兼容；关闭后仅注册官方请求头事件。 */
    fetchFallback?: boolean;
}
/**
 * 安装会话头注入。
 * @param ctx - 插件上下文。
 * @param config - 来自组合层的原始配置。
 */
export declare function apply(ctx: Context, config?: Partial<SessionHeaderConfig>): void;
