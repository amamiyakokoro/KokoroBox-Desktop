import { recoverProfileKeyTransaction } from '../config/profile-key-transaction'
import {
  appConfigPath,
  controledMihomoConfigPath,
  dataDir,
  logDir,
  mihomoTestDir,
  mihomoWorkDir,
  overrideConfigPath,
  overrideDir,
  profileConfigPath,
  profilePath,
  profilesDir,
  resourcesFilesDir
} from './dirs'
import {
  defaultConfig,
  defaultControledMihomoConfig,
  defaultOverrideConfig,
  defaultProfile,
  defaultProfileConfig
} from './template'
import { stringifyYaml } from './yaml'
import { mkdir, writeFile, cp, rm, readdir } from 'fs/promises'
import { existsSync } from 'fs'
import path from 'path'
import { startPacServer } from '../resolve/server'
import {
  hardenAppConfigPermissions,
  shouldSeedDefaultAppConfig,
  writeAppConfigFile
} from '../config/app-loader'
import { startSysproxyNetworkRecovery, triggerSysProxy } from '../sys/sysproxy'
import {
  getAppConfig,
  getControledMihomoConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { app } from 'electron'
import { startSSIDCheck } from '../sys/ssid'
import { startNetworkDetection } from '../core/manager'
import { isCorePausedForNetwork } from '../core/network'
import { initKeyManager } from '../service/manager'
import { getServiceMeta, isServiceConnectionError } from '../service/api'
import { appendAppLog } from './log'
import { configUriSchemes } from '../../shared/product-identity'
import { applyPendingBackupRestore } from '../resolve/backup-archive'
import { tr } from '../../shared/i18n'
import { showNotification } from './notification'

async function initDirs(): Promise<void> {
  if (!existsSync(dataDir())) {
    await mkdir(dataDir())
  }
  const dirs = [profilesDir(), overrideDir(), mihomoWorkDir(), logDir(), mihomoTestDir()]
  await Promise.all(
    dirs.map(async (dir) => {
      if (!existsSync(dir)) {
        await mkdir(dir, { recursive: true })
      }
    })
  )
}

async function initConfig(): Promise<void> {
  const configTasks: Promise<void>[] = []

  if (shouldSeedDefaultAppConfig(appConfigPath())) {
    configTasks.push(writeAppConfigFile(appConfigPath(), stringifyYaml(defaultConfig)))
  }
  if (!existsSync(profileConfigPath())) {
    configTasks.push(writeFile(profileConfigPath(), stringifyYaml(defaultProfileConfig)))
  }
  if (!existsSync(overrideConfigPath())) {
    configTasks.push(writeFile(overrideConfigPath(), stringifyYaml(defaultOverrideConfig)))
  }
  if (!existsSync(profilePath('default'))) {
    configTasks.push(writeFile(profilePath('default'), stringifyYaml(defaultProfile)))
  }
  if (!existsSync(controledMihomoConfigPath())) {
    configTasks.push(
      writeFile(controledMihomoConfigPath(), stringifyYaml(defaultControledMihomoConfig))
    )
  }

  if (configTasks.length > 0) {
    await Promise.all(configTasks)
  }
  await hardenAppConfigPermissions(appConfigPath())
}

async function initFiles(): Promise<void> {
  const copy = async (file: string, customTargetPath?: string): Promise<void> => {
    if (customTargetPath) {
      const sourcePath = path.join(resourcesFilesDir(), file)
      if (!existsSync(customTargetPath) && existsSync(sourcePath)) {
        await cp(sourcePath, customTargetPath, { recursive: true })
      }
      return
    }

    const targetPath = path.join(mihomoWorkDir(), file)
    const testTargetPath = path.join(mihomoTestDir(), file)
    const sourcePath = path.join(resourcesFilesDir(), file)
    if (!existsSync(targetPath) && existsSync(sourcePath)) {
      await cp(sourcePath, targetPath, { recursive: true })
    }
    if (!existsSync(testTargetPath) && existsSync(sourcePath)) {
      await cp(sourcePath, testTargetPath, { recursive: true })
    }
  }
  await Promise.all([
    copy('country.mmdb'),
    copy('geoip.metadb'),
    copy('geoip.dat'),
    copy('geosite.dat'),
    copy('ASN.mmdb'),
    copy('BundleMRS.7z')
  ])
}

async function cleanup(): Promise<void> {
  const [files, logs, { maxLogDays = 7 }] = await Promise.all([
    readdir(dataDir()),
    readdir(logDir()),
    getAppConfig()
  ])
  const expiredBefore = Date.now() - maxLogDays * 24 * 60 * 60 * 1000
  const updateCacheFiles = files.filter(
    (file) => file.endsWith('.exe') || file.endsWith('.pkg') || file.endsWith('.7z')
  )
  const expiredLogs = logs.filter((log) => {
    const dateStr = log.match(/(\d{4}-\d{1,2}-\d{1,2})(?=\.log$)/)?.[1]
    if (!dateStr) return false

    const timestamp = new Date(dateStr).getTime()
    return !Number.isNaN(timestamp) && timestamp < expiredBefore
  })

  await Promise.all([
    ...updateCacheFiles.map((file) => rm(path.join(dataDir(), file)).catch(() => {})),
    ...expiredLogs.map((log) => rm(path.join(logDir(), log)).catch(() => {}))
  ])
}

async function migration(): Promise<void> {
  const [appConfig, mihomoConfig] = await Promise.all([getAppConfig(), getControledMihomoConfig()])

  const mihomoConfigPatch: Partial<MihomoConfig> = {}

  for (const key in defaultControledMihomoConfig) {
    if (
      !(key in mihomoConfig) &&
      defaultControledMihomoConfig[key as keyof MihomoConfig] !== undefined
    ) {
      ;(mihomoConfigPatch as Record<string, unknown>)[key] =
        defaultControledMihomoConfig[key as keyof MihomoConfig]
    }
  }

  if (mihomoConfig['external-controller-pipe' as keyof MihomoConfig]) {
    mihomoConfigPatch['external-controller-pipe' as keyof MihomoConfig] = undefined as never
  }
  if (mihomoConfig['external-controller-unix' as keyof MihomoConfig]) {
    mihomoConfigPatch['external-controller-unix' as keyof MihomoConfig] = undefined as never
  }

  if (mihomoConfig['external-controller'] === undefined) {
    mihomoConfigPatch['external-controller'] = ''
  }
  if (mihomoConfig['global-client-fingerprint'] !== undefined) {
    mihomoConfigPatch['global-client-fingerprint'] = undefined as never
  }

  // Older KokoroBox releases wrote `*` into the blacklist-style Fake-IP
  // filter. That excludes every domain and makes Fake-IP a no-op. Only
  // migrate the exact historic default so intentional user rules stay intact.
  const legacyFakeIpFilter = [
    '*',
    '+.lan',
    '+.local',
    'time.*.com',
    'ntp.*.com',
    '+.market.xiaomi.com'
  ]
  const currentFakeIpFilter = mihomoConfig.dns?.['fake-ip-filter']
  if (
    Array.isArray(currentFakeIpFilter) &&
    JSON.stringify(currentFakeIpFilter) === JSON.stringify(legacyFakeIpFilter) &&
    (!mihomoConfig.dns?.['fake-ip-filter-mode'] ||
      mihomoConfig.dns['fake-ip-filter-mode'] === 'blacklist')
  ) {
    mihomoConfigPatch.dns = {
      'fake-ip-filter': defaultControledMihomoConfig.dns?.['fake-ip-filter'],
      'fake-ip-filter-mode': 'blacklist'
    }
  }

  // The initial Anti-Pollution preset incorrectly treated `PROXY` as a
  // built-in outbound. In Mihomo it instead names a concrete proxy group.
  // Migrate only the two endpoints shipped by that preset, without touching
  // a user's other custom outbound selections.
  const obsoleteProxyDnsEndpoints: Record<string, string> = {
    'https://1.1.1.1/dns-query#PROXY': 'https://1.1.1.1/dns-query',
    'https://8.8.8.8/dns-query#PROXY': 'https://8.8.8.8/dns-query'
  }
  const migrateDnsServers = (servers?: string[]): string[] | undefined => {
    if (!servers?.some((server) => server in obsoleteProxyDnsEndpoints)) return undefined
    return servers.map((server) => obsoleteProxyDnsEndpoints[server] || server)
  }
  const migrateDnsServerValue = (value: string | string[]): string | string[] | undefined => {
    if (Array.isArray(value)) return migrateDnsServers(value)
    return obsoleteProxyDnsEndpoints[value]
  }
  const migratedNameserver = migrateDnsServers(mihomoConfig.dns?.nameserver)
  const currentPolicy = mihomoConfig.dns?.['nameserver-policy']
  let migratedPolicy: MihomoDNSConfig['nameserver-policy'] | undefined
  if (currentPolicy) {
    for (const [key, value] of Object.entries(currentPolicy)) {
      const migrated = migrateDnsServerValue(value)
      if (migrated) {
        migratedPolicy = migratedPolicy || { ...currentPolicy }
        migratedPolicy[key] = migrated
      }
    }
  }
  if (migratedNameserver || migratedPolicy) {
    mihomoConfigPatch.dns = {
      ...mihomoConfigPatch.dns,
      ...(migratedNameserver ? { nameserver: migratedNameserver } : {}),
      ...(migratedPolicy ? { 'nameserver-policy': migratedPolicy } : {})
    }
  }

  if (Object.keys(mihomoConfigPatch).length > 0) {
    await patchControledMihomoConfig(mihomoConfigPatch)
  }

  const appConfigPatch: Partial<AppConfig> = {}

  for (const key in defaultConfig) {
    if (!(key in appConfig) && defaultConfig[key as keyof AppConfig] !== undefined) {
      ;(appConfigPatch as Record<string, unknown>)[key] = defaultConfig[key as keyof AppConfig]
    }
  }

  // System proxy mutations are owned exclusively by KokoroBox Service. Remove
  // the legacy backend selector so old `exec` configurations cannot retain a
  // second authority after upgrading.
  if ('settingMode' in (appConfig.sysProxy as object)) {
    appConfigPatch.sysProxy = {
      ...(appConfigPatch.sysProxy || {}),
      settingMode: undefined
    } as AppConfig['sysProxy']
  }

  if ((appConfig as { autoSetDNSMode?: string }).autoSetDNSMode === 'exec') {
    appConfigPatch.autoSetDNSMode = 'service'
  }

  if (Array.isArray(appConfig.siderOrder) && !appConfig.siderOrder.includes('kokoro')) {
    const siderOrder = [...appConfig.siderOrder]
    const legacySubStoreIndex = siderOrder.indexOf('substore')
    if (legacySubStoreIndex >= 0) {
      siderOrder.splice(legacySubStoreIndex, 1)
    }
    const tunIndex = siderOrder.indexOf('tun')
    siderOrder.splice(tunIndex < 0 ? Math.min(2, siderOrder.length) : tunIndex + 1, 0, 'kokoro')
    appConfigPatch.siderOrder = siderOrder
  }

  if (Object.keys(appConfigPatch).length > 0) {
    await patchAppConfig(appConfigPatch)
  }
}

function initDeeplink(): void {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      for (const scheme of configUriSchemes) {
        app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])])
      }
      app.setAsDefaultProtocolClient('kokoro', process.execPath, [path.resolve(process.argv[1])])
    }
  } else {
    for (const scheme of configUriSchemes) {
      app.setAsDefaultProtocolClient(scheme)
    }
    app.setAsDefaultProtocolClient('kokoro')
  }
}

