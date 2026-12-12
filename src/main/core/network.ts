import { getAppConfig, getControledMihomoConfig, patchAppConfig } from '../config'
import {
  releaseDnsLease,
  renewDnsLease,
  ServiceAPIError,
  setDnsLease,
  setSysDns
} from '../service/api'
import { createDnsLeaseController } from './dns-lease-controller'
import { restoreSysProxyForNetwork, triggerSysProxy } from '../sys/sysproxy'
import { appendAppLog } from '../utils/log'
import { getInterfaces } from '../sys/interface'
import {
  observeNetworkContext,
  readNetworkContext,
  type ObservableNetworkContext
} from '../sys/network-context'

export interface NetworkCoreController {
  shouldStartCore: (networkDownHandled: boolean) => boolean
  startCore: () => Promise<void>
  stopCore: () => Promise<void>
}

let setPublicDNSTimer: NodeJS.Timeout | null = null
let dnsSetupGeneration = 0
const dnsLeaseController = createDnsLeaseController({
  acquire: () => setDnsLease(['223.5.5.5']),
  renew: renewDnsLease,
  release: releaseDnsLease,
  isMissingLease: (error) => error instanceof ServiceAPIError && error.status === 409,
  onError: (error) => {
    void appendAppLog(`[Network]: DNS lease renewal failed, ${error}\n`).catch(() => {})
  }
})
let stopNetworkContextObserver: (() => void) | null = null
let networkDetectionGeneration = 0
let networkDownHandled = false

async function getDefaultService(): Promise<string> {
  const { defaultService } = await readNetworkContext()
  if (!defaultService) throw new Error('Get network service failed')
  return defaultService
}

async function restoreLegacyDNS(originDNS: string): Promise<void> {
  const context = await readNetworkContext()
  // Older Desktop builds stored the original DNS locally. Restore it only when
  // the service still has the DNS value that those builds installed.
  if (context.dnsServers.length === 1 && context.dnsServers[0] === '223.5.5.5') {
    const service = await getDefaultService()
    await setSysDns(service, originDNS === 'Empty' ? [] : originDNS.split(' ').filter(Boolean))
  }
  await patchAppConfig({ originDNS: undefined })
}

export async function setPublicDNS(): Promise<void> {
  if (process.platform !== 'darwin') return
  const generation = ++dnsSetupGeneration
  if (setPublicDNSTimer) clearTimeout(setPublicDNSTimer)
  setPublicDNSTimer = null
  if ((await readNetworkContext()).online) {
    const { originDNS, autoSetDNSMode = 'none' } = await getAppConfig()
    if (generation !== dnsSetupGeneration) return
    if (originDNS) await restoreLegacyDNS(originDNS)
    if (generation !== dnsSetupGeneration) return
    if (autoSetDNSMode === 'none') return
    await dnsLeaseController.start()
  } else {
    if (generation !== dnsSetupGeneration) return
    setPublicDNSTimer = setTimeout(() => {
      void setPublicDNS().catch((error) => {
        void appendAppLog(`[Network]: DNS lease setup failed, ${error}\n`).catch(() => {})
      })
    }, 5000)
  }
}

export async function recoverDNS(): Promise<void> {
  if (process.platform !== 'darwin') return
  ++dnsSetupGeneration
  if (setPublicDNSTimer) clearTimeout(setPublicDNSTimer)
  setPublicDNSTimer = null
  await dnsLeaseController.stop()
  const { originDNS } = await getAppConfig()
  if (originDNS) await restoreLegacyDNS(originDNS)
}

function hasActiveNetwork(
  context: ObservableNetworkContext,
  exclusions: string[] = ['VMware', 'vEthernet'],
  tunDevice?: string
): boolean {
  if (!context.online) return false
  const ignored = exclusions.map((name) => name.trim().toLowerCase()).filter(Boolean)
  const excluded = (name: string): boolean =>
    /^(lo\d*|utun\d+|docker0|mihomo)$/i.test(name) ||
    name.toLowerCase() === tunDevice?.toLowerCase() ||
    ignored.some((part) => name.toLowerCase().includes(part))

  if (context.defaultInterface && !excluded(context.defaultInterface)) return true
  // A virtual adapter can own the default route while a physical link is still up.
  return Object.entries(getInterfaces()).some(
    ([name, addresses]) =>
      !excluded(name) &&
      addresses?.some(
        ({ internal, address }) =>
          !internal && !/^(169\.254\.|fe[89ab][0-9a-f]:|::1?$|0\.0\.0\.0$)/i.test(address)
      )
  )
}

export function isCorePausedForNetwork(): boolean {
  return networkDownHandled
}

export async function startNetworkDetectionController(
  controller: NetworkCoreController
): Promise<void> {
  const generation = ++networkDetectionGeneration
  stopNetworkContextObserver?.()
  const { networkDetectionInterval = 10 } = await getAppConfig()
  if (generation !== networkDetectionGeneration) return
  const intervalMs = Math.min(
    2_147_483_647,
    Math.max(1, Number(networkDetectionInterval) || 10) * 1000
  )
  let context: ObservableNetworkContext | undefined
  let timer: NodeJS.Timeout
  const schedule = (): void => {
    if (generation !== networkDetectionGeneration) return
    timer = setTimeout(check, intervalMs)
    timer.unref()
  }

  const check = async (): Promise<void> => {
    if (generation !== networkDetectionGeneration) return
    try {
      const {
        onlyActiveDevice = false,
        sysProxy = { enable: false },
        networkDetectionBypass
      } = await getAppConfig()
      const { tun } = await getControledMihomoConfig()
      if (!context || generation !== networkDetectionGeneration) return
      if (hasActiveNetwork(context, networkDetectionBypass, tun?.device)) {
        if (!networkDownHandled) return
        // A manual restart while offline can already have brought the core back.
        if (controller.shouldStartCore(networkDownHandled)) await controller.startCore()
        if (generation !== networkDetectionGeneration) return
        networkDownHandled = false
        const latest = await getAppConfig()
        if (generation === networkDetectionGeneration && latest.sysProxy?.enable) {
          await restoreSysProxyForNetwork(latest.onlyActiveDevice ?? false)
        }
      } else if (!networkDownHandled) {
        if (sysProxy.enable) await triggerSysProxy(false, onlyActiveDevice, true)
        if (generation !== networkDetectionGeneration) return
        await controller.stopCore()
        if (generation === networkDetectionGeneration) {
          networkDownHandled = true
        }
      }
    } catch (error) {
      appendAppLog(`[Network]: network detection failed, ${error}\n`).catch(() => {})
    } finally {
      schedule()
    }
  }

  // Sample the shared watcher at the user's cadence without delaying SSID or proxy listeners.
  const unsubscribe = observeNetworkContext((latest) => {
    context = latest
  })
  schedule()
  stopNetworkContextObserver = () => {
    clearTimeout(timer)
    unsubscribe()
  }
}

export function stopNetworkDetection(): void {
  networkDetectionGeneration++
  stopNetworkContextObserver?.()
  stopNetworkContextObserver = null
}
