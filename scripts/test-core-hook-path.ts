import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { setImmediate as nextTurn } from 'node:timers/promises'
import ts from 'typescript'
import {
  resolveCoreHookDirectory,
  resolveCoreHookTouchCommand,
  resolveCoreStartupMode
} from '../src/main/core/coreHookPath'

test('Windows core startup hooks stay in the writable user-data directory', () => {
  assert.equal(
    resolveCoreHookDirectory('win32', 'C:\\Users\\user\\AppData\\Roaming\\KokoroBox'),
    'C:\\Users\\user\\AppData\\Roaming\\KokoroBox\\core-hooks'
  )
})

test('non-Windows core startup hooks remain under the active user-data directory', () => {
  assert.equal(
    resolveCoreHookDirectory('darwin', '/Users/user/Library/Application Support/KokoroBox'),
    '/Users/user/Library/Application Support/KokoroBox/core-hooks'
  )
})

test('Windows post-up command quotes paths containing spaces', () => {
  assert.equal(
    resolveCoreHookTouchCommand(
      'win32',
      'C:\\Users\\Example User\\AppData\\Roaming\\KokoroBox\\core-hooks\\startup.up'
    ),
    'type nul > "C:\\Users\\Example User\\AppData\\Roaming\\KokoroBox\\core-hooks\\startup.up"'
  )
})

test('Windows uses log readiness instead of a fatal shell post-up hook', () => {
  assert.equal(resolveCoreStartupMode('win32', 'post-up'), 'log')
  assert.equal(resolveCoreStartupMode('win32', 'log'), 'log')
  assert.equal(resolveCoreStartupMode('darwin', 'post-up'), 'post-up')
  assert.equal(resolveCoreStartupMode('linux', 'log'), 'log')
})

test('direct Mihomo processes cannot create a visible Windows console', () => {
  const managerSource = readFileSync('src/main/core/manager.ts', 'utf8')
  assert.match(
    managerSource,
    /spawn\(corePath, spawnArgs,[\s\S]*windowsHide: process\.platform === 'win32'/
  )
})

function directCoreFixture(
  options: {
    exitDuringInspection?: boolean
    probe?: () => Promise<void>
    onStop?: () => void
  } = {}
) {
  const source = ts.createSourceFile(
    'manager.ts',
    readFileSync('src/main/core/manager.ts', 'utf8'),
    ts.ScriptTarget.Latest
  )
  const start = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'startCore'
  )
  assert.ok(start)
  const { outputText } = ts.transpileModule(start.getText(source), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  })
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null
  })
  let wrotePid = false
  const events: string[] = []
  let timer: (() => void) | undefined
  const directCoreState = { retry: 0, child: undefined as typeof child | undefined }
  const noop = async (): Promise<void> => {}
  const dependencies = {
    process: { platform: 'win32' },
    getAppConfig: async () => ({}),
    getControledMihomoConfig: async () => ({}),
    getProfileConfig: async () => ({}),
    resolveCoreStartupMode,
    mihomoCorePath: () => 'mihomo.exe',
    generateProfile: noop,
    stopCore: noop,
    setMihomoLogSource: noop,
    createCoreEnvironment: () => ({}),
    appendAppLog: noop,
    createCoreSpawnArgs: () => [],
    ctlParam: '-ext-ctl-pipe',
    createProviderInitializationTracker: () => ({
      track: () => {},
      isReady: (line: string) => line === 'ready'
    }),
    isControllerReadyLog: (line: string) => line === 'ready',
    isControllerListenError: () => false,
    isUpdaterFinishedLog: () => false,
    getRuntimeConfig: async () => ({}),
    createLogWritable: () => new PassThrough(),
    directCoreState,
    setTimeout: (fn: () => void, delay: number) => {
      assert.equal(delay, 30_000)
      timer = fn
      return { unref: () => {} }
    },
    clearTimeout: () => {
      timer = undefined
    },
    mihomoConfig: async () => {
      events.push('probe')
      await options.probe?.()
    },
    startMihomoApiStreams: async () => events.push('streams'),
    waitForMihomoReady: noop,
    completeCoreInitialization: async () => events.push('init'),
    withRuntimeWrite: (task: () => Promise<void>) => task(),
    stopChildProcess: async (target: typeof child) => {
      assert.equal(target, child)
      events.push('stop')
      options.onStop?.()
    },
    rm: async (file: string) => {
      assert.equal(file, 'fixture/core.pid')
      events.push('remove PID')
    },
    spawn: () => child,
    os: { setPriority: noop, constants: { priority: {} } },
    handleDirectCoreLogData: noop,
    flushDirectCoreLogNotifications: noop,
    tr: (_key: string, [message]: string[]) => message,
    createInterface,
    captureCoreProcess: async () => {
      if (!options.exitDuringInspection) return null
      child.stderr.end('Parse config error: invalid listener\n')
      child.stdout.end()
      child.exitCode = 1
      child.emit('close', 1, null)
      return null
    },
    dataDir: () => 'fixture',
    path: { join: () => 'fixture/core.pid' },
    writeFile: async () => {
      wrotePid = true
    }
  }
  const startCore = new Function(
    'exports',
    ...Object.keys(dependencies),
    outputText + '\nreturn startCore'
  )({}, ...Object.values(dependencies)) as () => Promise<Promise<void>[]>
  const run = async () => Promise.all(await startCore())
  const expire = async (): Promise<void> => {
    await nextTurn()
    assert.ok(timer)
    const callback = timer
    timer = undefined
    callback()
  }
  return { run, child, directCoreState, expire, events, wrotePid: () => wrotePid }
}

