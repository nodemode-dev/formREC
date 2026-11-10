/**
 * A small shop page for the freshness tests, served on port 0, whose text and buttons a test can change between a
 * recording and a check. It has a clock that ticks (a plain span, no <time>), which a check must ignore.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ShopState {
  heading: string
  /** Show the Delete button. */
  deleteButton: boolean
  /** What the Delete button says. */
  deleteLabel: string
  /** Colour of the Save button. */
  saveColour: string
}

export interface Shop {
  url: string
  state: ShopState
  close(): Promise<void>
}

const page = (s: ShopState): string => `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title>
<style>body{font:16px system-ui;margin:24px;background:#fff;color:#111}main{max-width:640px}
#clock{float:right;font-variant-numeric:tabular-nums;display:inline-block;min-width:90px;text-align:right}
button{padding:8px 14px;margin-right:8px;color:#fff;background:#345}#save{background:${s.saveColour}}</style></head><body>
<span id="clock" data-volatile>--:--:--</span>
<main><h1>${s.heading}</h1>
<p>Orders placed today are shipped by noon.</p>
<form id="order" onsubmit="return false"><label>Name <input id="name" name="name"></label>
<p><button id="save" type="button" onclick="document.getElementById('out').textContent='saved'">Save</button>${s.deleteButton ? `<button id="del" type="button" onclick="document.getElementById('out').textContent='deleted'">${s.deleteLabel}</button>` : ''}</p></form>
<p id="out" role="status"></p></main>
<script>
const tick = () => { document.getElementById('clock').textContent = new Date().toLocaleTimeString('en-GB') }
tick(); setInterval(tick, 100)
</script></body></html>`

export async function startShop(): Promise<Shop> {
  const state: ShopState = { heading: 'Spring shop', deleteButton: true, deleteLabel: 'Delete', saveColour: '#2a6' }
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page(state))
      return
    }
    res.writeHead(404).end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/** The walkthrough of the shop: open it, read the heading, type a name, save, delete, and an overview of the page. */
export function shopWalkthrough(baseUrl: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    formrec: 1,
    title: 'Shop tour',
    baseUrl,
    viewport: { width: 900, height: 600 },
    pace: { minHoldMs: 0, cursorMs: 50, settleMs: 100, typingDelayMs: 5 },
    capture: { fps: 10 },
    steps: [
      { id: 'open', title: 'Open the shop', say: 'The shop.', action: { kind: 'goto', url: '/' } },
      { id: 'heading', title: 'The heading', say: 'It names the season.', highlight: { role: 'heading' } },
      { id: 'name', title: 'Type a name', say: 'Type your name.', action: { kind: 'fill', target: { label: 'Name' }, value: 'Ada' } },
      { id: 'save', title: 'Save', say: 'Save it.', action: { kind: 'click', target: { role: 'button', name: 'Save' } } },
      { id: 'delete', title: 'Delete', say: 'Or delete it.', action: { kind: 'click', target: { role: 'button', name: 'Delete' } } },
      { id: 'overview', title: 'The whole page', say: 'That is the page.', holdMs: 50 },
    ],
    ...extra,
  }
}
