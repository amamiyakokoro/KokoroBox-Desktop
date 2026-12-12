import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { patchMihomoConfig } from '../core/mihomoApi'
import { mainWindow } from '..'
import { ipcMain } from 'electron'
import { observeNetworkContext, readNetworkContext } from './network-context'
import { appendAppLog } from '../utils/log'

export async function getCurrentSSID(): Promise<string | undefined> {
  try {
    return (await readNetworkContext()).ssid
  } catch {
    return undefined
  }
}

let pendingRuntimeMode: 'rule' | 'direct' | undefined
let updates = Promise.resolve()

export function checkSSID(currentSSID?: string): Promise<void> {
  // Configuration changes and network notifications can race while the profile is written.
  const task = updates.then(async () => {
    const { pauseSSID = [], ssidDirectActive = false } = await getAppConfig()
    if (!pauseSSID.length && !ssidDirectActive && !pendingRuntimeMode) return
    currentSSID ??= await getCurrentSSID()
    const direct = Boolean(currentSSID && pauseSSID.includes(currentSSID))
    if (direct === ssidDirectActive && !pendingRuntimeMode) return

    const mode = direct ? 'direct' : 'rule'
    const savedMode = (await getControledMihomoConfig()).mode
    // Only undo Direct if Wi-Fi selected it and the user has not since changed modes.
    if (direct !== ssidDirectActive) {
      if (direct && savedMode === 'direct') {
        pendingRuntimeMode = undefined
        return
      }
      if (!direct && savedMode !== 'direct') {
        pendingRuntimeMode = undefined
        await patchAppConfig({ ssidDirectActive: false })
        return
      }
      await patchControledMihomoConfig({ mode })
      await patchAppConfig({ ssidDirectActive: direct })
    } else if (savedMode !== pendingRuntimeMode) {
      pendingRuntimeMode = undefined
      return
    }
    pendingRuntimeMode = mode
    await patchMihomoConfig({ mode })
    pendingRuntimeMode = undefined
    mainWindow?.webContents.send('controledMihomoConfigUpdated')
    ipcMain.emit('updateTrayMenu')
  })
  updates = task.catch((error) => {
    void appendAppLog(`[Network]: failed to apply Wi-Fi mode, ${error}\n`).catch(() => {})
  })
  return task
}

export async function startSSIDCheck(): Promise<void> {
  observeNetworkContext(({ ssid }) => checkSSID(ssid))
}
