import { tr } from '../../shared/i18n'
import { ChildProcess, spawn } from 'child_process'
import { createInterface } from 'readline'
import { dataDir, coreLogPath, mihomoCorePath } from '../utils/dirs'
import { systemCoreOnlyBuild } from '../../shared/build-flags'
import {
  buildRuntimeProfile,
  generateProfile,
  getConfirmedRuntimeProfile,
  getRuntimeConfig,
  publishRuntimeProfile,
  withRuntimeWrite,
  type PreparedSubscription
} from './factory'
import {
  applySubscriptionRuntime,
  selectRuntimePatch,
  withRuntimeCandidate
} from './subscription-reload'
import { validateMihomoProfile } from './profile-validation'
import { writeDurableText, type SubscriptionRuntimeFile } from '../config/profile-key-transaction'
import {
  getAppConfig,
  getControledMihomoConfig,
  getProfileConfig,
  patchAppConfig,
  patchControledMihomoConfig
} from '../config'
import { app, BrowserWindow, ipcMain } from 'electron'
import { isRunningAsAdmin } from 'kokorobox-native'
import {
  startMihomoTraffic,
  startMihomoConnections,
  startMihomoLogs,
  startMihomoMemory,
  patchMihomoConfig,
  reloadMihomoConfig,
  mihomoGroups,
  mihomoConfig,
  getAxios
} from './mihomoApi'
import { readFile, rm, writeFile } from 'fs/promises'
import { mainWindow } from '..'
import path from 'path'
import os from 'os'
import { uploadRuntimeConfig } from '../resolve/gistApi'
import { stopTrafficPresenter } from '../resolve/trafficPresenter'
import {
  getCoreStatus,
  getCoreDesiredStatus,
  getServiceCoreProfile,
  ServiceAPIError,
  restartCore as restartServiceCore,
  startCore as startServiceCore,
  stopCore as stopServiceCore,
  isServiceConnectionError,
  isServiceUnavailableError,
  type ServiceCoreLaunchProfile
} from '../service/api'
import {
  ensureMacOSServiceReady,
  repairUninitializedService,
  serviceStatus
} from '../service/manager'
import { clearAppUpdateServiceFallbackPause, getServiceFallbackPolicy } from '../service/fallback'
import { appendAppLog, createLogWritable, setMihomoLogSource } from '../utils/log'
import {
  dismissNotification,
  showNotification,
  type AppNotificationPayload,
  type AppNotificationVariant
} from '../utils/notification'
import { createCoreHookWaiter, createCoreStartupHook } from './startupHook'
import { resolveCoreStartupMode } from './coreHookPath'
import { stopChildProcess } from './process-control'
import {
  captureCoreProcess,
  parseCoreProcessRecord,
  stopRecordedCoreProcess
} from './native-process'
import { recoverDNS, setPublicDNS, startNetworkDetectionController } from './network'
import { checkProfile } from './profile-check'
import {
  createCoreEnvironment,
  createCoreSpawnArgs,
  createProviderInitializationTracker,
  isControllerListenError,
  isControllerReadyLog,
  isUpdaterFinishedLog
} from './startup-chain'
import { createServiceCoreRuntime } from './service-core-runtime'
import { stopAppRouting } from '../app-routing/manager'
import { beginExpectedNetworkTransition } from '../utils/earlyTlsDisconnect'

const ctlParam = process.platform === 'win32' ? '-ext-ctl-pipe' : '-ext-ctl-unix'

const serviceConnectionRetryInterval = 500
const tailscaleAuthNotificationKeyPrefix = 'tailscale-auth:'
const directCoreLogLineLimit = 16 * 1024
let tunChangeTask: Promise<unknown> = Promise.resolve()

const directCoreState = {
  child: undefined as ChildProcess | undefined,
  retry: 10,
  logLineBuffer: ''
}

const serviceCoreRuntime = createServiceCoreRuntime({
  notifyCoreLog,
  resetDirectCoreRetry: () => {
    directCoreState.retry = 10
  },
  startCore: (detached) => startCore(detached)
})

type CoreLogNotification = AppNotificationPayload & {
  key: string
  name?: string
  variant?: AppNotificationVariant
}

interface CoreLogAction {
  closeName: string
}

interface CoreLogNotificationSource {
  message?: string
  data?: Record<string, string>
  text?: string
}

interface CoreLogNotificationRule {
  match: (source: CoreLogNotificationSource) => CoreLogNotification | CoreLogAction | undefined
}

