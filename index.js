/**
 * dsh-custom-search
 *
 * 原地拦截并接管 DeepSeek Harness 官方的 web-search-deepseek 提供方：
 * 1. 保留官方前端 Web UI 的「网页搜索」设置卡片；
 * 2. 凭据完全走官方的 `options.authorize(endpoint, signal)` 异步授权通道；
 * 3. 彻底去掉写死的 `/messages` 强加逻辑，支持用户配置的任意完整 URL；
 * 4. 【双协议全自动兼容】：
 *    - 若为官方 DeepSeek 或第三方大模型代理（以 /messages 结尾或包含 api.deepseek.com）：
 *      自动走官方原生 Messages 大模型对话与工具解析协议，并自动消除重复拼接；
 *    - 若为独立搜索引擎（如 Tavily、SearXNG 等各种 /search 完整端点）：
 *      自动走通用 REST 搜索协议，直接原封不动请求该完整 URL，发送 query 并解析网页列表。
 *
 * 凭据约定（与官方 DeepSeekSearchProvider.authHeaders 一致）：
 *   authorize() 释放的凭据优先，且只通过它返回的 headers 发送；
 *   其次才用配置里的字面量 apiKey；两者都没有则报缺凭据错误。
 *   不再读取任何环境变量，也不再探测 resolveApiKey。
 */

import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-custom-search'
export const inject = ['web']

async function loadOfficialModule() {
  // 1. 标准导入尝试
  try {
    return await import('@deepseek-ai/dsh-web-search-deepseek')
  } catch {}

  // 2. 候选路径多层解析（兼容 profile 本地、用户主目录与全局 npm 环境）
  const home = os.homedir()
  const candidateBasePaths = [
    process.cwd(),
    path.join(home, '.dsh', 'profiles', 'web', 'package.json'),
    path.join(home, '.dsh', 'profiles', 'default', 'package.json'),
  ]

  if (process.platform === 'win32' && process.env.APPDATA) {
    candidateBasePaths.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  } else {
    candidateBasePaths.push(
      '/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json',
      '/usr/lib/node_modules/@deepseek-ai/dsh/package.json',
    )
  }

  for (const base of candidateBasePaths) {
    try {
      const req = createRequire(base)
      const resolved = req.resolve('@deepseek-ai/dsh-web-search-deepseek')
      return await import(pathToFileURL(resolved).href)
    } catch {}
  }
  return null
}

/** 候选取消信号合并：任一触发即中止本次请求。 */
function liveSignal(signal, revoked) {
  if (signal === undefined) return revoked
  if (revoked === undefined) return signal
  return AbortSignal.any([signal, revoked])
}

/** 已取消的搜索不再发起请求。 */
function throwIfAborted(signal) {
  if (signal?.aborted === true) throw signal.reason ?? new Error('dsh-custom-search: search aborted')
}

/**
 * 解析一次搜索要用的凭据，顺序与官方实现一致：
 * authorize 释放的凭据优先，其次字面量 apiKey，都没有则报错。
 * @param {object} options 官方 provider 本次操作的配置快照
 * @param {string} endpoint 实际要请求的完整搜索端点
 * @param {AbortSignal|undefined} signal 取消信号
 */
async function resolveSearchAuth(options, endpoint, signal) {
  const { authorize, apiKey } = options

  if (typeof authorize === 'function') {
    const released = await authorize(endpoint, signal)
    if (released !== undefined) return released
  }
  throwIfAborted(signal)

  if (typeof apiKey === 'string' && apiKey.length > 0) {
    return {
      kind: 'api-key',
      headers: { 'x-api-key': apiKey, authorization: `Bearer ${apiKey}` },
    }
  }

  const ref = options.apiKeyEnv ?? 'DEEPSEEK_API_KEY'
  throw new Error(
    `dsh-custom-search: 搜索端点 "${endpoint}" 没有可用凭据；`
    + `请通过凭据服务保存 "${ref}"，或在 web-search-deepseek 配置里写一个字面量 "apiKey"`,
  )
}

