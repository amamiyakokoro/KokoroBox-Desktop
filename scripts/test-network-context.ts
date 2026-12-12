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
