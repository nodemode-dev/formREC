import { copyFile, cp, mkdir } from 'node:fs/promises'

await mkdir('dist/web', { recursive: true })
for (const name of ['index.html', 'guest.html', 'app.css']) {
  await copyFile(`web/${name}`, `dist/web/${name}`)
}
// The demos ship with the client: each demos/<id>/ holds a finished recording, its poster, README and CREDITS.
await cp('demos', 'dist/web/demos', { recursive: true, filter: (from) => !/\.md$/.test(from) })