const notifiedCoreLogKeys = new Set<string>()
const tailscaleAuthNotificationKeysByName = new Map<string, Set<string>>()
const coreLogNotificationRules: CoreLogNotificationRule[] = [
  {
    match: (source) => {
      const doneName =
        source.message === 'tailscale_auth_done'
          ? source.data?.name
          : source.text
            ? parseTailscaleAuthDoneLog(source.text)
            : undefined
      if (doneName) {
        return { closeName: doneName }
      }

      const auth =
        source.message === 'tailscale_auth'
          ? source.data
          : source.text
            ? parseTailscaleAuthLog(source.text)
            : undefined

      const name = auth?.name
      const url = auth?.url
      if (!name || !url) return undefined

      return {
        key: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        name,
        id: `${tailscaleAuthNotificationKeyPrefix}${url}`,
        title: tr('{0} requires Tailscale authentication', [name]),
        body: tr('Click to open authentication link'),
        persistent: true,
        url,
        variant: 'warning'
      }
    }
  }
]

function parseTailscaleAuthLog(line: string): { name: string; url: string } | undefined {
  const prefix = '[Tailscale]('
  const marker = ') To start this tsnet server, restart with TS_AUTHKEY set, or go to: '
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  const name = rest.slice(0, markerIndex)
  let url = rest.slice(markerIndex + marker.length).trim()
  const urlEnd = findTailscaleAuthUrlEnd(url)
  if (urlEnd >= 0) {
    url = url.slice(0, urlEnd)
  }

  if (!name || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return undefined
  }

  return { name, url }
}

function parseTailscaleAuthDoneLog(line: string): string | undefined {
  const prefix = '[Tailscale]('
  const marker = ') AuthLoop: state is Starting; done'
  const prefixIndex = line.indexOf(prefix)
  if (prefixIndex < 0) return undefined

  const rest = line.slice(prefixIndex + prefix.length)
  const markerIndex = rest.indexOf(marker)
  if (markerIndex <= 0) return undefined

  return rest.slice(0, markerIndex) || undefined
}

function findTailscaleAuthUrlEnd(url: string): number {
  for (let index = 0; index < url.length; index++) {
    const code = url.charCodeAt(index)
    if (
      code <= 32 ||
      url[index] === '"' ||
      url[index] === "'" ||
      url[index] === '<' ||
      url[index] === '>'
    ) {
      return index
    }
  }

  return -1
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

type ServiceCoreConnectionProbe = {
  reachable: boolean
  running: boolean
  error: unknown
}

async function startMihomoApiStreams(): Promise<void> {
  await startMihomoTraffic()
  await startMihomoConnections()
  await startMihomoLogs()
  await startMihomoMemory()
  directCoreState.retry = 10
}

function publishTunConfig(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('controledMihomoConfigUpdated')
  }
  ipcMain.emit('updateTrayMenu')
}

