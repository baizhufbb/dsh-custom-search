/**
 * dsh-custom-search
 * 
 * 原地拦截并接管 DeepSeek Harness 官方的 web-search-deepseek 提供方：
 * 1. 保留官方前端 Web UI 的「网页搜索」设置卡片；
 * 2. 读取配置好的 baseURL 与 apiKey；
 * 3. 彻底去掉写死的 `/messages` 强加逻辑，支持用户配置的任意完整 URL；
 * 4. 【双协议全自动兼容】：
 *    - 若为官方 DeepSeek 或第三方大模型代理（以 /messages 结尾或包含 api.deepseek.com）：
 *      自动走官方原生 Messages 大模型对话与工具解析协议，并自动消除重复拼接；
 *    - 若为独立搜索引擎（如 Tavily、SearXNG 等各种 /search 完整端点）：
 *      自动走通用 REST 搜索协议，直接原封不动请求该完整 URL，发送 query 并解析网页列表。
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

    let apiKey = options.apiKey
    if (!apiKey && typeof options.resolveApiKey === 'function') {
      try {
        apiKey = await options.resolveApiKey()
      } catch {
        apiKey = undefined
      }
    }
    if (!apiKey) {
      apiKey = process.env.SEARCH_API_KEY || process.env.TAVILY_API_KEY || process.env.DEEPSEEK_API_KEY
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

    const response = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        query: request.query,
        ...(apiKey ? { api_key: apiKey } : {}),
        max_results: request.maxResults || options.maxUses || 5,
      }),
      signal,
    })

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

  ctx.logger?.info?.('[dsh-custom-search] 官方搜索提供方已就绪：双协议全自动自适应拦截已生效')
}
