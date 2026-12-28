import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createInkScene } from './ink-scene'
import './ink.css'

async function start() {
  const scene = createInkScene(document.getElementById('ink')!)
  await listen('perch-ink', ({ payload }) => scene.draw(payload), { target: 'ink' })
  await invoke('ink_ready')
}

void start().catch(error => console.error('桌面标注层初始化失败', error))