async function reconcileTunStartup(startupOutput: string): Promise<void> {
  // A running Mihomo controller can report a failed TUN listener as disabled.
  if ((await mihomoConfig()).tun?.enable === true) {
    // A failed Service start must never leave a renewing system DNS lease behind.
    if (process.platform === 'darwin' && (await getAppConfig()).autoSetDNSMode === 'service') {
      await setPublicDNS().catch((error) => {
        void appendAppLog(`[Manager]: set dns failed, ${error}\n`).catch(() => {})
      })
    }
    return
  }
  if (!(await getControledMihomoConfig()).tun?.enable) return

  await patchControledMihomoConfig({ tun: { enable: false } })
  await recoverDNS().catch((error) => {
    void appendAppLog(`[Manager]: recover dns failed, ${error}\n`).catch(() => {})
  })
  publishTunConfig()
  const detail = /Start TUN listening error: ([^\r\n]+)/.exec(startupOutput)?.[1]
  void showNotification({
    title: tr('Failed to enable TUN mode'),
    body: detail?.trim().replace(/"$/, '') ?? tr('Check the core logs for details.'),
    variant: 'danger'
  })
}

async function completeCoreInitialization(
  logLevel: LogLevel | undefined,
  tunRequested: boolean,
  startupOutput = ''
): Promise<void> {
  if (tunRequested) await reconcileTunStartup(startupOutput)

  const tasks: Promise<unknown>[] = [
    delay(100).then(() => {
      mainWindow?.webContents.send('groupsUpdated')
      mainWindow?.webContents.send('rulesUpdated')
    }),
    (async () => {
      try {
        await uploadRuntimeConfig()
      } catch (error) {
        await appendAppLog(`[Manager]: upload runtime config failed, ${error}\n`)
        void showNotification({
          title: tr('Failed to sync Gist configuration'),
          body: `${error}`,
          variant: 'danger'
        })
      }
    })()
  ]

  if (logLevel) {
    tasks.push(delay(100).then(() => patchMihomoConfig({ 'log-level': logLevel })))
  }

  await Promise.all(tasks)
  setMihomoLogSource('ws')
}

async function waitForMihomoReady(): Promise<void> {
  const maxRetries = 30
  const retryInterval = 100

  for (let i = 0; i < maxRetries; i++) {
    try {
      await mihomoGroups()
      break
    } catch (error) {
      await delay(retryInterval)
    }
  }
}

async function waitForServiceCoreConnection(
  initialError: unknown
): Promise<ServiceCoreConnectionProbe> {
  await appendAppLog(
    `[Manager]: Service connection failed, waiting before fallback, ${initialError}\n`
  )

  const fallbackPolicy = getServiceFallbackPolicy()
  const { pausedForAppUpdate, connectionRetryTimeout } = fallbackPolicy

  if (!isServiceConnectionError(initialError) && !pausedForAppUpdate) {
    return { reachable: false, running: false, error: initialError }
  }

  const status = await getServiceStatusAfterConnectionError()
  const waitingForWindowsRestart = process.platform === 'win32' && status === 'stopped'
  if (status && status !== 'running' && !waitingForWindowsRestart) {
    if (!pausedForAppUpdate) {
      await appendAppLog(`[Manager]: Service status is ${status}, fallback immediately\n`)
      return { reachable: false, running: false, error: initialError }
    }
    await appendAppLog(`[Manager]: Service status is ${status} during app update, keep waiting\n`)
  }

  const startedAt = Date.now()
  let lastError = initialError

  while (Date.now() - startedAt < connectionRetryTimeout) {
    await delay(serviceConnectionRetryInterval)

    try {
      await getCoreStatus()
      if (pausedForAppUpdate) {
        await clearAppUpdateServiceFallbackPause()
      }
      return { reachable: true, running: true, error: lastError }
    } catch (error) {
      lastError = error
      if (isServiceUnavailableError(error) && !isServiceConnectionError(error)) {
        if (!pausedForAppUpdate) {
          return { reachable: false, running: false, error }
        }
        continue
      }
      if (!isServiceConnectionError(error)) {
        return { reachable: true, running: false, error }
      }
    }
  }

  await appendAppLog(
    `[Manager]: Service still unavailable after ${connectionRetryTimeout}ms, ${lastError}\n`
  )
  return { reachable: false, running: false, error: lastError }
}

async function waitForDesiredServiceCore(): Promise<void> {
  const deadline = Date.now() + 45_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      await getCoreStatus()
      return
    } catch (error) {
      lastError = error
    }
    await delay(serviceConnectionRetryInterval)
  }
  throw new Error(`Service could not restore its desired core state: ${lastError}`)
}

async function getServiceStatusAfterConnectionError(): Promise<
  Awaited<ReturnType<typeof serviceStatus>> | undefined
> {
  try {
    return await serviceStatus(process.platform === 'win32')
  } catch (error) {
    await appendAppLog(`[Manager]: query service status failed before fallback, ${error}\n`)
    return undefined
  }
}

async function stopLegacyDirectCore(): Promise<boolean> {
  let stopped = false
  const stoppedPids = new Set<number>()
  const child = directCoreState.child
  if (child) {
    directCoreState.child = undefined
    if (child.pid) stoppedPids.add(child.pid)
    await stopChildProcess(child)
    stopped = true
  }

  const pidPath = path.join(dataDir(), 'core.pid')
  let pidString: string
  try {
    pidString = await readFile(pidPath, 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      await appendAppLog(`[Manager]: read legacy core pid failed, ${error}\n`)
    }
    return stopped
  }

  const record = parseCoreProcessRecord(pidString)
  const pid = typeof record === 'number' ? record : record?.pid
  if (record && pid !== process.pid && !stoppedPids.has(pid!)) {
    const { core = 'mihomo' } = await getAppConfig()
    stopped = (await stopRecordedCoreProcess(record, mihomoCorePath(core))) || stopped
  }
  await rm(pidPath).catch(() => {})
  return stopped
}

/** Explicit diagnostics repair: reuse the normal Service ownership transfer.
 * Keep startup/config generation and stream setup together; never fall back to
 * Desktop-managed core after the user has selected this Service repair. */
export async function migrateCoreToServiceForDiagnostics(): Promise<void> {
  const { corePermissionMode = 'elevated' } = await getAppConfig()
  await patchAppConfig({ corePermissionMode: 'service' })
  mainWindow?.webContents.send('appConfigUpdated')
  try {
    const tasks = await startCore(false, true)
    await Promise.all(tasks)
  } catch (error) {
    await patchAppConfig({ corePermissionMode })
    mainWindow?.webContents.send('appConfigUpdated')
    throw error
  }
}

