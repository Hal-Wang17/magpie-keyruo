import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as entryModule from "../index.mjs"
import * as modelsModule from "../models.mjs"
const pluginFactory = entryModule.default
const { inferModelProtocol, modelEntry, UA_PRESETS } = modelsModule

// Mirror Magpie's pluginFetch URL composition (internal/provider/plugins.go):
// base = TrimRight(firstOf(loader.baseURL, m.URL, pp.API), "/"); rest starts with /v1.
function magpieUpstreamUrl(loaderBase, model, rest) {
  const base = String(loaderBase || model.api?.url || "").replace(/\/+$/, "")
  if (rest.startsWith("/models/")) return base + rest
  if (rest.startsWith("/v1/")) return base + rest.slice(3)
  return base + rest
}

test("入口导出只包含原有插件工厂/默认导出，未新增辅助函数导出", () => {
  const fns = Object.entries(entryModule).filter(([, v]) => typeof v === "function").map(([k]) => k)
  for (const name of fns) assert.ok(name === "KeyruoPlugin" || name === "default", `unexpected function export: ${name}`)
})

test("按模型家族识别原生协议与版本化 base URL", () => {
  assert.equal(inferModelProtocol("claude-sonnet-4-6"), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("anthropic/claude-opus-4-6"), "@ai-sdk/anthropic")
  assert.equal(inferModelProtocol("gemini-3.1-pro"), "@ai-sdk/google")
  assert.equal(inferModelProtocol("models/gemini-3-flash"), "@ai-sdk/google")
  assert.equal(inferModelProtocol("gpt-6.1-sol"), "@ai-sdk/openai")
  assert.equal(inferModelProtocol("codex-mini-latest"), "@ai-sdk/openai")
  assert.equal(inferModelProtocol("deepseek-v4-flash"), "@ai-sdk/openai")

  const claude = modelEntry({ id: "claude-sonnet-4-6" }, "https://example.test/v1")
  assert.equal(claude.api.npm, "@ai-sdk/anthropic")
  assert.equal(claude.provider.npm, "@ai-sdk/anthropic")
  assert.equal(claude.api.url, "https://example.test/v1")
  assert.equal(claude.provider.api, "https://example.test/v1")

  const gemini = modelEntry({ id: "models/gemini-3.1-pro" }, "https://example.test/v1")
  assert.equal(gemini.api.npm, "@ai-sdk/google")
  assert.equal(gemini.api.id, "gemini-3.1-pro")
  assert.equal(gemini.api.url, "https://example.test/v1beta")
  assert.equal(gemini.provider.npm, "@ai-sdk/google")
  assert.equal(gemini.provider.api, "https://example.test/v1beta")

  const gpt = modelEntry({ id: "gpt-6.1-sol" }, "https://example.test/v1")
  assert.equal(gpt.api.npm, "@ai-sdk/openai")
  assert.equal(gpt.api.url, "https://example.test/v1")
})

test("config 钩子两条读取约定（provider.npm/api 与 api.npm/url）一致且不含裸 /messages 陷阱", async () => {
  const hooks = await pluginFactory({ client: {} }, { baseUrl: "https://example.test/v1" })
  const cfg = {}
  await hooks.config(cfg)
  const declared = cfg.provider["keyruo"].models
  for (const id of ["gpt-6-astra", "gpt-6.1-sol"]) {
    assert.equal(declared[id].provider.npm, declared[id].api.npm)
    assert.equal(declared[id].provider.api, declared[id].api.url)
  }
})

