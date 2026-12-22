import { createHash } from "node:crypto"

export const MODEL_SPECS = {
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000 },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000 },
}
export const UA_PRESETS = {
  opencode: "opencode/1.19.6",
  claude: "claude-cli/2.1.327 (external, cli)",
  cline: "Cline/3.0.74",
  cursor: "Cursor/1.0.3",
  omp: "omp/18.22.2",
  pi: "pi/1.5.2 (darwin; node; arm64)",
  kilo: "kilo-code/7.8.27",
  roo: "Roo-Code/3.0.0",
}

export const credentialHash = key => createHash("sha256").update(key).digest("hex")

export function modelEntry(value, baseUrl, group, toolSupport, funded = true) {
  const spec = MODEL_SPECS[value.id]
  const reasoning = Boolean(spec) || value.reasoning === true
  const levels = ["low", "medium", "high", "xhigh", "max"]
  const maximum = levels.indexOf(group?.maxEffort)
  const efforts = maximum >= 0 ? levels.slice(0, maximum + 1) : levels
  const tools = toolSupport ?? (spec ? true : undefined)
  const name = value.display_name ?? spec?.name ?? value.id
  return {
    id: value.id,
    name: `${name}${group ? ` · ${group.rate}×（${group.name}）` : ""}${funded ? "" : "（余额不足）"}`,
    api: { id: value.id, url: baseUrl, npm: "@ai-sdk/openai" },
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

export function createToolProbe(baseUrl, userAgent) {
  const results = new Map()
  const pending = new Map()
  return async (key, model, signal) => {
    const scope = credentialHash(JSON.stringify([baseUrl, key, model]))
    const cached = results.get(scope)
    if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.result
    if (pending.has(scope)) return pending.get(scope)
    const task = (async () => {
      try {
        const response = await fetch(`${baseUrl}/responses`, {
          method: "POST", redirect: "error",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(userAgent ? { "user-agent": userAgent } : {}) },
          body: JSON.stringify({
            model, store: false, max_output_tokens: 64, input: "Call the connectivity_check function with ok=true.",
            tools: [{ type: "function", name: "connectivity_check", description: "Verify tool support", parameters: {
              type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false,
            }, strict: true }], tool_choice: { type: "function", name: "connectivity_check" },
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        })
        const value = await response.json()
        if (response.ok && value.output?.some(item => item.type === "function_call" && item.name === "connectivity_check")) return true
        if (!response.ok && /(?:only supports Chat Completions|tool(?:s| calls?)?.*(?:not supported|unsupported)|does not support.*tool)/i.test(value.error?.message ?? "")) return false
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
