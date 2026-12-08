import { isIP } from "node:net"

import type { NextApiRequest, NextApiResponse } from "next"
import nodemailer from "nodemailer"

type Data = { success: boolean; message?: string }

export const config = { api: { bodyParser: { sizeLimit: "16kb" } } }

const windowMs = 15 * 60_000
const maxPerClient = 3
const maxPerInstance = 30
const clients = new Map<string, number>()
let windowEnd = 0
let total = 0

function checkRateLimit(req: NextApiRequest) {
  const now = Date.now()
  if (now >= windowEnd) {
    windowEnd = now + windowMs
    clients.clear()
    total = 0
  }

  // The platform overwrites this header on Vercel. Elsewhere only trust the socket.
  const forwarded = process.env.VERCEL === "1" ? req.headers["x-vercel-forwarded-for"] : undefined
  const ip = typeof forwarded === "string" && isIP(forwarded) ? forwarded : req.socket.remoteAddress
  const client = ip?.replace(/^::ffff:/i, "") ?? "unknown"
  const count = clients.get(client) ?? 0

  if (count >= maxPerClient || total >= maxPerInstance) {
    return Math.max(1, Math.ceil((windowEnd - now) / 1000))
  }

  // Charge before awaiting SMTP so concurrent submissions cannot exceed the cap.
  clients.set(client, count + 1)
  total++
  return 0
}

export default async function handler(req: NextApiRequest, res: NextApiResponse<Data>) {
  res.setHeader("Cache-Control", "no-store")

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST")
    return res.status(405).json({ success: false, message: "Método no permitido." })
  }

  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return res.status(415).json({ success: false, message: "Formato de mensaje no admitido." })
  }

  if (req.headers["sec-fetch-site"] === "cross-site") {
    return res.status(403).json({ success: false, message: "Envía el mensaje desde el formulario." })
  }

  const body: unknown = req.body
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ success: false, message: "Revisa los datos del formulario." })
  }

  const { name, email, message, website } = body as Record<string, unknown>
  if (website !== undefined && website !== "") {
    return res.status(200).json({ success: true })
  }

  const cleanName = typeof name === "string" ? name.trim() : ""
  const cleanEmail = typeof email === "string" ? email.trim() : ""
  const cleanMessage = typeof message === "string" ? message.trim() : ""
  const emailPattern = /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i

  if (
    !cleanName || cleanName.length > 100 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(cleanName) ||
    cleanEmail.length > 254 || !emailPattern.test(cleanEmail) ||
    cleanMessage.length < 10 || cleanMessage.length > 2000
  ) {
    return res.status(400).json({ success: false, message: "Revisa el nombre, el correo y la longitud del mensaje." })
  }

  const retryAfter = checkRateLimit(req)
  if (retryAfter) {
    res.setHeader("Retry-After", String(retryAfter))
    return res.status(429).json({ success: false, message: "Has enviado varios mensajes. Espera unos minutos antes de volver a intentarlo." })
  }

  try {
    const { EMAIL_USER: user, EMAIL_PASS: pass } = process.env
    if (!user || !pass) throw new Error("Missing SMTP configuration")
    const transporter = nodemailer.createTransport({ service: "gmail", auth: { user, pass } })
    await transporter.sendMail({
      from: user,
      to: user,
      replyTo: cleanEmail,
      subject: "Nuevo mensaje del portfolio",
      text: `De: ${cleanName} <${cleanEmail}>\n\n${cleanMessage}`,
    })
    return res.status(200).json({ success: true })
  } catch {
    // Don't log submitted contact data or disclose details of the mail service.
    console.error("Failed to deliver portfolio contact message")
    return res.status(500).json({ success: false })
  }
}