test('a direct core exiting during PID inspection reports its startup error without saving a stale PID', async () => {
  const f = directCoreFixture({ exitDuringInspection: true })
  await assert.rejects(f.run(), /code: 1.*\nParse config error: invalid listener/)
  assert.equal(f.wrotePid(), false)
})

test('a direct core with missing logs can finish through the controller probe', async () => {
  const f = directCoreFixture()
  const started = f.run()
  await f.expire()
  await started
  assert.deepEqual(f.events, ['probe', 'streams', 'init'])
})

test('a slow direct core initializes once if its logs arrive during a retry probe', async () => {
  let finishProbe!: () => void
  const f = directCoreFixture({
    probe: async () => {
      if (f.events.length === 1) throw new Error('not ready')
      await new Promise<void>((resolve) => {
        finishProbe = resolve
      })
    }
  })
  const started = f.run()
  await f.expire()
  await f.expire()
  f.child.stdout.write('ready\n')
  await started
  finishProbe()
  await nextTurn()
  assert.deepEqual(f.events, ['probe', 'probe', 'streams', 'init'])
})

test('failed readiness probes clean up only the same direct child', async () => {
  for (const replace of ['never', 'during probe', 'during stop']) {
    const f = directCoreFixture({
      probe: async () => {
        if (replace === 'during probe' && f.events.length === 2)
          f.directCoreState.child = { ...f.child }
        throw new Error('unavailable')
      },
      onStop: () => {
        if (replace === 'during stop') f.directCoreState.child = { ...f.child }
      }
    })
    const failed = assert.rejects(f.run(), /Timed out waiting for core logs/)
    await f.expire()
    await f.expire()
    await failed
    const expected = ['probe', 'probe']
    if (replace !== 'during probe') expected.push('stop')
    if (replace === 'never') expected.push('remove PID')
    assert.deepEqual(f.events, expected)
    assert.equal(Boolean(f.directCoreState.child), replace !== 'never')
  }
})

