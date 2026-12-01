/**
 * "Anywhere": a self-contained static share page the person hosts on any static host or their own domain (R3-62).
 * <data>/share/exports/<recording>/ holds index.html, the player (s/), the media (media/), data.json, and a zip of the
 * same next to it. With a password the page is encrypted: the recording's text (data.enc) and every media file (*.enc)
 * are AES-256-GCM with a key derived from the password by PBKDF2-SHA-256, and the page decrypts them with WebCrypto.
 * Each .enc file is the 12-byte IV followed by the ciphertext and its tag. Nothing about the recording is in the
 * page in clear but that it is a FormRec recording.
 */
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { randomBytes, webcrypto } from 'node:crypto'
import path from 'node:path'
import type { Recording } from '../../model/recording.js'
import type { Library } from '../../store/library.js'
import { featureDir } from '../store.js'
import { mediaFiles, viewData, type ViewData } from './content.js'
import type { Settings, Share } from './model.js'
import { fill, gateBody, loadTemplate, viewerBody } from './page.js'
import { logoFile, ShareError, viewCount } from './store.js'

export const PBKDF2_ITERATIONS = 310_000
const subtle = webcrypto.subtle

export async function deriveKey(password: string, salt: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function encrypt(key: CryptoKey, plain: Uint8Array): Promise<Buffer> {
  const iv = randomBytes(12)
  const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, plain))
  return Buffer.concat([iv, sealed])
}

/** Throws when the key is not the one the file was sealed with (the tag does not match). */
export async function decrypt(key: CryptoKey, sealed: Uint8Array): Promise<Buffer> {
  return Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12) }, key, sealed.subarray(12)))
}

export interface ExportResult {
  folder: string
  zip: string
  files: string[]
  encrypted: boolean
  bytes: number
  /** Where the page will be when the folder is uploaded to settings.hostedAt. */
  hostedUrl?: string
}

const MEDIA_LIMIT = 2 * 1024 * 1024 * 1024

export async function exportPage(
  library: Library, webDir: string, rec: Recording, share: Share, settings: Settings, opts: { password?: string } = {},
): Promise<ExportResult> {
  const root = path.join(await featureDir(library.dataDir, 'share'), 'exports')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const folder = path.join(root, rec.id)
  await rm(folder, { recursive: true, force: true })
  await mkdir(path.join(folder, 's'), { recursive: true, mode: 0o700 })
  await mkdir(path.join(folder, 'media'), { recursive: true, mode: 0o700 })
  const encrypted = Boolean(opts.password)
  const files: string[] = []
  const put = async (rel: string, data: string | Uint8Array): Promise<void> => {
    await writeFile(path.join(folder, rel), data, { mode: 0o600 })
    files.push(rel)
  }
  const views = await viewCount(library, rec.id, share.shareId)
  const data = await viewData(library, rec, share, settings.branding, { downloadsAllowed: settings.policy.downloads, views })
  // Views are counted by the listener; a static page has no server to count them, so it shows none.
  // A static page serves the one file it carries: no quality choices (the renditions stay with the recording).
  const shown: ViewData = { ...data, views: null, qualities: [] }
  const media = await mediaFiles(library, rec)
  if (!media.video) throw new ShareError(409, 'this recording has no picture or sound to export')
  const dir = library.folder(rec.id)
  const videoName = `video${path.extname(media.video)}`
  const posterName = media.poster ? `poster${path.extname(media.poster)}` : undefined
  const size = (await stat(path.join(dir, media.video))).size
  if (size > MEDIA_LIMIT) throw new ShareError(413, 'the recording is larger than 2 GB; export it without a password or trim it first')

  for (const [rel, from] of [['s/share-view.js', 'share-view.js'], ['s/dom.js', 'dom.js'], ['s/player-controls.js', 'player-controls.js'], ['s/player-keys.js', 'player-keys.js'], ['s/play.js', 'play.js'], ['s/view-kit.js', 'view-kit.js'], ['s/app.css', 'app.css'], ['s/player-bar.css', 'styles/player-bar.css'], ['s/share.css', 'styles/share.css'], ['s/avatar.css', 'styles/avatar.css'], ['s/keycast.css', 'styles/keycast.css']] as const) {
    await copyFile(path.join(webDir, from), path.join(folder, rel))
    files.push(rel)
  }
  if (shown.brand.accent) await put('s/brand.css', `html:root { --accent-color: ${shown.brand.accent}; }\n`)
  if (shown.brand.logo) {
    await copyFile(await logoFile(library.dataDir), path.join(folder, 's/logo.png')).then(() => files.push('s/logo.png'), () => { shown.brand.logo = false })
  }
  const hostedUrl = settings.hostedAt ? new URL(`${rec.id}/`, settings.hostedAt.endsWith('/') ? settings.hostedAt : `${settings.hostedAt}/`).toString() : undefined
  const tpl = await loadTemplate(webDir)
  let html: string
  if (!encrypted) {
    await copyFile(path.join(dir, media.video), path.join(folder, 'media', videoName))
    files.push(`media/${videoName}`)
    if (shown.hasCaptions && media.captions) {
      await copyFile(path.join(dir, media.captions), path.join(folder, 'media/captions.vtt'))
      files.push('media/captions.vtt')
    }
    await copyFile(path.join(dir, 'chapters.vtt'), path.join(folder, 'media/chapters.vtt')).then(() => files.push('media/chapters.vtt'), () => undefined)
    if (posterName) {
      await copyFile(path.join(dir, media.poster!), path.join(folder, 'media', posterName))
      files.push(`media/${posterName}`)
    }
    await put('data.json', JSON.stringify(shown))
    const body = viewerBody(shown, {
      mode: 'static', assets: 's/', media: 'media/', videoFile: videoName, posterFile: posterName, logo: 's/logo.png',
      downloadHref: `media/${videoName}`,
      boot: { mode: 'static', shareId: share.shareId, speed: shown.speed, startMs: 0, chapters: shown.chapters, title: shown.title, url: hostedUrl ?? null },
    })
    html = fill(tpl, {
      title: shown.title,
      description: (shown.summary || 'A recording shared with FormREC').slice(0, 300),
      url: hostedUrl,
      image: hostedUrl && posterName ? new URL(`media/${posterName}`, hostedUrl).toString() : undefined,
    }, body, 's/')
  } else {
    const salt = randomBytes(16)
    const key = await deriveKey(opts.password!, salt)
    const seal = async (rel: string, plain: Uint8Array): Promise<void> => put(rel, await encrypt(key, plain))
    await seal('data.enc', new TextEncoder().encode(JSON.stringify(shown)))
    await seal('media/video.enc', await readFile(path.join(dir, media.video)))
    if (shown.hasCaptions && media.captions) await seal('media/captions.enc', await readFile(path.join(dir, media.captions)))
    const boot = {
      mode: 'static', shareId: share.shareId, encrypted: { salt: salt.toString('base64'), iterations: PBKDF2_ITERATIONS, video: media.mime, captions: shown.hasCaptions },
      speed: shown.speed, startMs: 0, url: hostedUrl ?? null,
    }
    const skeleton: ViewData = { ...shown, title: '', summary: '', message: '', chapters: [], transcript: [], ctas: [], hasPoster: false, hasCaptions: shown.hasCaptions, views: null }
    const body = `${gateBody('encrypted', { shareId: share.shareId, mode: 'static' })}\n${viewerBody(skeleton, {
      mode: 'static', assets: 's/', media: 'media/', encrypted: true, logo: 's/logo.png', downloadHref: '#', boot,
    })}`
    html = fill(tpl, { title: 'A protected FormREC recording', description: 'This recording is encrypted with a password.', url: hostedUrl }, body, 's/')
  }
  await put('index.html', html)
  if (hostedUrl) {
    // The host part, for static hosts that read a CNAME file (GitHub Pages and others) to serve the person's domain.
    await put('CNAME', `${new URL(hostedUrl).host}\n`)
  }
  const zip = path.join(root, `${rec.id}.zip`)
  const bytes = await writeZip(zip, folder, files)
  return { folder, zip, files: [...files].sort(), encrypted, bytes, hostedUrl }
}

