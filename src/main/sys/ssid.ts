import { getAppConfig, patchControledMihomoConfig } from '../config'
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

let lastSSID: string | undefined
let directBySSID = false
let pendingRuntimeUpdate = false
let updates = Promise.resolve()

export function checkSSID(currentSSID?: string): Promise<void> {
  // Configuration changes and network notifications can race while the profile is written.
  const task = updates.then(async () => {
    const { pauseSSID = [] } = await getAppConfig()
    if (!pauseSSID.length && !directBySSID && !pendingRuntimeUpdate) return
    currentSSID ??= await getCurrentSSID()
    const direct = Boolean(currentSSID && pauseSSID.includes(currentSSID))
    if (!pendingRuntimeUpdate && currentSSID === lastSSID && direct === directBySSID) return

    const mode = direct ? 'direct' : 'rule'
    await patchControledMihomoConfig({ mode })
    directBySSID = direct
    lastSSID = currentSSID
    pendingRuntimeUpdate = true
    await patchMihomoConfig({ mode })
    pendingRuntimeUpdate = false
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
