import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import qrcode from "qrcode-generator"

function html(content, refresh) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    ${refresh ? '<meta http-equiv="refresh" content="2">' : ''}<title>KEY RUO · Telegram 授权</title>
    <style>body{font:16px/1.65 system-ui,sans-serif;color:#17212b;margin:8vh auto;padding:0 24px;max-width:30rem}h1{font-size:1.55rem}img{display:block;max-width:100%;height:auto;image-rendering:pixelated}label,input,button{display:block}input,button{font:inherit;padding:.45rem .75rem;margin:.5rem 0}button{cursor:pointer}</style>
    </head><body><main><h1>KEY RUO · Telegram 授权</h1>${content}</main></body></html>`
}

export async function openTelegramLoginPage(signal) {
  signal.throwIfAborted()
  const path = `/login/${randomBytes(24).toString("hex")}`
  let host, qr, inputRequest, lastField, finished = false
  let content = "<p>正在连接 Telegram…</p>"

  async function handle(req, res) {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    if (req.headers.host !== host || req.url !== path) return res.writeHead(404).end()
    if (req.method === "GET") {
      const view = qr && qr.expires * 1000 > Date.now()
        ? `<p>在已加入 KEY RUO 群组并可使用 @keyruobot 的手机 Telegram 中打开「设置 → 设备 → 连接桌面设备」，扫码并确认登录。</p><img alt="Telegram 登录二维码" src="${qr.image}">`
        : content
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html(view, !inputRequest && !finished))
    }
    if (req.method !== "POST" || req.headers.origin !== `http://${host}` ||
        req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") return res.writeHead(403).end()
    const pending = inputRequest
    if (!pending) return res.writeHead(409).end()
    let length = 0
    const chunks = []
    for await (const chunk of req) {
      length += chunk.length
      if (length > 16384) return res.writeHead(413).end()
      chunks.push(chunk)
    }
    const form = new URLSearchParams(Buffer.concat(chunks).toString())
    if (pending !== inputRequest || form.get("step") !== pending.id) return res.writeHead(409).end()
    const value = form.get(pending.field)
    if (!value?.length || value.length > 1024) return res.writeHead(303, { Location: path }).end()
    inputRequest = undefined
    content = "<p>正在验证…</p>"
    res.writeHead(303, { Location: path }).end()
    pending.resolve(value)
  }

  const server = createServer((req, res) => { void handle(req, res).catch(() => res.destroy()) })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  host = `127.0.0.1:${server.address().port}`
  function close() {
    finished = true
    qr = undefined
    inputRequest?.reject(new Error("Telegram 授权已结束"))
    inputRequest = undefined
    signal.removeEventListener("abort", close)
    server.close()
    server.closeAllConnections()
  }
  signal.addEventListener("abort", close, { once: true })
  if (signal.aborted) { close(); signal.throwIfAborted() }

  function ask(field, label) {
    signal.throwIfAborted()
    if (finished || inputRequest) throw new Error("Telegram 授权步骤已结束")
    qr = undefined
    const id = randomBytes(12).toString("hex")
    const retry = lastField === field ? '<p role="alert">验证失败，请重新输入。</p>' : ''
    lastField = field
    content = `${retry}<form method="post" autocomplete="off"><input type="hidden" name="step" value="${id}"><label>${label}<input name="${field}" type="password" maxlength="1024" required autofocus></label><button>确认登录</button></form>`
    return new Promise((resolve, reject) => { inputRequest = { id, field, resolve, reject } })
  }

  return {
    url: `http://${host}${path}`,
    async showQr({ token, expires }) {
      signal.throwIfAborted()
      if (finished || inputRequest) return
      const image = qrcode(0, "M")
      image.addData(`tg://login?token=${Buffer.from(token).toString("base64url")}`)
      image.make()
      qr = { image: image.createDataURL(6), expires }
      content = "<p>正在刷新二维码…</p>"
    },
    password: () => ask("password", "Telegram 两步验证密码"),
    code(channel) {
      const labels = {
        app: "Telegram 应用内的登录码",
        sms: "Telegram 短信验证码",
        call: "Telegram 语音验证码",
        email: "Telegram 登录邮箱中的验证码",
        smsWord: "Telegram 短信中的单词",
        smsPhrase: "Telegram 短信中的短语",
        missedCall: "Telegram 未接来电的号码数字",
        flashCall: "Telegram 来电号码",
      }
      return ask("code", Object.hasOwn(labels, channel) ? labels[channel] : "Telegram 登录验证码")
    },
    finish(ok) {
      if (finished) return
      finished = true
      qr = undefined
      inputRequest?.reject(new Error("Telegram 授权已结束"))
      inputRequest = undefined
      content = ok ? "<p>Telegram 已授权。请回到 Magpie 查看账号保存结果。</p>" : "<p>授权未完成。请回到 Magpie 查看原因。</p>"
      setTimeout(close, 6000).unref()
    },
  }
}
