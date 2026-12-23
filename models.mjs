import { createHash } from "node:crypto"

export const MODEL_SPECS = {
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000 },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000 },
}
export const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  claude: "claude-cli/2.1.357 (external, cli)",
  codex: "codex_cli_rs/0.167.0 (Mac OS 26.6.0; arm64) Apple_Terminal/455",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

export const credentialHash = key => createHash("sha256").update(key).digest("hex")

// Normalize .../v1, .../v1beta or bare origin to the versioned base a given
// AI SDK package appends its path (/messages, /responses, /chat/completions,
// /models/...) to.
export function protocolBaseUrl(baseUrl, version = "v1") {
  const clean = String(baseUrl ?? "").replace(/\/+$/, "")
  const stripped = clean.replace(/\/v1(?:beta)?$/i, "")
  return `${stripped}/${version}`
}

export function geminiVersionedBase(baseUrl) {
  return protocolBaseUrl(baseUrl, "v1beta")
}

export function anthropicVersionedBase(baseUrl) {
  return protocolBaseUrl(baseUrl, "v1")
}

// Each model family speaks its own native wire protocol:
// - Claude   -> @ai-sdk/anthropic        (/v1/messages)
// - Gemini   -> @ai-sdk/google           (/v1beta/models/<id>:streamGenerateContent)
// - OpenAI   -> @ai-sdk/openai           (/v1/responses)
// - Others (DeepSeek / GLM / Kimi / MiniMax / Qwen / Grok ...) -> @ai-sdk/openai-compatible (/v1/chat/completions)
export function inferModelProtocol(modelId, supportedEndpointTypes) {
  const id = String(modelId ?? "").trim()
  const bare = id.replace(/^models\//i, "").split("/").at(-1).toLowerCase()
  const endpoints = Array.isArray(supportedEndpointTypes) ? supportedEndpointTypes.map(t => String(t).toLowerCase()) : []
  if (bare.startsWith("claude") || id.toLowerCase().startsWith("anthropic/")) return "@ai-sdk/anthropic"
  if (bare.startsWith("gemini") || id.toLowerCase().startsWith("google/")) return "@ai-sdk/google"
  if (endpoints.length > 0 && !endpoints.includes("openai")) {
    if (endpoints.includes("anthropic")) return "@ai-sdk/anthropic"
    if (endpoints.includes("gemini")) return "@ai-sdk/google"
  }
  // Upstream returns 400 chat_completions_disabled on /v1/chat/completions, so every
  // non-Claude non-Gemini model (GPT / Codex / Grok / DeepSeek ...) uses OpenAI Responses.
  return "@ai-sdk/openai"
}

export function protocolForModel(modelId, baseUrl, supportedEndpointTypes) {
  const npm = inferModelProtocol(modelId, supportedEndpointTypes)
  const url = npm === "@ai-sdk/google" ? geminiVersionedBase(baseUrl) : anthropicVersionedBase(baseUrl)
  const apiId = npm === "@ai-sdk/google" ? String(modelId).replace(/^models\//i, "") : modelId
  return { npm, url, api: { id: apiId, url, npm }, provider: { npm, api: url } }
}

export function modelEntry(value, baseUrl, group, toolSupport, funded = true) {
  const id = value.id
  const spec = MODEL_SPECS[id]
  const target = protocolForModel(id, baseUrl, value.supported_endpoint_types)
  const isOpenAI = target.npm === "@ai-sdk/openai"
  const reasoning = Boolean(spec) || value.reasoning === true || target.npm === "@ai-sdk/anthropic" || target.npm === "@ai-sdk/google"
  const levels = ["low", "medium", "high", "xhigh", "max"]
  const maximum = levels.indexOf(group?.maxEffort)
  const efforts = maximum >= 0 ? levels.slice(0, maximum + 1) : levels
  const tools = toolSupport ?? (spec || isOpenAI || target.npm === "@ai-sdk/anthropic" ? true : undefined)
  const name = value.display_name ?? spec?.name ?? id
  return {
    id,
    name: `${name}${group ? ` · ${group.rate}×（${group.name}）` : ""}${funded ? "" : "（余额不足）"}`,
    api: target.api,
    provider: target.provider,
    limit: { context: spec?.context ?? 128000, output: spec?.output ?? 32768 },
    reasoning,
    ...(tools === undefined ? {} : { tool_call: tools }),
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      reasoning, temperature: !reasoning, attachment: false,
      ...(tools === undefined ? {} : { toolcall: tools }), input: { text: true }, output: { text: true },
    },
    variants: reasoning ? Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])) : {},
    ...(group ? { rate: group.rate } : {}),
  }
}

export function createToolProbe(baseUrl, userAgent, fetchImpl = globalThis.fetch) {
  const results = new Map()
  const pending = new Map()
  return async (key, model, signal) => {
    // Tool probing uses the Responses API shape; skip non-Responses models
    // instead of sending invalid requests to /responses.
    if (inferModelProtocol(model) !== "@ai-sdk/openai") return undefined
    const scope = credentialHash(JSON.stringify([baseUrl, key, model]))
    const cached = results.get(scope)
    if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.result
    if (pending.has(scope)) return pending.get(scope)
    const task = (async () => {
      try {
        const response = await fetchImpl(`${anthropicVersionedBase(baseUrl)}/responses`, {
          method: "POST", redirect: "error",
          headers: {
            authorization: `Bearer ${key}`, "content-type": "application/json",
            "user-agent": userAgent || UA_PRESETS.codex,
          },
          body: JSON.stringify({
            model, store: false, stream: true, max_output_tokens: 64, input: "Call the connectivity_check function with ok=true.",
            tools: [{ type: "function", name: "connectivity_check", description: "Verify tool support", parameters: {
              type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false,
            }, strict: true }], tool_choice: { type: "function", name: "connectivity_check" },
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        })
        if (!response.ok) {
          const text = await response.text()
          if (/(?:only supports Chat Completions|tool(?:s| calls?)?.*(?:not supported|unsupported)|does not support.*tool)/i.test(text)) return false
          return undefined
        }
        const contentType = response.headers.get("content-type") ?? ""
        if (contentType.includes("text/event-stream")) {
          const text = await response.text()
          return text.includes('"type":"function_call"') || text.includes('"type": "function_call"') ? true : undefined
        }
        const value = await response.json()
        if (value.output?.some(item => item.type === "function_call" && item.name === "connectivity_check")) return true
        return undefined
      } catch (error) {
        if (signal?.aborted) throw error
        return undefined
      }
    })()
    pending.set(scope, task)
    try {
      const result = await task
      if (result !== undefined) results.set(scope, { at: Date.now(), result })
      return result
    } finally { pending.delete(scope) }
  }
}