function runBackgroundInitTask(name: string, task: Promise<void>): void {
  task.catch((error) => {
    appendAppLog(`[App]: background init task ${name} failed, ${error}\n`).catch(() => {})
  })
}

function startBackgroundInit(appConfig: AppConfig): void {
  const { sysProxy, onlyActiveDevice = false, networkDetection = false } = appConfig

  runBackgroundInitTask('ssid check', startSSIDCheck())
  startSysproxyNetworkRecovery(isCorePausedForNetwork)

  if (networkDetection) {
    runBackgroundInitTask('network detection', startNetworkDetection())
  }

  runBackgroundInitTask(
    'sysproxy restore',
    (async (): Promise<void> => {
      if (sysProxy.enable) {
        await startPacServer()
      }
      await triggerSysProxy(sysProxy.enable, onlyActiveDevice)
    })()
  )
}

export async function init(): Promise<AppConfig> {
  await initDirs()
  await recoverProfileKeyTransaction(dataDir())
  const restored = applyPendingBackupRestore(dataDir(), (error, archive) => {
    runBackgroundInitTask(
      'backup restore notification',
      app.whenReady().then(() =>
        showNotification({
          title: tr('Restore backup'),
          body: tr('Restore failed: {0}', [`${error}\n${archive}`]),
          variant: 'danger'
        })
      )
    )
  })
  if (restored) await getAppConfig(true)
  await Promise.all([initConfig(), initFiles()])
  await migration()

  const [appConfig] = await Promise.all([
    getAppConfig(),
    initKeyManager(),
    cleanup().catch(() => {
      // ignore
    })
  ])

  initDeeplink()
  runBackgroundInitTask(
    'service contract',
    getServiceMeta()
      .then(() => {})
      .catch((error) => {
        if (!isServiceConnectionError(error)) throw error
      })
  )
  startBackgroundInit(appConfig)
  return appConfig
}