// A minimal ZIP writer (stored entries, no compression: the media is already compressed). No dependency.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(buf: Uint8Array, crc = 0xffffffff): number {
  let c = crc
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return c
}

async function fileCrc(file: string): Promise<number> {
  let c = 0xffffffff
  for await (const chunk of createReadStream(file)) c = crc32(chunk as Buffer, c)
  return (c ^ 0xffffffff) >>> 0
}

export async function writeZip(target: string, folder: string, names: readonly string[]): Promise<number> {
  const out = createWriteStream(`${target}.part`, { mode: 0o600 })
  const write = (b: Buffer): Promise<void> => new Promise((resolve, reject) => out.write(b, (e) => (e ? reject(e) : resolve())))
  const central: Buffer[] = []
  let offset = 0
  for (const name of [...names].sort()) {
    const file = path.join(folder, name)
    const size = (await stat(file)).size
    if (size >= 0xffffffff || offset >= 0xffffffff) throw new ShareError(413, 'the export is too large for a zip; use the folder')
    const crc = await fileCrc(file)
    const nameBuf = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8)
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22)
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28)
    await write(local); await write(nameBuf)
    for await (const chunk of createReadStream(file)) await write(chunk as Buffer)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(0, 10); entry.writeUInt32LE(0, 12); entry.writeUInt32LE(crc, 16); entry.writeUInt32LE(size, 20); entry.writeUInt32LE(size, 24)
    entry.writeUInt16LE(nameBuf.length, 28); entry.writeUInt32LE(0, 30); entry.writeUInt32LE(0, 34); entry.writeUInt32LE((0o100644 * 0x10000) >>> 0, 38)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, nameBuf)
    offset += 30 + nameBuf.length + size
  }
  const dirBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  const count = central.length / 2
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10)
  end.writeUInt32LE(dirBuf.length, 12); end.writeUInt32LE(offset, 16)
  await write(dirBuf); await write(end)
  await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
  const { rename } = await import('node:fs/promises')
  await rename(`${target}.part`, target)
  return offset + dirBuf.length + 22
}
