import { readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { openBrowserSession } from "./browser.mjs"
import { amount, parseSession, siteClient } from "./client.mjs"
import { modelRecordCount, normalizeResponses, packHistory } from "./history.mjs"
import { credentialHash, createToolProbe, MODEL_SPECS, modelEntry, UA_PRESETS } from "./models.mjs"
import { inspectStream } from "./stream-limits.mjs"
import { createLimitStore, limitScope, turnFeedback } from "./turn-limits.mjs"
import { passwordLogin, passwordPrompts, webSessions } from "./session.mjs"
import {
  parseTelegramSessionCredentials,
  telegramApp,
  telegramAppPrompts,
  telegramCredentials,
  telegramPrompts,
  telegramSessionInputPrompts,
  verifyTelegram,
} from "./telegram-client.mjs"
import { loginPhone, startTelegramLogin } from "./telegram-login.mjs"
import { telegramCheckin } from "./telegram-checkin.mjs"

const PROVIDER = "keyruo"
const DISPLAY_NAME = "KEY RUO"
const PANEL_SITE = "https://keyruo.com"
const API_SITE = "https://api.keyruo.com"
const ICON = `data:image/svg+xml;base64,${readFileSync(new URL("./icon.svg", import.meta.url)).toString("base64")}`
const apiKey = auth => auth.key ?? auth.access ?? ""

export const KeyruoPlugin = async (input = {}, options = {}) => {
  const flag = (key, fallback) => typeof options[key] === "boolean" ? options[key]
    : typeof input.magpie?.option === "function" ? input.magpie.option(PROVIDER, key) : fallback
  const baseUrl = new URL(options.baseUrl ?? `${API_SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? PANEL_SITE).href.replace(/\/+$/, "")
  const userAgent = UA_PRESETS[options.userAgent] ?? options.userAgent
  const api = siteClient(panelBase, baseUrl, userAgent)
  const cache = createLimitStore(input.directory)
  const probe = createToolProbe(baseUrl, userAgent)
  const signingIn = new Map()
  const claims = new Map()
  const routes = new Map()
  const catalogFile = input.directory ? join(input.directory, "keyruo-groups.json") : undefined
  let catalogWrite = Promise.resolve()
  const scopeOf = auth => credentialHash(JSON.stringify([panelBase, apiKey(auth)]))

  const login = passwordLogin(api.panel, panelBase, PANEL_SITE)
  const { refresh, withSession, latest } = webSessions({ provider: PROVIDER, client: input.client, login, renew: api.renew })
  const telegram = telegramCheckin(input.directory ?? input.worktree)

  async function groupRoutes(token, selectedKey, provision, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const usable = keys.filter(key => key.status === "active" && (!key.expires_at || Date.parse(key.expires_at) > Date.now()) &&
      (!key.quota || key.quota_used < key.quota))
    if (selectedKey && !usable.some(key => key.key === selectedKey && groups.some(group => group.id === key.group_id))) {
      throw new Error("填写的 API Key 不属于此账号的有效分组")
    }
    const groupKeys = {}
    for (const group of groups) {
      const existing = usable.find(key => key.group_id === group.id && key.key === selectedKey) ?? usable.find(key => key.group_id === group.id && key.key)
      if (existing) { groupKeys[group.id] = existing.key; continue }
      if (!provision || keys.some(key => key.group_id === group.id)) continue
      const created = await api.panel("/keys", { token, signal, method: "POST", body: { name: `magpie-keyruo-g${group.id}`, group_id: group.id } })
      if (typeof created?.key !== "string" || !created.key) throw new Error("KEY RUO 新建密钥后没有返回 API Key")
      groupKeys[group.id] = created.key
    }
    return { groups, groupKeys }
  }

  async function signIn(session, explicitKey = "", signal, verifiedProfile) {
    const profile = verifiedProfile ?? await api.profile(session.access_token, signal)
    const previous = signingIn.get(profile.id) ?? Promise.resolve()
    const work = previous.catch(() => {}).then(async () => {
      const available = await groupRoutes(session.access_token, explicitKey, !explicitKey && flag("createKeysOnLogin", true), signal)
      const primaryGroup = available.groups.find(group => available.groupKeys[group.id] === explicitKey)?.id ??
        available.groups.find(group => available.groupKeys[group.id])?.id
      if (!primaryGroup) throw new Error("此账号没有可用的分组 Key，请先在网站创建密钥")
      const key = explicitKey || available.groupKeys[primaryGroup]
      await api.models(key, signal)
      routes.delete(scopeOf({ access: key }))
      return {
        type: "success",
        access: key,
        refresh: session.refresh_token,
        expires: session.expires_at,
        panelToken: session.access_token,
        accountId: profile.email,
        metadata: { userId: profile.id, email: profile.email, primaryGroup, ...available },
      }
    })
    signingIn.set(profile.id, work)
    try { return await work } finally { if (signingIn.get(profile.id) === work) signingIn.delete(profile.id) }
  }

  async function signInWithPassword(values, signal, importedTelegram) {
    const { session, profile, saved } = await login(values, signal)
    const telegramAuth = importedTelegram && await verifyTelegram(importedTelegram, signal)
    const signedIn = await signIn(
      { access_token: session.panelToken, refresh_token: session.refresh, expires_at: session.expires },
      String(values.apiKey ?? "").trim(),
      signal,
      profile,
    )
    return { ...signedIn, ...saved, ...(telegramAuth ? { telegram: telegramAuth } : {}) }
  }

  async function cachedGroups(key) {
    if (!catalogFile) return undefined
    let data
    try { data = JSON.parse(await readFile(catalogFile, "utf8")) }
    catch (error) {
      if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined
      throw error
    }
    const entry = data[credentialHash(JSON.stringify([panelBase, key]))]
    if (!entry || !Array.isArray(entry.groups) || typeof entry.modelGroups !== "object") return undefined
    return { ...entry, groupKeys: { [entry.primaryGroup]: key } }
  }

  async function saveGroups(auth, metadata) {
    routes.set(scopeOf(auth), metadata)
    if (auth.panelToken) await input.client?.auth?.set({ path: { id: PROVIDER }, body: { ...latest(auth), metadata } })
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let prior = {}
      try { prior = JSON.parse(await readFile(catalogFile, "utf8")) }
      catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error }
      for (const [group, key] of Object.entries(metadata.groupKeys)) {
        prior[credentialHash(JSON.stringify([panelBase, key]))] = {
          groups: metadata.groups.filter(item => item.id === Number(group)),
          primaryGroup: Number(group),
          modelGroups: Object.fromEntries(Object.entries(metadata.modelGroups).filter(([, value]) => value === Number(group))),
        }
      }
      await mkdir(input.directory, { recursive: true })
      const temporary = `${catalogFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(prior) + "\n", { mode: 0o600 })
      await rename(temporary, catalogFile)
    })
    catalogWrite = pending
    await pending.catch(() => {})
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    if (!auth || !apiKey(auth)) return provider.models
    const savedRoutes = routes.get(scopeOf(auth)) ?? auth.metadata
    const available = auth.panelToken
      ? !refreshCatalog && savedRoutes?.groups && savedRoutes?.groupKeys ? savedRoutes :
        await withSession(auth, token => groupRoutes(token, "", false, signal), signal)
      : (savedRoutes?.groups ? savedRoutes : await cachedGroups(apiKey(auth))) ?? { groups: [], groupKeys: {} }
    const profile = auth.panelToken && available.groups.some(group => group.source === "dedicated")
      ? await withSession(auth, token => api.profile(token, signal), signal) : undefined
    const funded = group => {
      if (!profile) return true
      if (group.source === "dedicated") return profile.dedicatedBalance === undefined || profile.dedicatedBalance > 0
      return profile.balance > 0
    }
    const primary = auth.metadata?.primaryGroup ?? available.primaryGroup
    const groups = [...(available.groups ?? [])].sort((a, b) => Number(funded(b)) - Number(funded(a)) ||
      Number(b.id === primary) - Number(a.id === primary) || a.rate - b.rate)
    const selections = []
    for (const group of groups) {
      const key = available.groupKeys[group.id]
      if (!key) continue
      for (const model of await api.models(key, signal)) {
        if (!selections.some(entry => entry.model.id === model.id)) selections.push({ model, group, key })
      }
    }
    if (!selections.length) {
      for (const model of await api.models(apiKey(auth), signal)) selections.push({ model, key: apiKey(auth) })
    }
    const result = {}
    const queue = [...selections]
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (;;) {
        const selection = queue.shift()
        if (!selection) return
        const support = flag("probeToolSupport", false) ? await probe(selection.key, selection.model.id, signal) : undefined
        result[selection.model.id] = modelEntry(selection.model, baseUrl, selection.group, support, !selection.group || funded(selection.group))
      }
    }))
    const metadata = {
      ...auth.metadata,
      ...available,
      primaryGroup: primary,
      modelGroups: Object.fromEntries(selections.filter(entry => entry.group).map(entry => [entry.model.id, entry.group.id])),
    }
    await saveGroups(auth, metadata)
    return Object.fromEntries(selections.map(entry => [entry.model.id, result[entry.model.id]]))
  }

  async function loader(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return {}
    return {
      // Do not return a fixed baseURL here: each model family declares its own
      // versioned base (…/v1 or …/v1beta) in model.api.url.
      apiKey: apiKey(auth),
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), baseUrl + "/")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "new-api-user"]) headers.delete(name)
        if (url.origin !== new URL(baseUrl).origin) return fetch(request ?? url, { ...init, headers, redirect: "manual" })
        const current = await getAuth()
        const source = init.body ?? (request?.body ? await request.clone().text() : undefined)
        const json = source !== undefined && (typeof source === "string" || source instanceof Uint8Array || source instanceof ArrayBuffer) &&
          !headers.get("content-type")?.includes("multipart")
        let parsed
        if (json) { try { parsed = JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source)) } catch { parsed = undefined } }
        // Gemini native bodies do not repeat `model`; it lives in /models/<id>:<action>.
        const modelFromPath = decodeURIComponent(url.pathname.match(/\/models\/([^:/]+(?:\/[^:/]+)?):/)?.[1] ?? "")
        const modelId = parsed?.model ?? (modelFromPath || undefined)
        const routing = routes.get(scopeOf(current)) ?? current.metadata
        const group = modelId ? routing?.modelGroups?.[modelId] : undefined
        const key = (group ? routing.groupKeys?.[group] : undefined) || apiKey(current)
        if (!key) throw new Error("此模型的分组密钥不可用，请刷新模型列表或重新登录 KEY RUO")
        const method = init.method ?? request?.method ?? (source === undefined ? "GET" : "POST")
        const settings = { ...init, method, signal: init.signal ?? request?.signal, headers, redirect: "manual" }
        const original = parsed && /\/responses\/?$/.test(url.pathname) && "input" in parsed ? normalizeResponses(parsed) : undefined
        if (!original) {
          // Non-Responses families (Anthropic / Gemini / Chat Completions) keep their native wire format.
          const targetUrl = new URL(url)
          const isAnthropic = /\/(?:v1\/)?messages\/?$/i.test(url.pathname)
          const isGemini = /(?:\/v1(?:beta)?)?\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/i.test(url.pathname)
          if (isGemini && !targetUrl.pathname.startsWith("/v1beta/")) {
            targetUrl.pathname = "/v1beta" + targetUrl.pathname.replace(/^\/v1/, "")
          } else if (isAnthropic && !targetUrl.pathname.startsWith("/v1/")) {
            targetUrl.pathname = "/v1" + targetUrl.pathname
          }
          headers.delete("content-length")
          let body = source
          if (isAnthropic) {
            headers.set("x-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
            if (!headers.get("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
            const ua = headers.get("user-agent") ?? ""
            if (!ua.startsWith("claude-cli/")) {
              headers.set("user-agent", userAgent?.startsWith("claude-cli/") ? userAgent : UA_PRESETS.claude)
            }
            // keyruo gates /v1/messages on Claude Code client identity: UA plus a
            // system prompt mentioning Claude Code.
            if (parsed && typeof parsed === "object" && Array.isArray(parsed.messages)) {
              const systemText = typeof parsed.system === "string" ? parsed.system :
                Array.isArray(parsed.system) ? parsed.system.map(part => part?.text ?? "").join("\n") : ""
              if (!systemText.includes("Claude Code")) {
                const identity = { type: "text", text: "You are Claude Code, Anthropic's official CLI tool for Claude." }
                const system = Array.isArray(parsed.system) ? [identity, ...parsed.system] :
                  systemText ? [identity, { type: "text", text: typeof parsed.system === "string" ? parsed.system : "" }] : [identity]
                body = JSON.stringify({ ...parsed, system })
              }
            }
          } else if (isGemini) {
            headers.set("x-goog-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
            if (targetUrl.searchParams.get("alt") === "sse") headers.set("accept", "text/event-stream")
          } else {
            headers.set("authorization", `Bearer ${key}`)
            if (userAgent) headers.set("user-agent", userAgent)
          }
          return fetch(targetUrl, method === "GET" || method === "HEAD" ? { ...settings, body: undefined } : { ...settings, body })
        }
        headers.set("authorization", `Bearer ${key}`)
        // GPT / Codex on these relays expects the official Codex client identity.
        if (!userAgent?.startsWith("codex_cli_rs/")) {
          headers.set("user-agent", UA_PRESETS.codex)
          headers.set("originator", "codex_cli_rs")
        }

        const userScope = limitScope(baseUrl, key, original.model, "user")
        const modelScope = limitScope(baseUrl, key, original.model, "model")
        const packed = async () => ({
          ...original,
          input: !flag("historyPacking", true) || !Array.isArray(original.input) ? original.input :
            packHistory(original.input, { user: await cache.get(userScope), model: await cache.get(modelScope) }),
        })
        let body = await packed()
        let retriedUserAgent = false
        let retriedHistory = false
        for (;;) {
          headers.delete("content-length")
          const sentModels = Array.isArray(body.input) ? modelRecordCount(body.input) : 0
          const remember = async feedback => {
            if (feedback.metric === "user") return cache.remember(userScope, "user", feedback.limit)
            if (feedback.limit === undefined && !sentModels) return
            const budget = feedback.limit === undefined ? Math.max(0, Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) - 5) : Math.max(0, feedback.limit - 5)
            await cache.remember(modelScope, "model", budget)
          }
          const upstream = await fetch(url, { ...settings, body: JSON.stringify(body) })
          const inspected = await inspectStream(upstream, remember, { peek: !retriedHistory || !retriedUserAgent })
          const stream = inspected.response.headers.get("content-type")?.includes("text/event-stream")
          const payload = !stream && (!upstream.ok || upstream.headers.get("content-type")?.includes("json"))
            ? await inspected.response.clone().json().catch(() => undefined) : undefined
          const hasOutput = Boolean(payload?.output?.length || payload?.response?.output?.length)
          const feedback = inspected.feedback ?? (!hasOutput ? turnFeedback(payload) : undefined)
          const code = inspected.code ?? payload?.error?.code
          if (!retriedUserAgent && code === "client_not_allowed" && !hasOutput) {
            retriedUserAgent = true
            headers.set("user-agent", UA_PRESETS.opencode)
            await inspected.response.body?.cancel()
            continue
          }
          if (feedback) await remember(feedback)
          if (!feedback || retriedHistory || hasOutput || !flag("historyPacking", true) || !Array.isArray(original.input)) return inspected.response
          const retry = await packed()
          const count = records => feedback.metric === "model" ? modelRecordCount(records) : records.filter(record => record.role === "user").length
          if (count(retry.input) >= count(body.input)) return inspected.response
          retriedHistory = true
          body = retry
          await inspected.response.body?.cancel()
        }
      },
    }
  }

  async function usage(getAuth) {
    const auth = await getAuth()
    if (!apiKey(auth)) return { error: "账号未登录", windows: [] }
    const [wallet, profile] = await Promise.allSettled([
      api.json(`${baseUrl}/usage?timezone=Asia%2FShanghai`, { token: apiKey(auth) }),
      auth.panelToken ? withSession(auth, token => api.profile(token)) : Promise.resolve(undefined),
    ])
    try {
      const profileValue = profile.status === "fulfilled" ? profile.value : undefined
      if (wallet.status === "rejected" && !profileValue) throw wallet.reason
      const data = wallet.status === "fulfilled" ? wallet.value : undefined
      const balance = data?.balance !== undefined ? amount(data.balance, "余额") : profileValue.balance
      const total = data?.usage?.total?.actual_cost !== undefined ? amount(data.usage.total.actual_cost, "累计消费") : 0
      const quota = data?.quota
      const limited = quota && Number(quota.limit) > 0
      const usedAmount = limited ? amount(quota.used, "已用额度") : total
      const limitAmount = limited ? amount(quota.limit, "额度上限") : balance + total
      const unit = data?.unit ?? "USD"
      const windows = [{
        name: limited ? "密钥额度" : "账户额度",
        ...(limited ? { used: (usedAmount / limitAmount) * 100 } : { balance }),
        amount: usedAmount,
        limit: limitAmount,
        unit,
      }]
      if (data?.usage?.today) {
        const today = data.usage.today
        windows.push({
          name: "今日消费",
          display: `${amount(today.actual_cost, "今日消费").toFixed(4)} ${unit} · ${today.requests} 次请求 · ${today.total_tokens} tokens`,
          aside: true,
        })
      }
      const hasDedicatedGroup = Boolean(auth.metadata?.groups?.some(item => item.source === "dedicated"))
      if (profileValue?.dedicatedBalance !== undefined && (profileValue.dedicatedBalance > 0 || hasDedicatedGroup)) {
        const dedicatedModels = Object.entries(auth.metadata?.modelGroups ?? {}).filter(([, group]) =>
          auth.metadata?.groups?.some(item => item.id === group && item.source === "dedicated")).map(([model]) => model)
        if (dedicatedModels.length) windows[0].notModels = dedicatedModels
        windows.push({
          name: "专属额度",
          balance: profileValue.dedicatedBalance,
          unit: "USD",
          models: dedicatedModels,
          ...(!dedicatedModels.length ? { aside: true } : {}),
        })
      }
      const accountScope = String(auth.metadata?.userId ?? auth.accountId ?? scopeOf(auth))
      if (!auth.panelToken) {
        windows.push({ name: "Telegram 签到", aside: true, display: "需登录网站并连接 Telegram 会话" })
      } else if (!auth.telegram) {
        windows.push({ name: "Telegram 签到", aside: true, display: "需配置 Telegram 会话以领码兑换" })
      } else {
        const state = await telegram.status(auth.telegram, accountScope).catch(() => ({ message: "本地签到记录不可用" }))
        const resetsAt = state.resetsAt ?? state.until
        windows.push({
          name: "Telegram 签到",
          aside: true,
          display: state.message,
          ...(resetsAt ? { resetsAt } : {}),
        })
      }
      return { plan: data?.planName ?? "钱包余额", balance: `${balance.toFixed(2)} ${unit}`, windows }
    } catch (error) {
      return { error: error.message, windows: [] }
    }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth.panelToken) return { outcome: "ineligible", message: "请使用网站账号登录后才能兑换签到码" }
    if (!auth.telegram) return { outcome: "ineligible", message: "请配置 Telegram 会话以连接 @keyruobot 领码兑换" }
    const scope = scopeOf(auth)
    if (claims.has(scope)) return claims.get(scope)
    const accountScope = String(auth.metadata?.userId ?? auth.accountId ?? scope)
    const operation = telegram.run(auth.telegram, {
      accountScope,
      redeem: async (code, signal) => withSession(await getAuth(), token => api.redeem(token, code, signal), signal),
      redeemHistory: async signal => withSession(await getAuth(), token => api.redeemHistory(token, 1, 20, signal), signal),
    })
    claims.set(scope, operation)
    try { return await operation } finally { claims.delete(scope) }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai",
        api: baseUrl,
        models: Object.fromEntries(Object.entries(MODEL_SPECS).map(([id, spec]) => [id, modelEntry({ id, display_name: spec.name }, baseUrl)])),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 300000,
      refresh,
      same(a, b) {
        const idA = a?.metadata?.userId ?? a?.webLogin?.id
        const idB = b?.metadata?.userId ?? b?.webLogin?.id
        if (idA && idB) return String(idA) === String(idB)
        return undefined
      },
      options: [
        { key: "historyPacking", label: "长会话历史封装", description: "仅在遇到明确轮次上限错误时自动归档较早历史并重试一次。", default: true, placement: "top" },
        { key: "createKeysOnLogin", label: "登录时补建分组密钥", description: "网页登录时为尚无密钥的可用分组自动创建 API Key。", default: true, placement: "top" },
        { key: "probeToolSupport", label: "刷新模型时探测工具能力", description: "手动刷新模型列表时发送短请求实测函数调用能力（默认关闭）。", default: false },
      ],
      loader,
      usage,
      checkin,
      methods: [
        {
          type: "oauth",
          label: "KEY RUO 浏览器登录（可选附带 Telegram 会话凭据）",
          prompts: [...telegramPrompts()],
          async authorize(values = {}, { signal } = {}) {
            try {
              const credentials = telegramCredentials(values)
              const verifiedTelegram = credentials && await verifyTelegram(credentials, signal)
              const browser = await openBrowserSession(`${panelBase}/login`, { signal })
              return {
                url: "",
                method: "auto",
                opened: true,
                instructions: "请在独立 Chrome / Edge 窗口登录 KEY RUO，登录后会自动完成。",
                async callback(_code, { signal: callbackSignal } = {}) {
                  try {
                    const session = await browser.session(callbackSignal ?? signal)
                    if (!session) return { type: "failed", error: "未取得 KEY RUO 登录会话" }
                    const signedIn = await signIn(parseSession(JSON.stringify(session)), "", callbackSignal ?? signal)
                    return { ...signedIn, ...(verifiedTelegram ? { telegram: verifiedTelegram } : {}) }
                  } catch (error) {
                    return { type: "failed", error: error.message }
                  } finally {
                    await browser.close().catch(() => {})
                  }
                },
              }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "KEY RUO API Key",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await api.models(key, signal)
              return { type: "success", key, metadata: { keyId: credentialHash(key), ...await cachedGroups(key) } }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "KEY RUO 网页令牌 + Telegram 会话凭据（推荐签到）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）", optional: true },
            { type: "password", key: "apiKey", message: "API Key（留空则复用或创建）", optional: true },
            ...telegramSessionInputPrompts(),
          ],
          async authorize(values, { signal } = {}) {
            try {
              const credentials = parseTelegramSessionCredentials(values)
              const telegramAuth = await verifyTelegram(credentials, signal)
              const signedIn = await signIn(parseSession(values.accessToken, values.refreshToken), String(values.apiKey ?? "").trim(), signal)
              return { ...signedIn, telegram: telegramAuth }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "KEY RUO 网页令牌",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）", optional: true },
            { type: "password", key: "apiKey", message: "API Key（留空则复用或创建）", optional: true },
            ...telegramPrompts(),
          ],
          async authorize(values, { signal } = {}) {
            try {
              const credentials = telegramCredentials(values)
              const telegramAuth = credentials && await verifyTelegram(credentials, signal)
              const signedIn = await signIn(parseSession(values.accessToken, values.refreshToken), String(values.apiKey ?? "").trim(), signal)
              return { ...signedIn, ...(telegramAuth ? { telegram: telegramAuth } : {}) }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "邮箱密码 + Telegram 会话凭据（自动签到兑换）",
          prompts: [...passwordPrompts(), ...telegramSessionInputPrompts()],
          async authorize(values, { signal } = {}) {
            try {
              const credentials = parseTelegramSessionCredentials(values)
              return await signInWithPassword(values, signal, credentials)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "KEY RUO 邮箱密码登录",
          prompts: [...passwordPrompts(), ...telegramPrompts()],
          async authorize(values, { signal } = {}) {
            try {
              const credentials = telegramCredentials(values)
              return await signInWithPassword(values, signal, credentials)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "oauth",
          label: "邮箱密码 + Telegram 签到（扫码或验证码）",
          prompts: [
            ...passwordPrompts(),
            ...telegramAppPrompts(),
            {
              type: "select",
              key: "telegramLoginMode",
              message: "Telegram 登录方式",
              default: "qr",
              options: [{ value: "qr", label: "手机扫码" }, { value: "phone", label: "手机号和验证码" }],
            },
            { type: "text", key: "telegramPhone", message: "Telegram 手机号（含国家区号）", when: { key: "telegramLoginMode", op: "eq", value: "phone" } },
          ],
          async authorize(values, { signal } = {}) {
            try {
              const app = telegramApp(values)
              const phone = loginPhone(values)
              const account = await signInWithPassword(values, signal)
              return await startTelegramLogin(app, account, signal, phone)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
      ],
    },
    provider: { id: PROVIDER, models },
  }
}

export default KeyruoPlugin