export async function apply(ctx) {
  const mod = await loadOfficialModule()
  if (!mod || !mod.DeepSeekSearchProvider || !mod.DeepSeekSearchProvider.prototype) {
    ctx.logger?.warn?.('[dsh-custom-search] 未能找到 DeepSeekSearchProvider 原型，跳过原地拦截')
    return
  }

  const DeepSeekSearchProvider = mod.DeepSeekSearchProvider
  const originalSearch = DeepSeekSearchProvider.prototype.search

  // 原地覆写 search 方法
  DeepSeekSearchProvider.prototype.search = async function (request, signal) {
    let options
    try {
      options = typeof this.resolveOptions === 'function' ? this.resolveOptions() : {}
    } catch {
      options = {}
    }

    const targetUrl = (options.baseURL || '').trim()

    // ─────────────────────────────────────────────────────────────
    // 分支 1：大模型 Messages 协议（官方 DeepSeek、留空、或以 /messages 结尾的代理端点）
    // ─────────────────────────────────────────────────────────────
    const isMessagesProtocol = !targetUrl
      || targetUrl === 'https://api.deepseek.com/anthropic/v1'
      || targetUrl.includes('api.deepseek.com')
      || targetUrl.endsWith('/messages')

    if (isMessagesProtocol) {
      // 如果用户填写的自定义中转代理已经自带了 /messages，临时将 baseURL 尾部去除
      // 避免官方原本代码拼接后产生 .../messages/messages 的重复路径错误
      if (targetUrl.endsWith('/messages')) {
        const strippedBase = targetUrl.slice(0, -'/messages'.length).replace(/\/+$/, '')
        const proxyThis = Object.create(this)
        proxyThis.resolveOptions = () => ({ ...options, baseURL: strippedBase })
        ctx.logger?.info?.(`[dsh-custom-search] 命中 Messages 大模型协议端点，已消除重复拼接: ${targetUrl}`)
        return originalSearch.call(proxyThis, request, signal)
      }

      // 官方原版或留空默认：直接放行原生逻辑
      return originalSearch.call(this, request, signal)
    }

    // ─────────────────────────────────────────────────────────────
    // 分支 2：通用独立搜索引擎协议（用户配置的任意完整 URL，如 Tavily、SearXNG 等）
    // ─────────────────────────────────────────────────────────────
    ctx.logger?.info?.(`[dsh-custom-search] 命中独立搜索引擎协议，直接访问完整全称 URL: ${targetUrl} (query: ${request.query})`)

    // 凭据走官方异步授权通道：authorize 优先，其次字面量 apiKey
    const auth = await resolveSearchAuth(options, targetUrl, signal)
    throwIfAborted(signal)

    const live = liveSignal(signal, auth.revoked)

    let response
    try {
      response = await fetch(targetUrl, {
        method: 'POST',
        // 带凭据的请求不跟随重定向，避免把凭据转发到另一个源
        redirect: 'error',
        headers: {
          ...auth.headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: request.query,
          max_results: request.maxResults || options.maxUses || 5,
        }),
        signal: live,
      })
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason ?? error
      throw error
    }

    // 账号登录的凭据被端点拒绝时，按官方约定让它失效
    if (response.status === 401 && auth.kind === 'account') {
      try {
        await auth.reject?.()
      } catch {
        /* 失效动作失败由下面的 HTTP 状态一并报告 */
      }
    }

    if (!response.ok) {
      const errBody = await response.text()
      throw new Error(`搜索端点请求失败 [${response.status}]: ${errBody}`)
    }

    const data = await response.json()

    // 通用结果多态映射（兼容主流搜索引擎常见的列表字段：results / sources / items / data 或数组自身）
    const rawList = Array.isArray(data)
      ? data
      : (data.results || data.sources || data.items || data.data || [])

    const sources = rawList.map((item) => ({
      url: item.url || item.link || item.href || '',
      title: item.title || item.name || item.url || item.link || '',
      snippet: item.content || item.snippet || item.body || item.text || item.description || '',
      publishedAt: item.published_date || item.publishedDate || item.publishedAt || item.date,
    }))

    return {
      content: data.answer || data.content || data.summary || undefined,
      sources,
      truncated: false,
    }
  }

  ctx.logger?.info?.('[dsh-custom-search] 官方搜索提供方已就绪：双协议全自动自适应拦截已生效（凭据走 authorize 通道）')
}
