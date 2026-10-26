/**
 * Admin authentication.
 *
 * Browsers log in on the /admin page and get a signed session cookie
 * (HttpOnly, SameSite=Strict, 30 days). The signature is keyed with
 * ADMIN_PASSWORD, so changing the password ends every session. Scripts can
 * still send HTTP Basic auth (any username) to the admin API.
 */

import type { Env } from './types'

const COOKIE = 'hb_admin'
const SESSION_DAYS = 30

export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false
  return (await basicAuthOk(request, env)) || (await sessionOk(request, env))
}

/**
 * Cookie-authenticated writes must come from our own pages: SameSite=Strict
 * already blocks cross-site cookies, the Origin check backs it up.
 */
export function sameOrigin(request: Request): boolean {
  if (request.method === 'GET' || request.method === 'HEAD' || request.headers.has('Authorization')) return true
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
  return `${COOKIE}=${value}; Path=/admin; Max-Age=${SESSION_DAYS * 24 * 60 * 60}; HttpOnly; Secure; SameSite=Strict`
}

export function clearedCookie(): string {
  return `${COOKIE}=; Path=/admin; Max-Age=0; HttpOnly; Secure; SameSite=Strict`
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

async function basicAuthOk(request: Request, env: Env): Promise<boolean> {
  const [scheme, credentials] = (request.headers.get('Authorization') || '').split(' ', 2)
  if (scheme !== 'Basic' || !credentials) return false
  try {
    const decoded = atob(credentials)
    return passwordMatches(decoded.slice(decoded.indexOf(':') + 1), env)
  } catch {
    return false
  }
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
