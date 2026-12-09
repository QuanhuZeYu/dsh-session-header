/**
 * 会话头策略：优先直接修改官方请求头，兼容路径保留调用作用域与 fetch 改写。
 *
 * 这里刻意不 import 任何 harness 包（只用 node 内置的 async_hooks），
 * 所以编译产物可以直接被 'node --test' 驱动做单元测试，不需要起整个宿主。
 *
 * 兼容路径把「谁在调用」和「往哪个包上盖」分开：
 *   1. 'llm/stream' 监听器把本次调用的 sessionId 放进 AsyncLocalStorage；
 *   2. 被包住的 fetch 在真正发请求的那一刻读回这个值，写成请求头。
 * 因为值取自同一个异步链，天然按请求配对，不存在「A 会话的头盖到 B 请求」
 * 这种串号问题。官方路径直接使用每次请求的 sessionId；profile.headers
 * 是路由级静态配置，不能替代这两种路径里的动态会话身份。
 *
 * @module dsh-session-header/inject
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** 默认头名：语义中性，网关侧再用 header_override 改名转发给上游。 */
export const DEFAULT_HEADER_NAME = 'x-session-id'

/** 一次模型调用的身份，从 'llm/stream' 带到 fetch 出口。 */
export interface RequestScope {
  /** 会话 id。 */
  sessionId: string
  /** 注册的路由名，仅用于日志与自检归类。 */
  provider: string
  /** 本次请求的模型 id，仅用于日志与自检归类。 */
  model: string
  /** 辅助调用类别（compaction / session-title），同样要带会话头。 */
  purpose?: string
}

/** 官方请求头事件提供的单次调用身份。 */
export interface HeaderRequest {
  readonly sessionId?: string
  readonly provider: string
  readonly model: string
}

/** 插件运行策略；全部字段都在加载期校验完毕。 */
export interface InjectorConfig {
  /** 总开关。关掉时插件不注册任何东西。 */
  enabled: boolean
  /** 要补的头名（小写）。 */
  headerName: string
  /** 把同一个值再复制到其它头名上，用于「直连上游、中间没有网关改名」的场景。 */
  extraHeaders: string[]
  /** 请求里已有同名头时是否覆盖。默认不覆盖，尊重别人的值。 */
  overwrite: boolean
  /** 拿不到调用作用域时，是否退回从请求体里读 prompt_cache_key。 */
  bodyFallback: boolean
  /** 每次注入打一行 debug；只打元信息，不打请求体与鉴权。 */
  debug: boolean
}

/** 自检计数，用来回答「到底加上了没有」。 */
export interface InjectorCounters {
  /** 通过方法/协议过滤、被认真检查过的次数。 */
  seen: number
  /** 成功写入请求头的次数。 */
  injected: number
  /** 请求里本来就有同名头、按策略未覆盖的次数。 */
  already: number
  /** 在模型调用链上但拿不到会话 id 的次数。 */
  missing: number
  /** 靠请求体 prompt_cache_key 兜底命中的次数。 */
  fromBody: number
  /** 注入过程内部抛错、原样放行的次数（必须永远是 0）。 */
  errors: number
}

/** 校验失败时抛出；配置写错要响，不要静默不干活。 */
export class SessionHeaderConfigError extends Error {}

/** 合法头名：小写字母开头，只允许字母、数字与连字符。 */
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,89}$/

/**
 * 第三方插件不该改写的头名。挡的不是 HTTP 规范的 forbidden 列表，而是
 * 「改了就会影响鉴权、跨域或连接本身」那几个 —— 本插件只加自己的会话头。
 */
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'host', 'content-length',
  'content-type', 'connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding',
  'upgrade', 'expect', 'origin', 'referer', 'date', 'if-match', 'if-none-match',
])

/**
 * Harness 自己的归因头族。官方 deepseek 路由是成套发的
 * （user-id + session-id + compact），第三方只补其中一个会留下「半套归因」
 * 的畸形流量，且可能冒领不属于它的信任，所以直接拒绝。
 */
const RESERVED_PATTERN = /^x-deepseek-harness-/

/** 可打印、无换行的头部值；空值一律拒绝（宁可不加，也不加一个空头）。 */
function isSafeValue(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return value === value.trim()
}

/** 校验单个头名并归一为小写。 */
function normalizeName(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new SessionHeaderConfigError(field + ' must be a string')
  const name = value.toLowerCase()
  if (!NAME_PATTERN.test(name)) {
    throw new SessionHeaderConfigError(field + ' "' + value + '" is not a header name this plugin accepts;'
      + ' use a lowercase hyphenated token')
  }
  if (FORBIDDEN_NAMES.has(name)) {
    throw new SessionHeaderConfigError(field + ' "' + name + '" is an authentication or transport header;'
      + ' refusing to touch it')
  }
  if (RESERVED_PATTERN.test(name)) {
    throw new SessionHeaderConfigError(field + ' "' + name + '" belongs to the harness attribution family'
      + ' that the official provider route sends as a set; a third-party stamp would misattribute traffic')
  }
  return name
}

