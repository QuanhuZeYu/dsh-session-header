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

import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveConfig, SessionHeaderInjector, type FetchInitLike, type InjectorConfig, type RequestScope } from './inject.js'

/** 插件 fiber 名，与 cordis.patch.yml 里的 id 一致。 */
export const name = 'llm-session-header'

/** 拦 'llm/stream' 需要 llm 服务在册。 */
export const inject = ['llm']

/** 标记「fetch 已被本插件包过」，防止重复安装或还原错人。 */
const PATCH_MARKER = Symbol.for('dsh-session-header.patched')

/** 会话头插件的配置；全部字段都有默认值。 */
export interface SessionHeaderConfig extends InjectorConfig {
  /** 保留非 pi-ai HTTP 传输兼容；关闭后仅注册官方请求头事件。 */
  fetchFallback?: boolean
}

/** 取错误文本。 */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 从 fetch 第一参数里取 host，只用于日志（绝不打印路径与查询串）。 */
function hostOf(input: unknown): string {
  try {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href
      : typeof (input as { url?: unknown }).url === 'string' ? (input as { url: string }).url : undefined
    return url === undefined ? '?' : new URL(url).host
  } catch {
    return '?'
  }
}

/**
 * 安装会话头注入。
 * @param ctx - 插件上下文。
 * @param config - 来自组合层的原始配置。
 */
export function apply(ctx: Context, config: Partial<SessionHeaderConfig> = {}): void {
  const log = ctx.logger

  let policy: InjectorConfig
  const { fetchFallback = true, ...injectorConfig } = config
  try {
    if (typeof fetchFallback !== 'boolean') {
      throw new Error('fetchFallback must be a boolean')
    }
    policy = resolveConfig(injectorConfig as Record<string, unknown>)
  } catch (error) {
    // 配置写错就整个不装：半生效的注入比没有注入更难排查。
    log.warn('session-header: refused to start, ' + message(error))
    return
  }

  if (!policy.enabled) {
    log.info('session-header: disabled, no listener and no fetch patch')
    return
  }

  const injector = new SessionHeaderInjector(policy)

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    injector.prepareHeaders(request, headers)
    if (policy.debug) {
      log.debug('session-header: official ' + injector.summary())
    }
    return next()
  }, { global: true, prepend: true })

  if (!fetchFallback) {
    log.info('session-header: active, header=' + [policy.headerName, ...policy.extraHeaders].join(',')
      + ' transport=official overwrite=' + policy.overwrite)
    ctx.effect(() => () => {
      log.info('session-header: disposed, ' + injector.summary())
    }, 'session-header: official headers')
    return
  }

  ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> => {
    if (options.sessionId === undefined) return next()
    const sessionId = String(options.sessionId)
    if (sessionId === '') return next()
    const scope: RequestScope = {
      sessionId,
      provider: options.provider,
      model: options.model,
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
    }
    return injector.trace(scope, next)
  }, { global: true, prepend: true })

  const native = globalThis.fetch
  const nativeMark = (native as unknown as Record<symbol, unknown> | undefined)?.[PATCH_MARKER]
  if (typeof native !== 'function') {
    log.warn('session-header: globalThis.fetch is missing; official header injection remains active')
    return
  }
  if (nativeMark !== undefined) {
    log.warn('session-header: fetch is already patched (' + String(nativeMark) + '); standing down to avoid a double patch')
    return
  }

  const original = native as unknown as (this: unknown, input: unknown, init?: unknown) => Promise<Response>
  const wrapped = function (this: unknown, input: unknown, init?: unknown): Promise<Response> {
    let call = { input, init }
    try {
      call = injector.decorate(input, init as FetchInitLike | undefined)
      if (policy.debug) {
        const scope = injector.current()
        log.debug('session-header: stamp=' + (injector.counters.injected) + ' host=' + hostOf(input)
          + (scope === undefined ? ' scope=body' : ' scope=' + scope.provider + '/' + scope.model))
      }
    } catch (error) {
      // decorate 自己已经不抛错；这里是最后一道保险，宁可少一个头。
      log.warn('session-header: decorate failed, ' + message(error))
    }
    return original.call(globalThis, call.input, call.init)
  }
  Object.defineProperty(wrapped, PATCH_MARKER, { value: policy.headerName, enumerable: false })
  globalThis.fetch = wrapped as unknown as typeof globalThis.fetch

  const names = [policy.headerName, ...policy.extraHeaders]
  log.info('session-header: active, header=' + names.join(',') + ' overwrite=' + policy.overwrite
    + ' transport=official+fetch bodyFallback=' + policy.bodyFallback)

  // 卸载时只在「我们的补丁仍在最外层」时摘掉自己。若已有别的插件包在我们
  // 外面，摘了会把人家的链一起扯断，所以那种情况只报不拆。
  ctx.effect(() => () => {
    if ((globalThis.fetch as unknown) === (wrapped as unknown)) {
      globalThis.fetch = native
      log.info('session-header: fetch restored, ' + injector.summary())
      return
    }
    log.warn('session-header: another patch now owns globalThis.fetch; leaving the chain alone (' + injector.summary() + ')')
  }, 'session-header: global fetch patch')
}
