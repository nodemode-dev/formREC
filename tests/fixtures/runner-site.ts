/**
 * A small website for the runner tests, served on port 0: a form with every kind of control, dialogs, popups and new
 * tabs, a slow page, a cookie sign-in, a page behind basic auth, one behind a header, and a page that reports the
 * emulation it sees. It records what the browser sent, so tests can check typed secrets reached the site.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export const SITE_PASSWORD = 'pw-Zq81!x'
export const SITE_TOKEN = 'tok-55aa'
export const BASIC = { user: 'ada', pass: 'basic-Kp2' }

const page = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:24px;background:#fff;color:#111}label{display:block;margin:8px 0}#drop{width:200px;height:60px;border:2px dashed #888;margin:8px 0}#drag{width:80px;padding:8px;background:#cde}</style></head><body>${body}</body></html>`

const FORM = page(
  'Order form',
  `<h1>Order form</h1>
<label>Name <input id="name"></label>
<label>Access code <input id="code" type="text"></label>
<label>Size <select id="size"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select></label>
<label><input type="checkbox" id="news"> Subscribe</label>
<label>Attachment <input type="file" id="file"></label>
<button type="button" id="pick">Choose a file</button>
<div id="drag" draggable="true">Drag me</div><div id="drop" data-testid="drop">Drop here</div>
<button type="button" id="confirm">Confirm order</button>
<button type="button" id="help" onclick="window.open('/help','help')">Open help</button>
<a href="/docs" target="_blank">Docs</a>
<button type="button" id="submit">Submit</button>
<p id="out" data-testid="out"></p>
<script>
const out = document.getElementById('out')
document.getElementById('pick').onclick = () => document.getElementById('file').click()
document.getElementById('file').onchange = (e) => { const f = e.target.files[0]; out.textContent = 'file=' + f.name + ':' + f.size }
const drag = document.getElementById('drag'), drop = document.getElementById('drop')
drag.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'x'))
drop.addEventListener('dragover', (e) => e.preventDefault())
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.textContent = 'Dropped' })
document.getElementById('confirm').onclick = () => { out.textContent = confirm('Place the order?') ? 'confirmed' : 'cancelled' }
document.getElementById('submit').onclick = async () => {
  const body = { name: document.getElementById('name').value, code: document.getElementById('code').value,
    size: document.getElementById('size').value, news: document.getElementById('news').checked }
  await fetch('/submit', { method: 'POST', body: JSON.stringify(body) })
  out.textContent = 'sent ' + body.name + ' ' + body.size + ' ' + body.news
}
</script>`,
)

const EMULATION = page(
  'Emulation',
  `<p id="e"></p><script>
document.getElementById('e').textContent = 'lang=' + navigator.language + ' tz=' + Intl.DateTimeFormat().resolvedOptions().timeZone +
  ' dark=' + matchMedia('(prefers-color-scheme: dark)').matches + ' dpr=' + devicePixelRatio + ' width=' + innerWidth +
  ' mobile=' + /Mobile/.test(navigator.userAgent) + ' touch=' + ('ontouchstart' in window)
</script>`,
)

export interface Site {
  url: string
  submitted: unknown[]
  close(): Promise<void>
}

export async function startSite(): Promise<Site> {
  const submitted: unknown[] = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const html = (s: string, status = 200, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'Content-Type': 'text/html', ...headers }).end(s)
    const cookie = req.headers.cookie ?? ''
    switch (url.pathname) {
      case '/':
        return html(FORM)
      case '/help':
        return html(page('Help', '<h1>Help centre</h1><p>Help text</p>'))
      case '/docs':
        return html(page('Docs', '<h1>Documentation</h1>'))
      case '/slow':
        return html(page('Slow', `<p id="s"></p><script>setTimeout(() => { document.getElementById('s').textContent = 'Ready now' }, 800)</script>`))
      case '/emulation':
        return html(EMULATION)
      case '/submit': {
        let body = ''
        req.on('data', (c: Buffer) => (body += c.toString()))
        req.on('end', () => {
          try {
            submitted.push(JSON.parse(body))
          } catch {
            submitted.push(body)
          }
          res.writeHead(204).end()
        })
        return
      }
      case '/login':
        return html(page('Sign in', `<form method="post" action="/login"><label>User <input name="user"></label><label>Password <input name="pass" type="password"></label><button>Sign in</button></form>`))
      case '/session':
        return html(page('Signed in', '<p>ok</p>'), 200, { 'Set-Cookie': `session=${SITE_TOKEN}; Path=/; HttpOnly` })
      case '/private':
        return cookie.includes(`session=${SITE_TOKEN}`)
          ? html(page('Private', '<h1>Welcome back</h1>'))
          : html(page('Sign in first', '<h1>Please sign in</h1>'), 401)
      case '/basic': {
        const expected = `Basic ${Buffer.from(`${BASIC.user}:${BASIC.pass}`).toString('base64')}`
        if (req.headers.authorization !== expected) return html('no', 401, { 'WWW-Authenticate': 'Basic realm="t"' })
        return html(page('Basic', '<h1>Basic ok</h1>'))
      }
      case '/header':
        return req.headers['x-token'] === SITE_TOKEN ? html(page('Header', '<h1>Header ok</h1>')) : html(page('Header', '<h1>Header missing</h1>'), 403)
      default:
        return html('not found', 404)
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    submitted,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}
