const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { join } = require("node:path")
const { test } = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

const { outputText } = ts.transpileModule(
  readFileSync(join(__dirname, "../src/pages/api/contact.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true } }
)

const valid = { name: "Ana", email: "ana@example.com", message: "Hola, me gustaría hablar del proyecto." }

function setup(deliveryError, vercel = false) {
  const sent = []
  const module = { exports: {} }
  const clock = { now: 1_000_000 }
  vm.runInNewContext(outputText, {
    exports: module.exports,
    Date: { now: () => clock.now },
    process: { env: { EMAIL_USER: "test@example.com", EMAIL_PASS: "fake", VERCEL: vercel ? "1" : undefined } },
    console: { error() {} },
    require(name) {
      if (name !== "nodemailer") return require(name)
      return { createTransport: () => ({ async sendMail(mail) {
        if (deliveryError) throw deliveryError
        sent.push(mail)
      } }) }
    },
  })
  async function send({ body = valid, method = "POST", ip = "192.0.2.1", headers = {} } = {}) {
    const reply = { code: 0, headers: {}, body: null }
    await module.exports.default({
      method, body, headers: { "content-type": "application/json", ...headers }, socket: { remoteAddress: ip },
    }, {
      status(code) { reply.code = code; return this },
      setHeader(key, value) { reply.headers[key] = value },
      json(body) { reply.body = body },
    })
    return reply
  }
  return { send, sent, clock }
}

test("sends a valid message to the configured mailbox", async () => {
  const { send, sent } = setup()
  assert.equal((await send()).code, 200)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, "test@example.com")
  assert.equal(sent[0].replyTo, valid.email)
  assert.match(sent[0].text, /hablar del proyecto/)
})

test("rejects malformed, truncated and oversized fields without emailing", async () => {
  const { send, sent } = setup()
  for (const body of [null, [], { ...valid, email: "incorrecto" }, { ...valid, name: "Ana\nLópez" }, { ...valid, message: " " }, { ...valid, message: "a".repeat(2001) }]) {
    assert.equal((await send({ body })).code, 400)
  }
  assert.equal(sent.length, 0)
})

test("requires POST and JSON and rejects a cross-site browser request", async () => {
  const { send, sent } = setup()
  const wrongMethod = await send({ method: "GET" })
  assert.equal(wrongMethod.code, 405)
  assert.equal(wrongMethod.headers.Allow, "POST")
  assert.equal((await send({ headers: { "content-type": "text/plain" } })).code, 415)
  assert.equal((await send({ headers: { "sec-fetch-site": "cross-site" } })).code, 403)
  assert.equal(sent.length, 0)
})

test("the bot trap returns a generic success but sends no mail", async () => {
  const { send, sent } = setup()
  const result = await send({ body: { ...valid, website: "example.com" } })
  assert.equal(result.code, 200)
  assert.equal(result.body.success, true)
  assert.equal(sent.length, 0)
})

test("limits submissions per client and restores capacity after the window", async () => {
  const { send, sent, clock } = setup()
  for (let i = 0; i < 3; i++) assert.equal((await send()).code, 200)
  const limited = await send()
  assert.equal(limited.code, 429)
  assert.ok(Number(limited.headers["Retry-After"]) > 0)
  assert.equal(sent.length, 3)
  assert.equal((await send({ ip: "192.0.2.2" })).code, 200)
  clock.now += 16 * 60_000
  assert.equal((await send()).code, 200)
})

test("uses the platform-provided client IP on Vercel", async () => {
  const { send } = setup(undefined, true)
  const a = { headers: { "x-vercel-forwarded-for": "192.0.2.5" } }
  for (let i = 0; i < 3; i++) assert.equal((await send(a)).code, 200)
  assert.equal((await send(a)).code, 429)
  assert.equal((await send({ headers: { "x-vercel-forwarded-for": "192.0.2.6" } })).code, 200)
})

test("caps the total emails per function instance", async () => {
  const { send, sent } = setup()
  for (let i = 1; i <= 30; i++) assert.equal((await send({ ip: `192.0.2.${i}` })).code, 200)
  assert.equal((await send({ ip: "192.0.2.31" })).code, 429)
  assert.equal(sent.length, 30)
})

test("hides transport details if email delivery fails", async () => {
  const { send } = setup(new Error("internal SMTP detail"))
  const result = await send()
  assert.equal(result.code, 500)
  assert.equal(result.body.success, false)
  assert.doesNotMatch(JSON.stringify(result.body), /internal SMTP detail/)
})