export async function startCore(
  detached = false,
  requireService = false
): Promise<Promise<void>[]> {
  const [appConfig, controlledMihomoConfig, profileConfig] = await Promise.all([
    getAppConfig(),
    getControledMihomoConfig(),
    getProfileConfig()
  ])
  const {
    core = 'mihomo',
    corePermissionMode: configuredCorePermissionMode = 'elevated',
    serviceRunMode = 'auto',
    coreStartupMode = 'post-up',
    diffWorkDir = false,
    mihomoCpuPriority = 'PRIORITY_NORMAL',
    saveLogs = true,
    maxLogFileSizeMB = 20,
    disableLoopbackDetector = false,
    disableEmbedCA = false,
    disableSystemCA = false,
    disableNftables = false,
    safePaths = []
  } = appConfig
  const effectiveCoreStartupMode = resolveCoreStartupMode(process.platform, coreStartupMode)
  const { 'log-level': logLevel, tun } = controlledMihomoConfig
  const { current } = profileConfig
  let corePermissionMode = requireService ? 'service' : configuredCorePermissionMode
  if (process.platform === 'darwin' && tun?.enable && corePermissionMode !== 'service') {
    corePermissionMode = 'service'
    await patchAppConfig({ corePermissionMode })
    mainWindow?.webContents.send('appConfigUpdated')
  }
  const useServiceCore = corePermissionMode === 'service' && !detached

  let corePath: string
  try {
    corePath = mihomoCorePath(core)
  } catch (error) {
    if (core === 'system' && !systemCoreOnlyBuild) {
      await patchAppConfig({ core: 'mihomo' })
      return startCore(detached)
    }
    throw error
  }

  await generateProfile()
  if (detached) await checkProfile()
  let stoppedLegacyDirectCore = false
  let serviceCoreRunning = false
  if (useServiceCore) {
    if (process.platform === 'darwin') {
      await ensureMacOSServiceReady()
    } else {
      await repairUninitializedService()
    }
    stoppedLegacyDirectCore = await stopLegacyDirectCore()
    if (stoppedLegacyDirectCore) {
      await appendAppLog(
        '[Manager]: stopped legacy direct core before handing ownership to Service\n'
      )
    }
    try {
      await getCoreStatus()
      serviceCoreRunning = true
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          if (requireService) throw probe.error ?? new Error('Service unavailable')
          return serviceCoreRuntime.fallbackToElevatedCore(detached, probe.error)
        }
        serviceCoreRunning = probe.running
      }
    }
    if (!serviceCoreRunning) {
      const desiredStatus = await getCoreDesiredStatus()
      if (desiredStatus?.desired_state === 'running') {
        await waitForDesiredServiceCore()
        serviceCoreRunning = true
      }
    }
  }
  if (useServiceCore) await checkProfile(true)
  if (!serviceCoreRunning && !useServiceCore) {
    await stopCore()
  }
  setMihomoLogSource('out')
  const env = createCoreEnvironment({
    disableLoopbackDetector,
    disableEmbedCA,
    disableSystemCA,
    disableNftables,
    safePaths
  })

  let initialized = false
  const coreHook =
    !useServiceCore && !detached && effectiveCoreStartupMode === 'post-up'
      ? await createCoreStartupHook()
      : undefined
  const hookWaiter = coreHook ? createCoreHookWaiter(coreHook) : undefined
  if (coreHook) {
    await appendAppLog(
      `[Manager]: Core startup mode: post-up, post-up command: ${coreHook.postUpCommand}\n`
    )
  } else if (!detached) {
    await appendAppLog(`[Manager]: Core startup mode: log\n`)
  }

  const spawnArgs = createCoreSpawnArgs({
    current,
    diffWorkDir,
    ctlParam,
    coreHook
  })

  if (useServiceCore) {
    const serviceProfile: ServiceCoreLaunchProfile = {
      core_path: corePath,
      args: spawnArgs,
      mode: serviceRunMode,
      safe_paths: safePaths,
      env,
      mihomo_cpu_priority: mihomoCpuPriority,
      log_path: coreLogPath(),
      save_logs: saveLogs,
      max_log_file_size_mb: maxLogFileSizeMB
    }

    await appendAppLog(`[Manager]: Core permission mode: service\n`)
    serviceCoreRuntime.resumeAutoResume()
    serviceCoreRuntime.ensureEventHandler()
    serviceCoreRuntime.beginStartup()
    try {
      await serviceCoreRuntime.startEventStream()
      if (stoppedLegacyDirectCore && serviceCoreRunning) {
        await restartServiceCore(serviceProfile)
      } else if (!serviceCoreRunning) {
        await startServiceCore(serviceProfile)
      }
      serviceCoreRuntime.setManaged(true)
    } catch (error) {
      if (isServiceUnavailableError(error)) {
        const probe = await waitForServiceCoreConnection(error)
        if (!probe.reachable) {
          if (requireService) throw probe.error ?? new Error('Service unavailable')
          return serviceCoreRuntime.fallbackToElevatedCore(detached, probe.error)
        }
        await serviceCoreRuntime.startEventStream()
        if (stoppedLegacyDirectCore && probe.running) {
          await restartServiceCore(serviceProfile)
        } else if (!probe.running) {
          await startServiceCore(serviceProfile)
        }
        serviceCoreRuntime.setManaged(true)
      } else {
        throw error
      }
    } finally {
      serviceCoreRuntime.endStartup()
    }
    await serviceCoreRuntime.ensureStreamsStarted()
    initialized = true
    return [completeCoreInitialization(logLevel, Boolean(tun?.enable))]
  }

  const providerTracker = createProviderInitializationTracker(await getRuntimeConfig())
  const stdout = createLogWritable('core', 'info')
  const stderr = createLogWritable('core', 'error')
  directCoreState.logLineBuffer = ''

  const child = spawn(corePath, spawnArgs, {
    detached: detached,
    stdio: detached ? 'ignore' : undefined,
    env: env,
    windowsHide: process.platform === 'win32'
  })
  directCoreState.child = child
  // Register all child listeners synchronously before process inspection can yield.
  const identitySaved = Promise.resolve().then(async () => {
    if (!child.pid) return
    try {
      const identity = await captureCoreProcess(child.pid, corePath)
      if (directCoreState.child !== child || child.exitCode !== null || child.signalCode !== null) {
        return
      }
      await writeFile(
        path.join(dataDir(), 'core.pid'),
        identity ? JSON.stringify(identity) : child.pid.toString(),
        { mode: 0o600 }
      )
    } catch (error) {
      await appendAppLog(`[Manager]: persist direct core identity failed, ${error}\n`).catch(
        () => {}
      )
    }
  })
  let startupOutput = ''
  let configurationRejected = false
  let spawnError: Error | undefined
  const captureStartupOutput = (data: Buffer): void => {
    if (initialized) return
    startupOutput += data.toString()
    configurationRejected ||= startupOutput.includes('Parse config error:')
    startupOutput = startupOutput.slice(-16384)
  }
  child.stdout?.on('data', captureStartupOutput)
  child.stderr?.on('data', captureStartupOutput)
  child.once('error', (error) => {
    spawnError = error
  })
  const startupFailure = (reason: unknown): Error => {
    const details = startupOutput.trim()
    const message = `${spawnError?.message || String(reason)}${details ? `\n${details}` : ''}`
    return new Error(tr('Core startup failed: {0}', [message]))
  }
  hookWaiter?.attachProcess(child)
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority[mihomoCpuPriority])
    } catch (error) {
      const log = appendAppLog(`[Manager]: set core priority failed, ${error}\n`)
      if (detached) await log
      else void log.catch(() => {})
    }
  }
  if (detached) {
    await identitySaved
    child.unref()
    return new Promise((resolve) => {
      resolve([new Promise(() => {})])
    })
  }
  child.on('close', async (code, signal) => {
    flushDirectCoreLogNotifications()
    await identitySaved
    if (directCoreState.child !== child) return
    await appendAppLog(`[Manager]: Core closed, code: ${code}, signal: ${signal}\n`)
    if (!configurationRejected && directCoreState.retry) {
      await appendAppLog(`[Manager]: Try Restart Core\n`)
      directCoreState.retry--
      await restartCore()
    } else {
      await stopCore()
    }
  })
  child.stdout?.pipe(stdout)
  child.stderr?.pipe(stderr)
  child.stdout?.on('data', handleDirectCoreLogData)
  child.stderr?.on('data', handleDirectCoreLogData)

  const handleCoreOutput = async (
    str: string,
    reject: (reason?: unknown) => void
  ): Promise<void> => {
    if (isControllerListenError(str)) {
      reject(tr('Controller listener error:\n{0}', [str]))
    }

    if (isUpdaterFinishedLog(str)) {
      try {
        await stopCore(true)
        const promises = await startCore()
        await Promise.all(promises)
      } catch (e) {
        void showNotification({
          title: tr('Failed to start core'),
          body: `${e}`,
          variant: 'danger'
        })
      }
    }
  }

  const waitForCoreReadyByLog = (): Promise<Promise<void>[]> => {
    let controllerReady = false
    let providersReady = false
    let completing = false
    let settled = false
    let timeout: NodeJS.Timeout | undefined

    const ready = new Promise<Promise<void>[]>((resolve, reject) => {
      if (!child.stdout) {
        reject(startupFailure('Core stdout is unavailable'))
        return
      }
      const currentChild = (): boolean =>
        directCoreState.child === child && child.exitCode === null && child.signalCode === null
      const complete = async (): Promise<void> => {
        if (settled || completing) return
        if (!currentChild()) throw startupFailure('Core stopped during startup')
        completing = true
        clearTimeout(timeout)
        await startMihomoApiStreams()
        await waitForMihomoReady()
        await identitySaved
        if (settled) return
        if (!currentChild()) throw startupFailure('Core stopped during startup')
        initialized = true
        resolve([completeCoreInitialization(logLevel, Boolean(tun?.enable), startupOutput)])
      }

      // Custom cores can omit readiness logs. Probe the controller before giving a
      // slow start one more interval, and never stop a newer process on timeout.
      const probe = async (retry: boolean): Promise<void> => {
        if (settled || completing) return
        if (!currentChild()) throw startupFailure('Core stopped during startup')
        try {
          await mihomoConfig()
        } catch {
          if (settled || completing) return
          if (retry && currentChild()) return scheduleProbe(false)
          completing = true
          await withRuntimeWrite(async () => {
            if (!currentChild()) return
            directCoreState.child = undefined
            await stopChildProcess(child)
            await identitySaved
            if (!directCoreState.child) await rm(path.join(dataDir(), 'core.pid'), { force: true })
          })
          throw startupFailure('Timed out waiting for core logs')
        }
        await complete()
      }
      const scheduleProbe = (retry: boolean): void => {
        timeout = setTimeout(() => void probe(retry).catch(reject), 30_000)
        timeout.unref()
      }
      scheduleProbe(true)
      const lines = createInterface({ input: child.stdout })
      child.once('close', (code, signal) => {
        lines.close()
        reject(startupFailure(`code: ${code}, signal: ${signal}`))
      })

      lines.on('line', (line) => {
        const handleLine = async (): Promise<void> => {
          await handleCoreOutput(line, reject)
          if (settled || initialized) return

          providerTracker.track(line)
          providersReady ||= providerTracker.isReady(line)
          controllerReady ||= isControllerReadyLog(line)

          if (controllerReady && providersReady) await complete()
        }
        handleLine().catch(reject)
      })
    })
    return ready.finally(() => {
      settled = true
      clearTimeout(timeout)
    })
  }

  const waitForCoreReadyByHook = (): Promise<Promise<void>[]> => {
    if (!hookWaiter) return waitForCoreReadyByLog()

    return new Promise((resolve, reject) => {
      child.stdout?.on('data', (data) => {
        handleCoreOutput(data.toString(), reject).catch(reject)
      })

      hookWaiter.promise
        .then(async () => {
          initialized = true
          await startMihomoApiStreams()
          await identitySaved
          resolve([completeCoreInitialization(logLevel, Boolean(tun?.enable), startupOutput)])
        })
        .catch((error) => reject(startupFailure(error)))
    })
  }

  return effectiveCoreStartupMode === 'post-up' ? waitForCoreReadyByHook() : waitForCoreReadyByLog()
}

