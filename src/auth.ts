/**
 * Admin authentication.
 *
 * Browsers log in on the /admin page and get a signed session cookie
 * (HttpOnly, SameSite=Strict, 30 days). The signature is keyed with
 * ADMIN_PASSWORD, so changing the password ends every session. The cookie
 * covers the whole site, so public pages can show private details (source IP,
 * heartbeat payload, monitor settings) to a signed-in viewer.
 *
 * No HTTP Basic auth: browsers cache Basic credentials until they close and
 * resend them, so logging out would not log out.
 */

import type { Env } from './types'

const COOKIE = 'hb_admin'
const SESSION_DAYS = 30

export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false
  return sessionOk(request, env)
}

/**
 * Cookie-authenticated writes must come from our own pages: SameSite=Strict
 * already blocks cross-site cookies, the Origin check backs it up.
 */
export function sameOrigin(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true
  return request.headers.get('Origin') === new URL(request.url).origin
}

export async function passwordMatches(password: string, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false
  const [a, b] = await Promise.all([sha256(password), sha256(env.ADMIN_PASSWORD)])
  return crypto.subtle.timingSafeEqual(a, b)
}

export async function sessionCookie(env: Env): Promise<string> {
  const exp = Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  const value = `${exp}.${await sign(String(exp), env)}`
  return `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_DAYS * 24 * 60 * 60}; HttpOnly; Secure; SameSite=Strict`
}

/** Clears the session; /admin is the path older sessions were issued for */
export function clearedCookies(): string[] {
  return ['/', '/admin'].map((path) => `${COOKIE}=; Path=${path}; Max-Age=0; HttpOnly; Secure; SameSite=Strict`)
}

export async function sha256Hex(s: string): Promise<string> {
  return [...new Uint8Array(await sha256(s))].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sessionOk(request: Request, env: Env): Promise<boolean> {
  const cookie = request.headers.get('Cookie') || ''
  const value = cookie.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
  const [exp, sig] = (value || '').split('.')
  if (!exp || !sig || Number(exp) < Date.now()) return false
  const expected = await sign(exp, env)
  const enc = new TextEncoder()
  const [a, b] = [enc.encode(sig), enc.encode(expected)]
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b)
}

async function sign(message: string, env: Env): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(env.ADMIN_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`admin-session:${message}`))
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256(s: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
}
