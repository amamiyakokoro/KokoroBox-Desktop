import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

function fixture() {
  let reads = 0
  const waits: ((context: { online: boolean } | null) => void)[] = []
  const code = ts.transpileModule(readFileSync('src/main/sys/network-context.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const exports = {}
  new Function('require', 'exports', code)((id: string) => {
    if (id === 'kokorobox-native')
      return {
        getNetworkContext: async () => {
          reads++
          return { online: reads === 1 }
        },
        waitForNetworkContextChange: async () =>
          new Promise((resolve) => {
            waits.push(resolve)
          })
      }
    if (id === '../utils/log') return { appendAppLog: async () => {} }
    throw new Error(`unexpected dependency ${id}`)
  }, exports)
  return {
    ...(exports as {
      observeNetworkContext: (listener: (context: { online: boolean }) => void) => () => void
      readNetworkContext: () => Promise<{ online: boolean }>
    }),
    waits,
    reads: () => reads
  }
}
async function tick() {
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

test('resubscribing while an old Native wait is pending restarts the watcher and ignores stale results', async () => {
  const f = fixture()
  const events: boolean[] = []
  const old = f.observeNetworkContext(() => {})
  await tick()
  old()
  const stop = f.observeNetworkContext((context) => events.push(context.online))
  f.waits[0]({ online: true })
  await tick()
  assert.equal(f.reads(), 2)
  assert.equal(f.waits.length, 2)
  assert.deepEqual(events, [false])
  f.waits[1]({ online: true })
  await tick()
  assert.deepEqual(events, [false, true])
  stop()
  f.waits.at(-1)!(null)
  await tick()
})

test('throwing listeners do not stop other listeners or the watcher', async () => {
  const f = fixture()
  const bad = f.observeNetworkContext(() => {
    throw new Error('listener failed')
  })
  const events: boolean[] = []
  const good = f.observeNetworkContext((context) => events.push(context.online))
  await tick()
  f.waits[0]({ online: false })
  await tick()
  assert.deepEqual(events, [true, false])
  bad()
  good()
  f.waits.at(-1)!(null)
  await tick()
})

test('after the final unsubscribe, direct reads fetch fresh context instead of stale cached state', async () => {
  const f = fixture()
  const stop = f.observeNetworkContext(() => {})
  await tick()
  stop()
  assert.deepEqual(await f.readNetworkContext(), { online: false })
  assert.equal(f.reads(), 2)
  f.waits[0](null)
  await tick()
})

function networkSettingsFixture(config: Partial<AppConfig> = {}, mode = 'global') {
  const calls: string[] = []
  let tun = false
  const settings = {
    getAppConfig: async () => config,
    patchAppConfig: async (patch: Partial<AppConfig>) => (config = { ...config, ...patch }),
    getControledMihomoConfig: async () => ({ tun: { enable: tun }, mode }),
    patchControledMihomoConfig: async (patch: { mode: string }) => {
      mode = patch.mode
      calls.push('save ' + mode)
    }
  }
  const api = {
    mihomoConfig: settings.getControledMihomoConfig,
    patchMihomoConfig: async ({ mode }: { mode: string }) => calls.push('apply ' + mode)
  }
  const ssid = {} as { checkSSID: (ssid?: string) => Promise<void> }
  const mocks: Record<string, unknown> = {
    '../config': settings,
    '../core/mihomoApi': api,
    '..': {},
    electron: { ipcMain: { emit: () => {} } },
    './network-context': { readNetworkContext: async () => ({ ssid: 'Home' }) },
    '../utils/log': { appendAppLog: async () => {} }
  }
  const compilerOptions = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  const code = ts.transpileModule(readFileSync('src/main/sys/ssid.ts', 'utf8'), {
    compilerOptions
  }).outputText
  new Function('require', 'exports', code)((id: string) => mocks[id], ssid)

  const path = 'src/main/utils/ipc.ts'
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022)
  const fn = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'patchAppConfigWithServiceSync'
  )
  assert.ok(fn)
  const dependencies = {
    ...settings,
    ...api,
    ...ssid,
    app: { isPackaged: false },
    process: { platform: 'darwin' },
    validateSystemProxyServicePatch: async (patch: Partial<AppConfig>) => patch,
    setPublicDNS: async () => calls.push('acquire DNS'),
    recoverDNS: async () => calls.push('release DNS')
  }
  const patch = new Function(
    ...Object.keys(dependencies),
    ts.transpileModule(fn.getText(source), { compilerOptions }).outputText +
      '\nreturn patchAppConfigWithServiceSync'
  )(...Object.values(dependencies)) as (patch: Partial<AppConfig>) => Promise<void>
  return { calls, patch, checkSSID: ssid.checkSSID, enableTun: () => (tun = true), settings }
}

test('editing or clearing the Wi-Fi list reapplies the current SSID and restores rule mode', async () => {
  const { calls, patch, checkSSID } = networkSettingsFixture()
  await patch({ pauseSSID: [] })
  await patch({ pauseSSID: ['Other'] })
  await checkSSID('Away')
  assert.deepEqual(calls, [])
  await patch({ pauseSSID: ['Home'] })
  await patch({ pauseSSID: ['Home', 'Other'] })
  await patch({ pauseSSID: ['Other'] })
  assert.deepEqual(calls.splice(0), ['save direct', 'apply direct', 'save rule', 'apply rule'])
  await patch({ pauseSSID: ['Home'] })
  await patch({ pauseSSID: [] })
  await checkSSID('Away')
  assert.deepEqual(calls, ['save direct', 'apply direct', 'save rule', 'apply rule'])
})

test('Wi-Fi mode survives relaunch and respects manual changes', async () => {
  const alreadyDirect = networkSettingsFixture({}, 'direct')
  await alreadyDirect.patch({ pauseSSID: ['Home'] })
  await alreadyDirect.checkSSID('Away')
  await alreadyDirect.patch({ pauseSSID: [] })
  assert.deepEqual(alreadyDirect.calls, [])

  const initial = networkSettingsFixture()
  await initial.patch({ pauseSSID: ['Home'] })
  const config = await initial.settings.getAppConfig()
  const restarted = networkSettingsFixture(config, 'direct')
  await restarted.checkSSID('Away')
  assert.deepEqual(restarted.calls, ['save rule', 'apply rule'])

  const manual = networkSettingsFixture(config, 'global')
  await manual.patch({ pauseSSID: [] })
  assert.deepEqual(manual.calls, [])
  assert.equal((await manual.settings.getAppConfig()).ssidDirectActive, false)
})

test('macOS DNS settings release the lease immediately and only acquire it for active TUN', async () => {
  const { patch, calls, enableTun } = networkSettingsFixture()
  await patch({ autoSetDNSMode: 'service' })
  assert.deepEqual(calls, [])
  enableTun()
  await patch({ autoSetDNSMode: 'service' })
  await patch({ autoSetDNSMode: 'none' })
  assert.deepEqual(calls, ['acquire DNS', 'release DNS'])
})

test('offline detection samples the latest network at the configured interval and ignores virtual adapters', async () => {
  const calls: string[] = []
  const settings = {
    networkDetectionInterval: 3,
    networkDetectionBypass: [' lab '],
    sysProxy: { enable: true }
  }
  type Snapshot = { online: boolean; defaultInterface: string }
  let publish!: (context: Snapshot) => void
  let timer!: { run: () => Promise<void>; ms: number; cancelled: boolean }
  const adapters: Record<string, { internal: boolean; address: string }[]> = {
    'Lab VM': [{ internal: false, address: '10.0.0.1' }],
    loopback: [{ internal: true, address: '127.0.0.1' }],
    utun9: [{ internal: false, address: '198.18.0.1' }],
    CustomTun: [{ internal: false, address: '10.1.0.1' }],
    en0: [{ internal: false, address: 'fe80::1' }]
  }
  const mocks: Record<string, unknown> = {
    '../config': {
      getAppConfig: async () => settings,
      getControledMihomoConfig: async () => ({ tun: { device: 'CustomTun' } })
    },
    '../sys/interface': { getInterfaces: () => adapters },
    '../sys/network-context': {
      observeNetworkContext: (notify: typeof publish) => {
        publish = notify
        return () => {}
      }
    },
    '../sys/sysproxy': {
      triggerSysProxy: async (on: boolean) => calls.push('proxy ' + on),
      restoreSysProxyForNetwork: async () => calls.push('proxy true')
    },
    '../service/api': {},
    './dns-lease-controller': { createDnsLeaseController: () => ({}) },
    '../utils/log': { appendAppLog: (message: string) => assert.fail(message) }
  }
  const network = {} as typeof import('../src/main/core/network')
  const code = ts.transpileModule(readFileSync('src/main/core/network.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  new Function('require', 'exports', 'setTimeout', 'clearTimeout', code)(
    (id: string) => mocks[id],
    network,
    (run: () => Promise<void>, ms: number) => {
      const handle = { run, ms, cancelled: false, unref: () => {} }
      timer = handle
      return handle
    },
    (handle: typeof timer) => {
      handle.cancelled = true
    }
  )
  let alreadyRunning = false
  let disableDuringStartup = false
  const controller = {
    shouldStartCore: (down: boolean) => down && !alreadyRunning,
    startCore: async () => {
      calls.push('start')
      if (disableDuringStartup) settings.sysProxy = { enable: false }
    },
    stopCore: async () => {
      calls.push('stop')
    }
  }
  await network.startNetworkDetectionController(controller)
  assert.equal(timer.ms, 3000)
  publish({ online: true, defaultInterface: 'Lab VM' })
  assert.deepEqual(calls, [])
  await timer.run()
  await timer.run()
  assert.deepEqual(calls.splice(0), ['proxy false', 'stop'])
  assert.equal(network.isCorePausedForNetwork(), true)

  adapters.en0.push({ internal: false, address: '192.0.2.42' })
  await timer.run()
  assert.deepEqual(calls.splice(0), ['start', 'proxy true'])
  assert.equal(network.isCorePausedForNetwork(), false)
  publish({ online: false, defaultInterface: 'en0' })
  publish({ online: true, defaultInterface: 'en0' })
  await timer.run()
  assert.deepEqual(calls, [])

  const old = timer
  settings.networkDetectionInterval = 1
  settings.networkDetectionBypass = ['different']
  await network.startNetworkDetectionController(controller)
  assert.equal(old.cancelled, true)
  assert.equal(timer.ms, 1000)
  delete adapters.en0
  publish({ online: true, defaultInterface: 'Lab VM' })
  await timer.run()
  assert.deepEqual(calls, [])
  publish({ online: false, defaultInterface: 'Lab VM' })
  await timer.run()
  assert.deepEqual(calls.splice(0), ['proxy false', 'stop'])
  alreadyRunning = true
  publish({ online: true, defaultInterface: 'en0' })
  await timer.run()
  assert.deepEqual(calls.splice(0), ['proxy true'])
  assert.equal(network.isCorePausedForNetwork(), false)
  publish({ online: false, defaultInterface: 'en0' })
  await timer.run()
  alreadyRunning = false
  disableDuringStartup = true
  publish({ online: true, defaultInterface: 'en0' })
  await timer.run()
  assert.deepEqual(calls, ['proxy false', 'stop', 'start'])
  network.stopNetworkDetection()
  assert.equal(timer.cancelled, true)
})