/** 插件配置的字段全集，用于拒绝拼错的键。 */
const CONFIG_KEYS: readonly string[] = [
  'enabled', 'headerName', 'extraHeaders', 'overwrite', 'bodyFallback', 'debug',
]

const DEFAULTS: InjectorConfig = {
  enabled: true,
  headerName: DEFAULT_HEADER_NAME,
  extraHeaders: [],
  overwrite: false,
  bodyFallback: true,
  debug: false,
}

/**
 * 校验来自组合层的原始配置并补齐默认值。
 * @param raw - 未校验的配置对象。
 * @returns 生效策略。
 * @throws {SessionHeaderConfigError} 未知键、类型不符、头名非法或头名保留。
 */
export function resolveConfig(raw: Record<string, unknown> = {}): InjectorConfig {
  const unknown = Object.keys(raw).filter(key => !CONFIG_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new SessionHeaderConfigError('unknown config key(s): ' + unknown.join(', ')
      + '; accepted: ' + CONFIG_KEYS.join(', '))
  }
  const flag = (key: 'enabled' | 'overwrite' | 'bodyFallback' | 'debug'): boolean | undefined => {
    const value = raw[key]
    if (value === undefined) return undefined
    if (typeof value !== 'boolean') throw new SessionHeaderConfigError(key + ' must be a boolean')
    return value
  }
  const enabled = flag('enabled')
  const overwrite = flag('overwrite')
  const bodyFallback = flag('bodyFallback')
  const debug = flag('debug')

  const headerName = raw.headerName === undefined ? DEFAULTS.headerName : normalizeName(raw.headerName, 'headerName')
  const rawExtras = raw.extraHeaders
  if (rawExtras !== undefined && !Array.isArray(rawExtras)) {
    throw new SessionHeaderConfigError('extraHeaders must be an array of header names')
  }
  const extraHeaders: string[] = []
  for (const entry of rawExtras ?? []) {
    const name = normalizeName(entry, 'extraHeaders[]')
    if (name === headerName || extraHeaders.includes(name)) continue
    extraHeaders.push(name)
  }
  return {
    enabled: enabled ?? DEFAULTS.enabled,
    headerName,
    extraHeaders,
    overwrite: overwrite ?? DEFAULTS.overwrite,
    bodyFallback: bodyFallback ?? DEFAULTS.bodyFallback,
    debug: debug ?? DEFAULTS.debug,
  }
}

/**
 * 从一段请求体里认出「这是一次模型调用」并取出可当会话 id 的字段。
 *
 * 只在调用作用域丢失时使用。判据故意收紧：必须同时有 string model 和
 * messages/input 数组 —— 同进程里的 GitHub API、npm、遥测出口不会命中。
 *
 * @param body - 请求体。
 * @returns 命中的会话 id，或 undefined。
 */
export function sessionIdFromBody(body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined
  // 大请求体很常见，但解析成本要封顶：认不出就当没有。
  if (body.length === 0 || body.length > 4194304) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  const isModelCall = typeof record.model === 'string'
    && (Array.isArray(record.messages) || Array.isArray(record.input))
  if (!isModelCall) return undefined
  const key = record.prompt_cache_key
  return typeof key === 'string' && isSafeValue(key) ? key : undefined
}

/** 一次 fetch 的目标信息（从 Request 或 (url, init) 两种形态里抠出来）。 */
interface Target {
  url: string
  method: string
  /** Request 形态：头挂在 Request 上，可以就地补。 */
  request: { url: string; method: string; headers: Headers } | undefined
}

/** 认出一个 fetch 调用的 url / method / 可改写头容器。 */
function readTarget(input: unknown, init: { method?: string } | undefined): Target | undefined {
  const RequestCtor = globalThis.Request
  if (typeof RequestCtor === 'function' && input instanceof RequestCtor) {
    const request = input as unknown as { url: string; method: string; headers: Headers }
    if (typeof request.url !== 'string' || typeof request.headers !== 'object') return undefined
    return { url: request.url, method: String(request.method ?? 'GET').toUpperCase(), request }
  }
  let url: string
  if (typeof input === 'string') url = input
  else if (input instanceof URL) url = input.href
  else {
    const nested = (input as { url?: unknown } | undefined)?.url
    if (typeof nested !== 'string') return undefined
    url = nested
  }
  return { url, method: String(init?.method ?? 'GET').toUpperCase(), request: undefined }
}

/** 可改写的 fetch 第二参数（结构子集，避免绑死 DOM/node 的类型差异）。 */
export interface FetchInitLike {
  method?: string
  headers?: unknown
  body?: unknown
  [key: string]: unknown
}

/**
 * 会话头注入器：持有作用域存储、计数与策略。
 */
export class SessionHeaderInjector {
  private readonly store = new AsyncLocalStorage<RequestScope>()
  private readonly prepared = new WeakSet<RequestScope>()

  /** 只读的运行计数，用于自检与卸载时汇报。 */
  readonly counters: InjectorCounters = { seen: 0, injected: 0, already: 0, missing: 0, fromBody: 0, errors: 0 }

