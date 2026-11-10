/**
 * The camera pipeline's worker (served as /effects-worker.js): the page hands it the camera's frame stream and the
 * output track's sink, and it draws every frame here, so the studio's page stays responsive however long a frame
 * takes. Messages from the page: start, effects, picture, blur, stop. To the page: stats about once a second.
 */
import { Renderer, pumpFrames } from './effects-render.js'
import type { CameraEffects } from './effects-pipeline.js'

interface Start { type: 'start'; readable: ReadableStream<VideoFrame>; writable: WritableStream<VideoFrame>; width: number; height: number; effects: CameraEffects }
type Message = Start | { type: 'effects'; effects: CameraEffects } | { type: 'picture'; bitmap: ImageBitmap | null } | { type: 'blur'; on: boolean } | { type: 'stop' }

const scope = self as unknown as { onmessage: ((e: MessageEvent<Message>) => void) | null; postMessage(m: unknown): void }
let renderer: Renderer | undefined
let effects: CameraEffects | undefined
let stopped = false

scope.onmessage = (e) => {
  const m = e.data
  if (m.type === 'start') {
    effects = m.effects
    try {
      renderer = new Renderer(new OffscreenCanvas(m.width, m.height))
    } catch (error) {
      scope.postMessage({ type: 'error', message: (error as Error).message })
      return
    }
    const r = renderer
    const report = setInterval(() => scope.postMessage({ type: 'stats', stats: r.timer.summary(), segmentation: r.segmentation, webgl: r.webgl }), 1000)
    void pumpFrames(m.readable, m.writable, r, () => effects!, () => stopped).finally(() => {
      clearInterval(report)
      r.dispose()
      scope.postMessage({ type: 'ended' })
    })
  } else if (m.type === 'effects') effects = m.effects
  else if (m.type === 'picture') renderer?.setPicture(m.bitmap)
  else if (m.type === 'blur') { if (renderer) renderer.browserBlur = m.on }
  else if (m.type === 'stop') stopped = true
}