export async function stopCore(
  force = false,
  serviceRequestTimeoutMs?: number,
  options: { throwOnError?: boolean } = {}
): Promise<void> {
  await withRuntimeWrite(async () => {
    serviceCoreRuntime.pauseAutoResume()

    try {
      if (!force) {
        await recoverDNS()
      }
    } catch (error) {
      await appendAppLog(`[Manager]: recover dns failed, ${error}\n`)
    }

    serviceCoreRuntime.clearStreams()

    const { corePermissionMode = 'elevated' } = await getAppConfig()
    const shouldStopServiceCore = serviceCoreRuntime.isManaged() || corePermissionMode === 'service'
    if (shouldStopServiceCore) {
      let stopped = false
      try {
        await stopServiceCore(serviceRequestTimeoutMs)
        stopped = true
      } catch (error) {
        await appendAppLog(`[Manager]: stop service core failed, ${error}\n`)
        if (options.throwOnError) throw error
      } finally {
        if (stopped || !options.throwOnError) {
          serviceCoreRuntime.setManaged(false)
          serviceCoreRuntime.stopEventHandlers()
        }
      }
    }

    await stopLegacyDirectCore()

    await getAxios(true).catch(() => {})
  })
}

function notifyCoreLog(source: CoreLogNotificationSource): void {
  for (const rule of coreLogNotificationRules) {
    const result = rule.match(source)
    if (!result) continue
    if ('closeName' in result) {
      clearTailscaleAuthNotifications(result.closeName)
      continue
    }

    const notification = result
    if (notifiedCoreLogKeys.has(notification.key)) continue

    notifiedCoreLogKeys.add(notification.key)
    if (notification.name) {
      const keys = tailscaleAuthNotificationKeysByName.get(notification.name) ?? new Set<string>()
      keys.add(notification.key)
      tailscaleAuthNotificationKeysByName.set(notification.name, keys)
    }
    const { key: _key, name: _name, ...payload } = notification
    void showNotification(payload)
  }
}

