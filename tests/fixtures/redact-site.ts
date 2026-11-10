/**
 * A local page for the redaction tests, served on port 0: it shows a fake API key and a fake email in large type, has a
 * password field, a one-time-code field and a text input, adds a second fake key a moment after load, and has a second
 * page that shows the key again. Every value here is made up.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export const FAKE_KEY = 'sk-test-Q7vK2mXw9LpR4tZbN8cYd3HsJ1uE5gAf'
export const LATE_KEY = 'ghp_Zk3Tn8Qw5Lr2Vb7Xc9Hd4Jf6Ms1Pa0Ye'
export const FAKE_EMAIL = 'billing.desk@acme-fake.example'
/** A card number that passes the Luhn check (a payment provider's published test number). */
export const FAKE_CARD = '4242 4242 4242 4242'
/** Distinctive middles of the values, which OCR can find without reading a whole key right. */
export const KEY_PIECES = ['Q7vK2mXw9', 'LpR4tZbN8', 'Yd3HsJ1uE']
export const LATE_PIECES = ['Zk3Tn8Qw5', 'Vb7Xc9Hd4']

const page = (title: string, extra: string): string => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:28px/1.6 system-ui;margin:28px;background:#fff;color:#111}code{font:700 30px ui-monospace,monospace;background:#eef}
input{font:28px system-ui;width:420px;padding:6px;margin:6px 0}label{display:block}a{color:#12c}</style></head><body>
<h1>${title}</h1>
<div id="late"></div>
<p>Your API key: <code id="key">${FAKE_KEY}</code></p>
<p>Billing contact: <span id="mail">${FAKE_EMAIL}</span></p>
<p id="acct">Account 7314 2209 8851 6407 is on file</p>
<p id="card">Card on file: ${FAKE_CARD}</p>
<form onsubmit="return false">
<label>Password <input id="pw" type="password" name="pw"></label>
<label>Code <input id="otp" name="otp" autocomplete="one-time-code"></label>
<label>Nickname <input id="nick" name="nick"></label>
</form>
<p><a href="/two">Next page</a></p>
${extra}
</body></html>`

export interface RedactSite {
  url: string
  close(): Promise<void>
}

export async function startRedactSite(): Promise<RedactSite> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        page('Settings', `<script>setTimeout(function(){var p=document.createElement('p');p.innerHTML='Deploy token: <code>${LATE_KEY}</code>';document.getElementById('late').appendChild(p)},700)</script>`),
      )
      return
    }
    if (path === '/two') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page('Second page', ''))
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}
