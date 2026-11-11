/**
 * formrec-record-sdk.d.ts, the types shipped next to the script: a site's TypeScript compiles against them (the
 * documented usage for both modes), and a misuse does not.
 */
import { describe, expect, it } from 'vitest'
import path from 'node:path'
import ts from 'typescript'

const DTS = path.resolve('web/formrec-record-sdk.d.ts')

function diagnostics(source: string): string[] {
  const file = path.resolve('tests/__recsdk-usage.ts')
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], types: [], skipLibCheck: false }
  const host = ts.createCompilerHost(options)
  const read = host.readFile.bind(host)
  host.readFile = (name) => (path.resolve(name) === file ? source : read(name))
  host.fileExists = ((exists) => (name: string) => path.resolve(name) === file || exists(name))(host.fileExists.bind(host))
  const program = ts.createProgram([file, DTS], options, host)
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
}

describe('formrec-record-sdk.d.ts', () => {
  it('types the Standard button and the Custom UI recorder', () => {
    const ok = `
import type { FormRecVideo, LifecycleState } from '../web/formrec-record-sdk'
const sdk = await FormRec.setup({ appId: 'frapp_x', publicBase: 'https://relay.example.com', jwt: async () => 'token' })
if (sdk.isSupported()) {
  const button = sdk.configureButton({ element: document.body, display: 'popup', hooks: {
    onComplete: (video: FormRecVideo) => console.log(video.shareUrl, video.embedUrl, video.html, video.durationMs),
    onLifecycleUpdate: (state: LifecycleState) => console.log(state),
    onInsertClicked: (video) => console.log(video.id),
  } })
  button.on('recording-start', () => undefined)
  button.on('complete', (video) => video.shareId.toUpperCase())
  button.remove()
}
const recorder = sdk.createRecorder({ kind: 'screen', microphone: false })
recorder.on('tick', (ms) => ms.toFixed(0))
await recorder.start()
recorder.pause()
recorder.resume()
const done: FormRecVideo = await recorder.stop()
export { done }
`
    expect(diagnostics(ok)).toEqual([])
  })

  it('refuses a misuse', () => {
    const bad = `
const sdk = await FormRec.setup({ appId: 'x' })
sdk.configureButton({ hooks: {} })
sdk.createRecorder({ kind: 'window' })
const n: number = (await sdk.createRecorder().stop()).shareUrl
export { n }
`
    const found = diagnostics(bad)
    expect(found.length).toBeGreaterThanOrEqual(3)
    expect(found.join('\n')).toContain("'element'")
  })
})