function handleDirectCoreLogData(data: Buffer | string): void {
  const text = data.toString().replaceAll('\r\n', '\n')
  const combined = directCoreState.logLineBuffer + text
  const lines = combined.split('\n')

  if (combined.endsWith('\n')) {
    directCoreState.logLineBuffer = ''
  } else {
    directCoreState.logLineBuffer = lines.pop() ?? ''
    if (directCoreState.logLineBuffer.length > directCoreLogLineLimit) {
      directCoreState.logLineBuffer = directCoreState.logLineBuffer.slice(-directCoreLogLineLimit)
    }
  }

  for (const line of lines) {
    notifyCoreLog({ text: line })
  }
}

function flushDirectCoreLogNotifications(): void {
  if (!directCoreState.logLineBuffer) return

  notifyCoreLog({ text: directCoreState.logLineBuffer })
  directCoreState.logLineBuffer = ''
}

function clearTailscaleAuthNotifications(name?: string): void {
  const indexedKeys = name ? tailscaleAuthNotificationKeysByName.get(name) : undefined
  const keys =
    indexedKeys ??
    new Set(
      Array.from(notifiedCoreLogKeys).filter((key) =>
        key.startsWith(tailscaleAuthNotificationKeyPrefix)
      )
    )
  if (keys.size === 0) return

  for (const key of keys) {
    notifiedCoreLogKeys.delete(key)
    dismissNotification(key)
  }

  if (name) {
    tailscaleAuthNotificationKeysByName.delete(name)
  } else {
    tailscaleAuthNotificationKeysByName.clear()
  }
}

