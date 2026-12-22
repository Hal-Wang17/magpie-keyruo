// 使用独立的临时浏览器会话登录 KEY RUO，结束后只清理本次 profile。
import { execFile, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const CHILD_PROXY_PROBE =
  "process.stdout.write(JSON.stringify({https:process.env.HTTPS_PROXY||process.env.https_proxy||'',http:process.env.HTTP_PROXY||process.env.http_proxy||'',all:process.env.ALL_PROXY||process.env.all_proxy||'',no:process.env.NO_PROXY||process.env.no_proxy||''}))"

const browsers = new Set()
process.once("exit", () => {
  for (const browser of browsers) browser.kill("SIGKILL")
})

export function profileRoot(env = process.env, platform = process.platform) {
  if (env.KEYRUO_PROFILE) return env.KEYRUO_PROFILE
  if (platform === "win32") return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "keyruo-browser")
  return join(env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"), "magpie", "keyruo-browser")
}

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.KEYRUO_BROWSER && existsSync(env.KEYRUO_BROWSER)) return env.KEYRUO_BROWSER
  const home = env.HOME || ""
  const candidates = platform === "win32"
    ? [
        join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
        join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
        join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
        join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
      ]
    : platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge"]
  return candidates.find(path => path && existsSync(path)) ?? ""
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolvePort(port))
    })
  })
}

async function pageTarget(port, origin) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
    if (!response.ok) return undefined
    return (await response.json()).find(target => target.type === "page" && target.webSocketDebuggerUrl && new URL(target.url).origin === origin)
  } catch {
    return undefined
  }
}

function evaluate(webSocketUrl, expression) {
  return new Promise((resolveValue, reject) => {
    const socket = new WebSocket(webSocketUrl)
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error("KEY RUO 登录会话读取超时"))
    }, 3000)
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }))
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error("无法读取 KEY RUO 登录会话"))
    }
    socket.onmessage = event => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (message.error) {
        reject(new Error(message.error.message || "无法读取 KEY RUO 登录会话"))
        return
      }
      if (message.result?.exceptionDetails) {
        reject(new Error(message.result.exceptionDetails.exception?.description || "无法读取 KEY RUO 登录会话"))
        return
      }
      resolveValue(message.result?.result?.value)
    }
  })
}

function readEnvVar(env, name) {
  if (!env) return ""
  const direct = env[name] ?? env[name.toLowerCase()]
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  const matched = Object.keys(env).find(key => key.toUpperCase() === name)
  const value = matched ? env[matched] : ""
  return typeof value === "string" ? value.trim() : ""
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
}

export function isMagpieHost(env = process.env, globals = globalThis) {
  return Boolean(
    globals?.[Symbol.for("magpie.spawnedBy")] ||
      globals?.[Symbol.for("magpie.opens")] ||
      Object.keys(env ?? {}).some(key => key.toUpperCase().startsWith("MAGPIE_")),
  )
}

export async function probeChildProxyEnv(signal) {
  const { stdout } = await execFileAsync(process.execPath, ["-e", CHILD_PROXY_PROBE], {
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 16384,
    signal,
  })
  const parsed = JSON.parse(String(stdout ?? "{}").trim() || "{}")
  return {
    https: typeof parsed.https === "string" ? parsed.https.trim() : "",
    http: typeof parsed.http === "string" ? parsed.http.trim() : "",
    all: typeof parsed.all === "string" ? parsed.all.trim() : "",
    no: typeof parsed.no === "string" ? parsed.no.trim() : "",
  }
}

export function parseChromiumProxy(rawProxy) {
  const text = String(rawProxy ?? "").trim()
  if (!text) return null
  let parsed
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)
  } catch {
    return null
  }
  const rawProtocol = parsed.protocol.toLowerCase()
  const protocol = rawProtocol === "socks5h:" ? "socks5:" : rawProtocol === "socks4a:" ? "socks4:" : rawProtocol
  if (!["http:", "https:", "socks5:", "socks4:"].includes(protocol) || !parsed.host) return null
  return {
    server: `${protocol}//${parsed.host}`,
    username: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
  }
}