test("loader 按原生协议发出正确最终 URL、鉴权头、分组 Key 与客户端身份", async () => {
  const seen = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString("utf8")
    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : String(v)
    seen.push({ method: req.method, url: req.url, headers, raw, body: raw ? JSON.parse(raw) : undefined })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "resp_1", object: "response", model: "ok", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyruo-proto-"))
  try {
    const hooks = await pluginFactory({ client: {}, directory: dir }, { baseUrl: origin + "/v1" })
    assert.equal(hooks.auth.loader !== undefined, true)
    const metadata = {
      groups: [{ id: 1, name: "gpt", rate: 1 }, { id: 2, name: "claude", rate: 1, platform: "anthropic" }, { id: 3, name: "gemini", rate: 1, platform: "gemini" }],
      groupKeys: { 1: "sk-group-gpt", 2: "sk-group-claude", 3: "sk-group-gemini" },
      modelGroups: { "gpt-6.1-sol": 1, "claude-sonnet-4-6": 2, "gemini-3.1-pro": 3 },
      primaryGroup: 1,
    }
    const auth = { type: "api", key: "sk-main-fallback", metadata }
    const ldr = await hooks.auth.loader(async () => auth)
    assert.equal(ldr.baseURL, undefined)

    // 1. Responses
    const respModel = { api: modelEntry({ id: "gpt-6.1-sol" }, origin + "/v1").api }
    const r1 = magpieUpstreamUrl(ldr.baseURL, respModel, "/v1/responses")
    await ldr.fetch(r1, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer stale" },
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, input: "hi" }),
    })
    assert.equal(seen.at(-1).url, "/v1/responses")
    assert.equal(seen.at(-1).headers.authorization, "Bearer sk-group-gpt")
    assert.ok(seen.at(-1).headers.authorization === "Bearer sk-group-gpt")

    // 2. Anthropic Messages
    const claudeModel = { api: modelEntry({ id: "claude-sonnet-4-6" }, origin + "/v1").api }
    const r2 = magpieUpstreamUrl(ldr.baseURL, claudeModel, "/v1/messages")
    assert.equal(r2, origin + "/v1/messages")
    await ldr.fetch(new Request(r2, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    }))
    assert.equal(seen.at(-1).url, "/v1/messages")
    assert.equal(seen.at(-1).headers["x-api-key"], "sk-group-claude")
    assert.equal(seen.at(-1).headers.authorization, "Bearer sk-group-claude")
    assert.equal(seen.at(-1).headers["anthropic-version"], "2023-06-01")
    assert.ok(seen.at(-1).headers["user-agent"].startsWith("claude-cli/"))
    
    assert.ok(JSON.stringify(seen.at(-1).body.system).includes("You are Claude Code"))
    // Claude native body must NOT have been rewritten into Responses input
    assert.ok(Array.isArray(seen.at(-1).body.messages))
    assert.equal(seen.at(-1).body.input, undefined)

    // 3. Gemini native streamGenerateContent (body has NO model; key must come from URL path; /v1/models rewritten to /v1beta)
    const gemModel = modelEntry({ id: "gemini-3.1-pro" }, origin + "/v1").api
    assert.equal(gemModel.npm, "@ai-sdk/google")
    const r3wrong = origin + "/v1/models/gemini-3.1-pro:streamGenerateContent?alt=sse"
    await ldr.fetch(r3wrong, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    })
    assert.equal(seen.at(-1).url, "/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse")
    assert.equal(seen.at(-1).headers["x-goog-api-key"], "sk-group-gemini")
    assert.ok(Array.isArray(seen.at(-1).body.contents))
    assert.equal(seen.at(-1).body.input, undefined)

    // 4. Chat Completions (passthrough when supported by upstream)
    await ldr.fetch(origin + "/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-unmapped-chat-test", messages: [{ role: "user", content: "ping" }] }),
    })
    assert.equal(seen.at(-1).url, "/v1/chat/completions")
    assert.ok(Array.isArray(seen.at(-1).body.messages))
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("groups() 纳入 openai/anthropic/gemini 分组并过滤其他平台与非 active 分组", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify([
      { id: 1, name: "gpt", status: "active", platform: "openai", rate_multiplier: 1 },
      { id: 2, name: "claude", status: "active", platform: "anthropic", rate_multiplier: 1.2 },
      { id: 3, name: "gemini", status: "active", platform: "gemini", rate_multiplier: 0.8 },
      { id: 4, name: "legacy", status: "active", rate_multiplier: 1 },
      { id: 5, name: "other", status: "active", platform: "video", rate_multiplier: 1 },
      { id: 6, name: "off", status: "inactive", platform: "anthropic", rate_multiplier: 1 },
    ]))
  })
  await new Promise(r => server.listen(0, "127.0.0.1", r))
  const origin = "http://127.0.0.1:" + server.address().port
  try {
    const { siteClient } = await import("../client.mjs")
    const api = siteClient(origin, origin + "/v1")
    const groups = await api.groups("panel-token")
    assert.deepEqual(groups.map(g => g.id), [1, 2, 3, 4])
    assert.equal(groups[1].platform, "anthropic")
    assert.equal(groups[2].platform, "gemini")
  } finally {
    await new Promise(r => server.close(r))
  }
})
