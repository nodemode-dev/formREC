/**
 * Connect a Zoom General app with the authorization code flow and PKCE through a loopback redirect (Zoom, "Use of
 * PKCE" and "Loopback redirect": https://developers.zoom.us/docs/integrations/PKCE/): the person opens
 * {oauth}/oauth/authorize with response_type=code, client_id, redirect_uri=http://127.0.0.1:<port>/, code_challenge
 * (S256, required for public clients) and state; Zoom redirects back to that address with code and state; the token
 * request is client.ts exchangeCode. The listener lives for one sign-in (five minutes at most), binds 127.0.0.1 only,
 * answers one request, checks `state` and treats the code as single use. Zoom ignores only the port when it matches the
 * redirect URL, so the app must list http://127.0.0.1/ as a redirect URL.
 */
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { b64url, pkce } from '../meetings/oauth.js'
import { exchangeCode, where } from './client.js'
import { readSettings, updateSettings } from './settings.js'

export interface Pending {
  state: 'waiting' | 'done' | 'failed'
  error?: string
  authUrl: string
  redirectUri: string
}

const pending = new Map<string, { info: Pending; close(): void }>()
const WAIT_MS = 5 * 60 * 1000

export function pendingFor(dataDir: string): Pending | undefined {
  return pending.get(dataDir)?.info
}

export function cancelSignIn(dataDir: string): void {
  pending.get(dataDir)?.close()
  pending.delete(dataDir)
}

const PAGE = (text: string) => `<!doctype html><meta charset="utf-8"><title>FormREC</title><body style="font:16px system-ui;margin:3rem"><p>${text}</p>`

/** Start a sign-in: listens on a loopback port and returns the address the person opens in their browser. */
export async function beginSignIn(dataDir: string): Promise<Pending> {
  const settings = await readSettings(dataDir)
  if (settings.method !== 'oauth' || !settings.clientId) throw new Error('choose the General app method and add its client id first (Settings, Zoom)')
  cancelSignIn(dataDir)
  const { verifier, challenge } = pkce()
  const state = b64url(randomBytes(24))
  const info: Pending = { state: 'waiting', authUrl: '', redirectUri: '' }
  let timer: NodeJS.Timeout | undefined
  const server = http.createServer()
  const close = (): void => {
    if (timer) clearTimeout(timer)
    server.closeAllConnections()
    server.close()
  }
  const fail = (message: string): void => {
    info.state = 'failed'
    info.error = message
    void updateSettings(dataDir, (s) => ({ ...s, lastError: { at: new Date().toISOString(), message } })).catch(() => undefined)
    close()
  }
  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (info.state !== 'waiting' || !url.searchParams.has('state')) {
      res.writeHead(404).end()
      return
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html' }).end(PAGE('That sign-in did not start in FormREC, so it was ignored.'))
      return
    }
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    if (error || !code) {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('The sign-in was not completed. You can close this tab and try again in FormREC.'))
      fail(error === 'access_denied' ? 'access was not given' : `the sign-in failed${error ? ` (${error})` : ''}`)
      return
    }
    exchangeCode(dataDir, { code, verifier, redirectUri: info.redirectUri }).then(
      () => { info.state = 'done'; res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('FormREC is connected to Zoom. You can close this tab.')); close() },
      (e: Error) => { res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE('FormREC could not finish the sign-in. You can close this tab.')); fail(e.message) },
    )
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  info.redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const params = new URLSearchParams({ response_type: 'code', client_id: settings.clientId, redirect_uri: info.redirectUri, code_challenge: challenge, code_challenge_method: 'S256', state })
  info.authUrl = `${where(settings).oauth}/oauth/authorize?${params}`
  timer = setTimeout(() => fail('the sign-in was not finished in five minutes'), WAIT_MS)
  timer.unref()
  pending.set(dataDir, { info, close })
  return info
}
