import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, rm } from 'node:fs/promises'

await mkdir('dist/web', { recursive: true })
// The client's compiled scripts. web/tsconfig.json compiles web/src and shared/ (the pure modules the server imports
// too) in one program, so tsc nests them as web/src and shared under dist/web-js; the page loads them flat.
await cp('dist/web-js/web/src', 'dist/web', { recursive: true })
await cp('dist/web-js/shared', 'dist/web', { recursive: true })
await rm('dist/web-js', { recursive: true, force: true })
// share.html: the share page template; phone.html: recording from a phone; desktop-*.html: the desktop app's floating
// windows (camera bubble, recording controls, overlay).
for (const name of ['index.html', 'guest.html', 'share.html', 'phone.html', 'app.css', 'desktop-bubble.html', 'desktop-controls.html', 'desktop-overlay.html']) {
  await copyFile(`web/${name}`, `dist/web/${name}`)
}
// The hosted recorder SDK: the recorder page and its style, and the TypeScript types the relay serves beside the script.
for (const name of ['sdk-record.html', 'sdk-record.css', 'formrec-record-sdk.d.ts']) {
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
// demos/sources/ (the walkthrough videos make-walkthrough-demos.mjs reads, never committed) stays out.
await cp('demos', 'dist/web/demos', { recursive: true, filter: (from) => !/\.md$/.test(from) && !/^demos[\\/]sources([\\/]|$)/.test(from) })