// A false result means the validated configuration needs a new core process.
export async function tryApplyRuntimeConfig(
  options: {
    subscription?: PreparedSubscription
    controlledConfig?: Partial<MihomoConfig>
    refresh?: boolean
    settingsPatch?: Partial<MihomoConfig>
    persist?: (runtime: SubscriptionRuntimeFile, configPath: string) => Promise<void>
  } = {}
): Promise<boolean> {
  const applied = await withRuntimeWrite(async () => {
    const { core = 'mihomo', safePaths = [], corePermissionMode } = await getAppConfig()
    const serviceMode = corePermissionMode === 'service'
    const profile = await buildRuntimeProfile(options.controlledConfig, options.subscription, true)
    const workDir = path.dirname(profile.configPath)
    const executable = mihomoCorePath(core)
    const launch = serviceMode ? await getServiceCoreProfile() : undefined
    const args = serviceMode ? launch?.args : directCoreState.child?.spawnargs
    const status =
      serviceMode &&
      (await getCoreStatus(undefined, true).catch((error) => {
        if (
          error instanceof ServiceAPIError &&
          error.status === 500 &&
          /process is not running/i.test(error.message)
        )
          return undefined
        throw error
      }))
    const runningBinary = serviceMode
      ? status && (status.executable ?? launch?.core_path)
      : directCoreState.child?.spawnfile
    if (!runningBinary && options.refresh) {
      throw new Error(tr('Start the core before reloading the active subscription.'))
    }
    const dirIndex = args?.indexOf('-d') ?? -1
    const validate = (configPath: string): Promise<void> =>
      validateMihomoProfile({ executable, configPath, workDir, safePaths }, serviceMode)
    if (dirIndex < 0 || args?.[dirIndex + 1] !== workDir || runningBinary !== executable) {
      await withRuntimeCandidate(profile.configPath, profile.runtimeConfigStr, validate)
      return false
    }

    const previous = getConfirmedRuntimeProfile()
    // An explicit settings save can PATCH its scalar fields even if cold startup
    // temporarily used another log level. A refresh needs a confirmed baseline.
    let patch: Partial<Pick<MihomoConfig, 'mode' | 'log-level'>> | undefined
    if (options.settingsPatch) {
      patch = selectRuntimePatch(
        await getRuntimeConfig(),
        profile.runtimeConfig,
        options.settingsPatch
      )
    } else if (
      options.refresh &&
      previous &&
      previous.currentProfileStr !== profile.currentProfileStr
    ) {
      patch = selectRuntimePatch(previous.runtimeConfig, profile.runtimeConfig)
    }
    const live = patch && (await mihomoConfig(serviceMode))
    await applySubscriptionRuntime(
      profile.configPath,
      profile.runtimeConfigStr,
      validate,
      (configPath) =>
        patch ? patchMihomoConfig(patch, serviceMode) : reloadMihomoConfig(configPath, serviceMode),
      () =>
        options.persist
          ? options.persist(
              { perProfile: profile.diffWorkDir, content: profile.runtimeConfigStr },
              profile.configPath
            )
          : writeDurableText(profile.configPath, profile.runtimeConfigStr),
      live && patch
        ? () =>
            patchMihomoConfig(
              {
                ...(patch.mode && { mode: live.mode }),
                ...(patch['log-level'] && { 'log-level': live['log-level'] })
              },
              serviceMode
            )
        : undefined
    )
    publishRuntimeProfile(profile, true)
    return true
  })
  if (!applied) return false
  mainWindow?.webContents.send('profileConfigUpdated')
  mainWindow?.webContents.send('groupsUpdated')
  mainWindow?.webContents.send('rulesUpdated')
  ipcMain.emit('updateTrayMenu')
  void uploadRuntimeConfig().catch((error) =>
    appendAppLog(`[Manager]: upload runtime config failed, ${error}\n`).catch(() => {})
  )
  return true
}

