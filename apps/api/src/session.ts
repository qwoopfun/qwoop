import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import type { QwoopDb } from '@qwoop/db'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { ipGroup } from './ip.js'

export const SESSION_COOKIE = 'qwoop_session'
export const SESSION_DAYS = 30
export const NONCE_MINUTES = 5

const sha256 = (b: Uint8Array | string): Buffer => createHash('sha256').update(b).digest()

/** A client's IP, salted and hashed; an IPv6 address counts by its /64 (ip.ts ipGroup). */
export function hashIp(ip: string, salt: string): Buffer {
  return sha256(`${salt}:${ipGroup(ip)}`)
}

/** 18 random bytes, base64url: 24 characters, 144 bits. */
export function newNonce(): string {
  return randomBytes(18).toString('base64url')
}

/** The exact note the sign-in transaction carries: domain, account and nonce, nothing else. */
export function signInNote(domain: string, address: string, nonce: string): string {
  return `${domain} sign-in\naddress: ${address}\nnonce: ${nonce}\nThis transaction pays nothing and is never sent.`
}

/** Ed25519 signature check with node:crypto (raw 32-byte public key). */
export function ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey)])
  try {
    return verify(null, message, createPublicKey({ key: der, format: 'der', type: 'spki' }), signature)
  } catch {
    return false
  }
}

export async function createSession(db: QwoopDb, address: string, userAgent: string | undefined, ipHash: Buffer): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000)
  await db
    .insertInto('accounts')
    .values({ address })
    .onConflict((oc) => oc.column('address').doUpdateSet({ last_seen_at: new Date() }))
    .execute()
  await db
    .insertInto('sessions')
    .values({ id: randomUUID(), address, token_hash: sha256(token), expires_at: expiresAt, user_agent: userAgent?.slice(0, 300) ?? null, ip_hash: ipHash })
    .execute()
  return { token, expiresAt }
}

/** The signed-in address, or null. */
export async function sessionAddress(db: QwoopDb, req: FastifyRequest): Promise<string | null> {
  const token = req.cookies[SESSION_COOKIE]
  if (token === undefined || token.length < 40 || token.length > 64) return null
  const row = await db
    .selectFrom('sessions')
    .innerJoin('accounts', 'accounts.address', 'sessions.address')
    .select(['sessions.address', 'accounts.banned_at'])
    .where('token_hash', '=', sha256(token))
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', new Date())
    .executeTakeFirst()
  if (row === undefined || row.banned_at !== null) return null
  return row.address
}

export async function revokeSession(db: QwoopDb, req: FastifyRequest): Promise<void> {
  const token = req.cookies[SESSION_COOKIE]
  if (token === undefined) return
  await db.updateTable('sessions').set({ revoked_at: new Date() }).where('token_hash', '=', sha256(token)).where('revoked_at', 'is', null).execute()
}

export interface CookieConfig {
  secureCookies: boolean
  cookieDomain?: string
  /** A domain the cookie used to be set on: cleared at every sign-in and sign-out, so an old copy cannot outlive a sign-out. */
  legacyCookieDomain?: string
}

const clearLegacy = (reply: FastifyReply, c: CookieConfig): void => {
  if (c.legacyCookieDomain && c.legacyCookieDomain !== c.cookieDomain) reply.clearCookie(SESSION_COOKIE, { path: '/', domain: c.legacyCookieDomain })
}

export function setSessionCookie(reply: FastifyReply, c: CookieConfig, token: string, expiresAt: Date): void {
  clearLegacy(reply, c)
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: c.secureCookies,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
    ...(c.cookieDomain ? { domain: c.cookieDomain } : {}),
  })
}

export function clearSessionCookie(reply: FastifyReply, c: CookieConfig): void {
  clearLegacy(reply, c)
  reply.clearCookie(SESSION_COOKIE, { path: '/', ...(c.cookieDomain ? { domain: c.cookieDomain } : {}) })
}
