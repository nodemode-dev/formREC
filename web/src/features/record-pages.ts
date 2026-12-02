import { recordStage } from '../record-stage.js'
import { studioPlugins } from './registry.js'

studioPlugins.add({
  id: 'record-pages',
  order: 2000,
  stage(ctx, stage) {
    return recordStage(stage, ctx.signal).el
  },
})