export async function restartCore(
  options: { throwOnError?: boolean; notifyOnError?: boolean } = {}
): Promise<void> {
  const finishNetworkTransition = beginExpectedNetworkTransition()
  try {
    clearTailscaleAuthNotifications()
    await stopCore(false, undefined, { throwOnError: true })
    const promises = await startCore()
    await Promise.all(promises)
  } catch (e) {
    if (options.notifyOnError !== false) {
      void showNotification({ title: tr('Failed to start core'), body: `${e}`, variant: 'danger' })
    }
    if (options.throwOnError) throw e
  } finally {
    finishNetworkTransition()
  }
}

export function setTunEnabled(enable: boolean): Promise<boolean> {
  const task = tunChangeTask.then(async () => {
    const previous = await getControledMihomoConfig()
    const previousEnabled = Boolean(previous.tun?.enable)
    if (enable === previousEnabled) return previousEnabled

    if (enable && process.platform === 'win32') {
      const { corePermissionMode } = await getAppConfig()
      if (corePermissionMode !== 'service' && !isRunningAsAdmin()) {
        throw new Error(tr('Restart KokoroBox with “Run as administrator”'))
      }
    }

    await patchControledMihomoConfig(
      enable ? { tun: { enable }, dns: { enable: true } } : { tun: { enable } }
    )
    try {
      await restartCore({ throwOnError: true, notifyOnError: false })
      return Boolean((await getControledMihomoConfig()).tun?.enable)
    } catch (error) {
      // A later initialization step can fail after the listener has already changed.
      const runtimeTun = await mihomoConfig()
        .then((config) => config.tun?.enable)
        .catch(() => undefined)
      if (runtimeTun !== enable) {
        if (enable && process.platform === 'darwin') {
          await recoverDNS().catch((failure) => {
            void appendAppLog(`[Manager]: recover dns failed, ${failure}\n`).catch(() => {})
          })
        }
        await patchControledMihomoConfig({
          tun: { enable: previousEnabled },
          ...(enable ? { dns: { enable: previous.dns?.enable } } : {})
        })
      }
      throw error
    } finally {
      publishTunConfig()
    }
  })
  tunChangeTask = task.catch(() => {})
  return task
}

export async function keepCoreAlive(): Promise<void> {
  try {
    const { corePermissionMode = 'elevated' } = await getAppConfig()
    if (corePermissionMode === 'service') {
      return
    }

    await startCore(true)
  } catch (e) {
    void showNotification({ title: tr('Failed to start core'), body: `${e}`, variant: 'danger' })
  }
}

export async function quitWithoutCore(): Promise<void> {
  await stopAppRouting()
  await keepCoreAlive()
  await stopTrafficPresenter()
  app.exit()
}

export async function startNetworkDetection(): Promise<void> {
  await startNetworkDetectionController({
    shouldStartCore: (networkDownHandled) => networkDownHandled && !directCoreState.child,
    startCore: async () => {
      const promises = await startCore()
      await Promise.all(promises)
    },
    stopCore
  })
}
