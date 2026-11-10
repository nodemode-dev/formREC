import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir } from 'node:fs/promises'

await mkdir('dist/web', { recursive: true })
// share.html: the share page template; phone.html: recording from a phone; desktop-*.html: the desktop app's floating
// windows (camera bubble, recording controls, overlay).
for (const name of ['index.html', 'guest.html', 'share.html', 'phone.html', 'app.css', 'desktop-bubble.html', 'desktop-controls.html', 'desktop-overlay.html']) {
  await copyFile(`web/${name}`, `dist/web/${name}`)
}
// The views' stylesheet (studio, library, player, guest page) is loaded after app.css when it exists.
if (existsSync('web/views.css')) await copyFile('web/views.css', 'dist/web/views.css')
// Each feature's stylesheet (web/styles/<id>.css), linked from index.html after views.css.
await cp('web/styles', 'dist/web/styles', { recursive: true })
// The vendored RNNoise WebAssembly module (BSD-3-Clause; licences beside it); the server serves rnnoise.wasm by name.
await cp('web/vendor', 'dist/web/vendor', { recursive: true })
// The official mark at the sizes the shell shows, and the favicon; the server serves only names on its fixed list.
await cp('web/brand', 'dist/web/brand', { recursive: true })
// The demos ship with the client: each demos/<id>/ holds a finished recording, its poster, README and CREDITS.
await cp('demos', 'dist/web/demos', { recursive: true, filter: (from) => !/\.md$/.test(from) })