  constructor(readonly config: InjectorConfig) {}

  /**
   * 把一次 'llm/stream' 下游链装进作用域。
   *
   * 两头都要包：next() 可能当场就发起 fetch（openai SDK 的 stream 内部是立即
   * 执行的异步函数），也可能是消费到第一个 chunk 时才发；所以既在 store.run 里
   * 调用 next()，也把返回的迭代器逐次包回作用域。
   *
   * @param scope - 本次调用的会话身份。
   * @param start - 下游链构造器。
   * @returns 行为不变、但带作用域的流。
   */
  trace<T>(scope: RequestScope, start: () => AsyncIterable<T>): AsyncIterable<T> {
    const store = this.store
    const source = store.run(scope, start)
    return {
      [Symbol.asyncIterator](): AsyncIterator<T> {
        const inner = source[Symbol.asyncIterator]()
        return {
          next: () => store.run(scope, () => inner.next()),
          return: (value?: unknown) => store.run(scope, async () => {
            const result = inner.return === undefined ? undefined : await inner.return(value)
            return result ?? { done: true as const, value: undefined as T }
          }),
          throw: (error?: unknown) => store.run(scope, async () => {
            const result = inner.throw === undefined ? undefined : await inner.throw(error)
            return result ?? { done: true as const, value: undefined as T }
          }),
        }
      },
    }
  }

  /** 当前调用作用域；取不到说明这次 fetch 不在模型请求链上。 */
  current(): RequestScope | undefined {
    return this.store.getStore()
  }

  /** 使用官方的每请求身份写头；不保存请求或 Headers。 */
  prepareHeaders(request: HeaderRequest, headers: Headers): void {
    const scope = this.current()
    if (scope !== undefined && scope.sessionId === request.sessionId
      && scope.provider === request.provider && scope.model === request.model) {
      this.prepared.add(scope)
    }
    this.counters.seen += 1
    if (request.sessionId === undefined || !isSafeValue(request.sessionId)) {
      this.counters.missing += 1
      return
    }
    try {
      this.stamp(headers, request.sessionId)
    } catch {
      this.counters.errors += 1
    }
  }

  /**
   * 给一次 fetch 调用补会话头。
   *
   * 永不抛错：任何意外都记一次 errors 并原样放行 —— 一个附加头没有资格
   * 让用户的模型请求失败。
   *
   * @param input - fetch 第一参数。
   * @param init - fetch 第二参数。
   * @returns 可能被改写过的 input / init。
   */
  decorate(input: unknown, init?: FetchInitLike): { input: unknown; init: FetchInitLike | undefined } {
    try {
      return this.decorateInner(input, init)
    } catch {
      this.counters.errors += 1
      return { input, init }
    }
  }

  private decorateInner(input: unknown, init?: FetchInitLike): { input: unknown; init: FetchInitLike | undefined } {
    const scope = this.current()
    if (scope !== undefined && this.prepared.has(scope)) {
      return { input, init }
    }
    const target = readTarget(input, init)
    if (target === undefined) return { input, init }
    if (target.method !== 'POST') return { input, init }
    let protocol: string
    try {
      protocol = new URL(target.url).protocol
    } catch {
      return { input, init }
    }
    if (protocol !== 'http:' && protocol !== 'https:') return { input, init }
    this.counters.seen += 1

    let sessionId = scope !== undefined && isSafeValue(scope.sessionId) ? scope.sessionId : undefined
    if (sessionId === undefined) {
      const fromBody = this.config.bodyFallback ? sessionIdFromBody(init?.body) : undefined
      if (fromBody === undefined) {
        // 不是模型调用，或者模型调用没带会话 id —— 什么都不做。
        if (scope !== undefined) this.counters.missing += 1
        return { input, init }
      }
      this.counters.fromBody += 1
      sessionId = fromBody
    }

    if (target.request === undefined) {
      // 头的来源形态交给 Headers 构造函数自己校验，不额外命名 DOM 侧的类型。
      const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0])
      const added = this.stamp(headers, sessionId)
      return added ? { input, init: { ...init, headers } } : { input, init }
    }

    // Request 形态：就地补头，避免重建 Request 去搬运它的流式 body。
    this.stamp(target.request.headers, sessionId)
    return { input, init }
  }

  /** 两条注入路径共用头名、覆盖和计数策略。 */
  private stamp(headers: Headers, sessionId: string): boolean {
    let added = false
    for (const name of [this.config.headerName, ...this.config.extraHeaders]) {
      if (headers.has(name) && !this.config.overwrite) {
        continue
      }
      headers.set(name, sessionId)
      added = true
    }
    if (added) {
      this.counters.injected += 1
    } else {
      this.counters.already += 1
    }
    return added
  }

  /** 一行摘要，供激活与卸载日志复用。 */
  summary(): string {
    const counters = this.counters
    return 'seen=' + counters.seen + ' injected=' + counters.injected + ' already=' + counters.already
      + ' fromBody=' + counters.fromBody + ' missing=' + counters.missing + ' errors=' + counters.errors
  }
}
