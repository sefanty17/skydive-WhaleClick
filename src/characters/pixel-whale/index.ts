import type { CharacterDefinition } from '../types'
import { createWhaleEffects } from './effects.ts'
import { getWhale, mountWhale } from './renderer.ts'
import './style.css'

const whale: CharacterDefinition = {
  id: 'pixel-whale',
  label: '像素蓝鲸',
  menuId: 'action-pixel-whale',
  mount: mountWhale,
  chatBottom: 174,
  createEffects: createWhaleEffects,
  regions(stage, character, mood) {
    const r = character.getBoundingClientRect()
    // Native window regions also clip paint. Leave room for the waterline and impacts.
    if (stage.dataset.bodyContact === 'true' || stage.dataset.characterActing === 'true' || mood !== 'idle') {
      return [{ x: r.x, y: r.y, width: r.width, height: r.height }]
    }
    return [{ x: r.x + 44, y: r.y + 26, width: 104, height: 104 }]
  },
  station(stage, kind) {
    const renderer = getWhale(stage)
    if (!renderer) throw new Error('像素蓝鲸尚未就绪。')
    stage.dataset.characterActing = 'true'
    stage.dispatchEvent(new Event('characterlayout'))
    return {
      paint(phase, progress) { renderer.station(kind, phase, progress) },
      dispose() {
        renderer.idle()
        delete stage.dataset.characterActing
        stage.dispatchEvent(new Event('characterlayout'))
      },
    }
  },
}
export default whale
