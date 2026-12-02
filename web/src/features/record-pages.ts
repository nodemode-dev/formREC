import { recordStage, type RecordStage } from '../record-stage.js'
import { studioPlugins } from './registry.js'

let current: RecordStage | undefined

studioPlugins.add({
  id: 'record-pages',
  order: 2000,
  stage(ctx, stage) {
    const made = recordStage(stage, ctx.signal)
    current = made
    ctx.signal.addEventListener('abort', () => { if (current === made) current = undefined })
    return made.el
  },
  mic(stream) {
    current?.setMic(stream)
    return stream
  },
})