test('TUN verifies elevation on Windows and manages DNS on macOS across restarts', async () => {
  const source = ts.createSourceFile(
    'manager.ts',
    readFileSync('src/main/core/manager.ts', 'utf8'),
    ts.ScriptTarget.Latest
  )
  const functions = source.statements
    .filter(ts.isFunctionDeclaration)
    .filter((node) => ['setTunEnabled', 'reconcileTunStartup'].includes(node.name?.text ?? ''))
  assert.equal(functions.length, 2)
  const { outputText } = ts.transpileModule(
    functions.map((node) => node.getText(source)).join('\n'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }
  )

  let admin = false
  let runtimeTun = false
  const platform = { platform: 'win32' }
  let restartFailure: Error | undefined
  const config = { tun: { enable: false }, dns: { enable: false } }
  const events: string[] = []
  const dependencies = {
    process: platform,
    isRunningAsAdmin: () => admin,
    getAppConfig: async () => ({ corePermissionMode: 'elevated', autoSetDNSMode: 'service' }),
    getControledMihomoConfig: async () => structuredClone(config),
    patchControledMihomoConfig: async (patch: Partial<typeof config>) => {
      assert.ok(patch.tun)
      config.tun.enable = patch.tun.enable
      if (patch.dns) config.dns.enable = patch.dns.enable
      events.push(`persist:${config.tun.enable}`)
    },
    mihomoConfig: async () => ({ tun: { enable: runtimeTun } }),
    restartCore: async () => {
      if (restartFailure) throw restartFailure
      if (config.tun.enable) {
        await controller.reconcileTunStartup(
          'level=error msg="Start TUN listening error: configure tun interface: Access is denied."'
        )
      }
    },
    recoverDNS: async () => {
      events.push('recover DNS')
    },
    setPublicDNS: async () => {
      events.push('acquire DNS')
    },
    publishTunConfig: () => events.push(`publish:${config.tun.enable}`),
    showNotification: ({ body }: { body: string }) => events.push(body),
    tr: (value: string) => value
  }
  const controller = new Function(
    'dependencies',
    'exports',
    `const { ${Object.keys(dependencies).join(', ')} } = dependencies;
    let tunChangeTask = Promise.resolve();
    ${outputText}
    return { setTunEnabled, reconcileTunStartup };`
  )(dependencies, {}) as {
    setTunEnabled: (enabled: boolean) => Promise<boolean>
    reconcileTunStartup: (startupOutput: string) => Promise<void>
  }

  await assert.rejects(controller.setTunEnabled(true), /Run as administrator/)
  assert.deepEqual(events, [])

  admin = true
  restartFailure = new Error('core exited')
  await assert.rejects(controller.setTunEnabled(true), /core exited/)
  assert.deepEqual(config, { tun: { enable: false }, dns: { enable: false } })
  assert.deepEqual(events.splice(0), ['persist:true', 'persist:false', 'publish:false'])

  restartFailure = undefined
  assert.equal(await controller.setTunEnabled(true), false)
  assert.deepEqual(events.splice(0), [
    'persist:true',
    'persist:false',
    'recover DNS',
    'publish:false',
    'configure tun interface: Access is denied.',
    'publish:false'
  ])

  runtimeTun = true
  restartFailure = new Error('log level update failed')
  await assert.rejects(controller.setTunEnabled(true), /log level update failed/)
  assert.equal(config.tun.enable, true)
  assert.deepEqual(events.splice(0), ['persist:true', 'publish:true'])

  restartFailure = undefined
  assert.equal(await controller.setTunEnabled(false), false)
  assert.equal(await controller.setTunEnabled(true), true)
  assert.equal(await controller.setTunEnabled(false), false)
  assert.deepEqual(events, [
    'persist:false',
    'publish:false',
    'persist:true',
    'publish:true',
    'persist:false',
    'publish:false'
  ])

  platform.platform = 'darwin'
  events.length = 0
  runtimeTun = false
  restartFailure = new Error('service failed')
  await assert.rejects(controller.setTunEnabled(true), /service failed/)
  assert.deepEqual(events.splice(0), [
    'persist:true',
    'recover DNS',
    'persist:false',
    'publish:false'
  ])
  assert.equal(config.tun.enable, false)

  restartFailure = undefined
  runtimeTun = true
  assert.equal(await controller.setTunEnabled(true), true)
  assert.deepEqual(events, ['persist:true', 'acquire DNS', 'publish:true'])
})
