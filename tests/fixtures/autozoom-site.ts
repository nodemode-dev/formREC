/**
 * A page for the automatic zoom tests: a 960 by 540 picture full of distinct detail (a coloured grid with big
 * numbers, so any crop of it is recognisable), with two buttons and a field in the middle of the page and one
 * button at its right edge. Nothing on it moves, so two exports of the same recording agree outside a zoom.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Zoom page</title>
<style>
html,body{margin:0;width:960px;height:540px;overflow:hidden;font:700 34px system-ui;color:#fff}
body{background:
 repeating-linear-gradient(0deg,rgba(255,255,255,.35) 0 2px,transparent 2px 60px),
 repeating-linear-gradient(90deg,rgba(0,0,0,.35) 0 2px,transparent 2px 60px),
 linear-gradient(115deg,#d9482b,#e8b92c 30%,#2ba86a 55%,#2b6ad9 80%,#8b2bd9)}
.n{position:absolute;color:rgba(255,255,255,.85);text-shadow:0 0 4px #000}
button,input{position:absolute;box-sizing:border-box;height:44px;font:600 18px system-ui}
button{width:120px;border:0;border-radius:6px;background:#111;color:#fff}
input{width:200px;border:3px solid #111;padding:0 8px}
#alpha{left:420px;top:200px}#name{left:380px;top:300px}#bravo{left:250px;top:380px}#edge{left:800px;top:480px;width:140px}
</style></head><body>
<span class="n" style="left:20px;top:10px">A1</span><span class="n" style="left:800px;top:10px">B2</span>
<span class="n" style="left:20px;top:300px">C3</span><span class="n" style="left:660px;top:120px">D4</span>
<span class="n" style="left:120px;top:150px">E5</span><span class="n" style="left:700px;top:380px">F6</span>
<button id="alpha" type="button">Alpha</button><input id="name" aria-label="Name"><button id="bravo" type="button">Bravo</button><button id="edge" type="button">Edge</button>
</body></html>`

export interface Site { url: string; close(): Promise<void> }

export async function startSite(): Promise<Site> {
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url?.startsWith('/?')) res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE)
    else res.writeHead(404).end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/** Open the page, click Alpha and Edge, type a name, click Bravo, wait; each step holds long enough to be its own zoom. */
export function zoomWalkthrough(baseUrl: string): Record<string, unknown> {
  return {
    formrec: 1,
    title: 'Zoom page tour',
    baseUrl,
    viewport: { width: 960, height: 540 },
    pace: { minHoldMs: 3600, cursorMs: 200, settleMs: 100, typingDelayMs: 5 },
    capture: { fps: 10 },
    steps: [
      { id: 'open', title: 'Open the page', say: 'The page.', action: { kind: 'goto', url: '/' } },
      { id: 'alpha', title: 'Click Alpha', say: 'Alpha.', action: { kind: 'click', target: { role: 'button', name: 'Alpha' } } },
      { id: 'edge', title: 'Click Edge', say: 'Edge.', action: { kind: 'click', target: { role: 'button', name: 'Edge' } } },
      { id: 'name', title: 'Type a name', say: 'A name.', action: { kind: 'fill', target: { label: 'Name' }, value: 'Ada' } },
      { id: 'bravo', title: 'Click Bravo', say: 'Bravo.', action: { kind: 'click', target: { role: 'button', name: 'Bravo' } } },
      { id: 'done', title: 'Done', say: 'That is all.', action: { kind: 'wait', ms: 200 } },
    ],
  }
}