export async function resolveBrowserProxy(
  url,
  { env = process.env, globals = globalThis, probe = probeChildProxyEnv, signal } = {},
) {
  let target
  try { target = new URL(url) } catch { target = null }
  const magpieHost = isMagpieHost(env, globals)
  if (target && isLoopbackHost(target.hostname)) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  let values = {
    https: readEnvVar(env, "HTTPS_PROXY"),
    http: readEnvVar(env, "HTTP_PROXY"),
    all: readEnvVar(env, "ALL_PROXY"),
    no: readEnvVar(env, "NO_PROXY"),
  }
  if (magpieHost && !values.https && !values.http && !values.all) {
    try {
      values = await probe(signal)
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
    }
  }

  const bypassRules = String(values.no ?? "")
    .split(",")
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => (item === "::1" ? "[::1]" : item))
  if (bypassRules.includes("*")) return { mode: "direct", args: ["--no-proxy-server"] }

  const rawProxy = target?.protocol === "http:"
    ? values.http || values.all || values.https
    : values.https || values.all || values.http
  if (!rawProxy) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  const parsed = parseChromiumProxy(rawProxy)
  if (!parsed) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }
  const bypass = bypassRules.join(";")
  return {
    mode: "proxy",
    server: parsed.server,
    username: parsed.username,
    password: parsed.password,
    bypass,
    args: [`--proxy-server=${parsed.server}`, ...(bypass ? [`--proxy-bypass-list=${bypass}`] : [])],
  }
}

export function browserArgs(directory, port, url, { headless = false, proxyArgs = [] } = {}) {
  return [
    `--user-data-dir=${directory}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    ...proxyArgs,
    "--new-window",
    url,
  ]
}

export async function openBrowserSession(
  url,
  {
    signal,
    root = profileRoot(),
    timeoutMs = 5 * 60 * 1000,
    headless = false,
    env = process.env,
    globals = globalThis,
    probe = probeChildProxyEnv,
  } = {},
) {
  signal?.throwIfAborted()
  const browserPath = findBrowser(env)
  if (!browserPath) throw new Error("未找到 Chrome 或 Edge。请设置 KEYRUO_BROWSER，或使用网页令牌登录")

  const [port, resolvedProxy] = await Promise.all([
    freePort(),
    resolveBrowserProxy(url, { env, globals, probe, signal }),
  ])
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(root)
  const directory = mkdtempSync(join(absoluteRoot, "login-"))
  if (dirname(directory) !== absoluteRoot || !directory.startsWith(absoluteRoot + sep)) throw new Error("临时浏览器目录不在设置的目录内")

  const child = spawn(
    browserPath,
    browserArgs(directory, port, url, { headless, proxyArgs: resolvedProxy.args }),
    { stdio: "ignore", windowsHide: false },
  )
  browsers.add(child)
  let exited = false
  let spawnError
  child.once("error", error => { spawnError = error.message; exited = true })
  child.once("exit", () => { exited = true })

  let closing
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      browsers.delete(child)
      signal?.removeEventListener("abort", abort)
      if (!exited && child.pid && process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      }
      if (!exited) child.kill("SIGTERM")
      await new Promise(resolveDone => {
        if (exited) return resolveDone()
        const timeout = setTimeout(resolveDone, 2000)
        child.once("exit", () => { clearTimeout(timeout); resolveDone() })
      })
      if (!exited) child.kill("SIGKILL")
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })()
    return closing
  }
  const abort = () => { void close() }
  signal?.addEventListener("abort", abort, { once: true })
  if (signal?.aborted) abort()

  return {
    close,
    async session(callbackSignal = signal) {
      const expires = Date.now() + timeoutMs
      while (!exited && Date.now() < expires) {
        callbackSignal?.throwIfAborted()
        if (spawnError) throw new Error(`浏览器无法启动：${spawnError}`)
        try {
          const target = await pageTarget(port, new URL(url).origin)
          if (target) {
            const value = await evaluate(target.webSocketDebuggerUrl,
              '({access_token:localStorage.getItem("auth_token"),refresh_token:localStorage.getItem("refresh_token"),user:localStorage.getItem("auth_user"),expires_at:localStorage.getItem("token_expires_at")})')
            if (typeof value?.access_token === "string" && value.access_token.trim()) {
              let email
              try { email = value.user ? JSON.parse(value.user)?.email : undefined } catch {}
              const expiresAt = Number(value.expires_at)
              return {
                access_token: value.access_token.trim(),
                refresh_token: typeof value.refresh_token === "string" ? value.refresh_token.trim() : "",
                email: typeof email === "string" ? email : undefined,
                expires_at: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
              }
            }
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error
        }
        await new Promise(resolveDelay => setTimeout(resolveDelay, 750))
      }
      return null
    },
  }
}
