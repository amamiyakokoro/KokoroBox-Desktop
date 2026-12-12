import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import ts from 'typescript'
import { launchDetachedProcess } from '../src/main/resolve/detached-process'
import { isNewerRelease } from '../src/shared/release-version'
import { parseYaml } from '../src/main/utils/yaml'

test('stable update checks skip older manifests and preserve the exact release tag for both drawers', async () => {
  const source = ts.createSourceFile(
    'autoUpdater.ts',
    readFileSync('src/main/resolve/autoUpdater.ts', 'utf8'),
    ts.ScriptTarget.ES2022,
    true
  )
  const code = source.statements
    .filter(ts.isFunctionDeclaration)
    .filter((node) =>
      ['checkUpdate', 'getGitHubAuthHeaders', 'resolveReleaseTag'].includes(node.name?.text ?? '')
    )
    .map((node) => node.getText(source))
    .join('\n')
  let manifest = ''
  const deps = {
    process: { platform: 'win32' },
    app: { getVersion: () => '4.26.12-2' },
    getAppConfig: async () => ({ updateChannel: 'stable' }),
    getControledMihomoConfig: async () => ({ 'mixed-port': 0 }),
    getGitHubToken: async () => '',
    axios: { get: async () => ({ data: manifest }) },
    UPDATE_MANIFEST_URLS: { stable: 'fixture' },
    __KOKOROBOX_BUILD_NUMBER__: 100,
    parseYaml,
    isNewerRelease,
    tr: (message: string) => message
  }
  const check = new Function(
    'exports',
    ...Object.keys(deps),
    ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText + '\nreturn checkUpdate'
  )({}, ...Object.values(deps)) as () => Promise<AppVersion | undefined>
  manifest = 'version: 4.26.12-1'
  assert.equal(await check(), undefined)
  manifest = 'version: 4.26.12-3\ntag: v4.26.12-3\nchangelog: New'
  assert.deepEqual(await check(), { version: '4.26.12-3', tag: 'v4.26.12-3', changelog: 'New' })
  manifest = 'version: 4.26.12-3\ntag: v4.26.12-4'
  await assert.rejects(check(), /release tag/)
  manifest = 'version: 4.26.13-rolling-1234567\ntag: rolling'
  await assert.rejects(check(), /release tag/)
  const settings = readFileSync('src/renderer/src/components/settings/actions.tsx', 'utf8')
  assert.match(settings, /setUpdate\(nextVersion\)/)
  assert.match(settings, /<UpdaterDrawer[^>]*[\s\S]*?tag=\{update\.tag\}/)
  const button = readFileSync('src/renderer/src/components/updater/updater-button.tsx', 'utf8')
  assert.match(button, /tag=\{latest\.tag\}/)
})

function fixture() {
  const calls: string[] = []
  const child = new EventEmitter() as ChildProcess
  child.unref = () => {
    calls.push('unref')
  }
  const spawnProcess = (() => child) as typeof spawn
  const bytes = Buffer.from('installer fixture')
  const hash = createHash('sha256').update(bytes).digest('hex')
  const file = 'kokorobox-desktop-windows-4.26.10-4-x64-setup.exe'
  const source = ts.createSourceFile(
    'autoUpdater.ts',
    readFileSync('src/main/resolve/autoUpdater.ts', 'utf8'),
    ts.ScriptTarget.ES2022,
    true
  )
  const node = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'downloadAndInstallUpdate'
  )!
  const code = ts.transpileModule(node.getText(source), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  const deps = {
    resolveReleaseTag: (version: string) => version,
    process: { platform: 'win32', arch: 'x64' },
    getControledMihomoConfig: async () => ({ 'mixed-port': 0 }),
    getGitHubToken: async () => '',
    isPortable: () => false,
    downloadCancelToken: null,
    getGitHubAuthHeaders: () => ({}),
    axios: {
      CancelToken: { source: () => ({ token: {} }) },
      get: async () => ({ data: { assets: [{ name: file, digest: `sha256:${hash}` }] } }),
      isCancel: () => false
    },
    mainWindow: { webContents: { send: () => {} } },
    existsSync: () => true,
    path,
    dataDir: () => '/fixture',
    readFile: async () => bytes,
    createHash,
    ensureWindowsInstallerTempSpace: async () => {},
    triggerSysProxy: async (enabled: boolean) => {
      calls.push(`proxy:${enabled}`)
    },
    pauseServiceFallbackForAppUpdate: async () => {
      calls.push('pause')
    },
    clearAppUpdateServiceFallbackPause: async () => {
      calls.push('resume')
    },
    launchDetachedProcess: async (file: string, args: string[]) => {
      calls.push('launch')
      await launchDetachedProcess(file, args, spawnProcess)
    },
    systemCoreOnlyBuild: false,
    setNotQuitDialog: () => {},
    app: {
      quit: () => {
        calls.push('quit')
      }
    },
    getAppConfig: async () => ({ sysProxy: { enable: true } }),
    appendAppLog: async () => {},
    rm: async () => {
      calls.push('delete')
    },
    tr: (message: string) => message
  }
  const run = new Function(
    ...Object.keys(deps),
    `const exports={};${code};return exports.downloadAndInstallUpdate;`
  )(...Object.values(deps)) as (version: string) => Promise<void>
  return { run: () => run('4.26.10-4'), calls, child }
}
async function tick() {
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

test('installer launch waits for spawn before detaching or quitting', async () => {
  const f = fixture()
  const pending = f.run()
  await tick()
  assert.deepEqual(f.calls, ['proxy:false', 'pause', 'launch'])
  f.child.emit('spawn')
  await pending
  assert.deepEqual(f.calls, ['proxy:false', 'pause', 'launch', 'unref', 'quit'])
})

test('installer spawn failure restores proxy and fallback state without quitting', async () => {
  const f = fixture()
  const pending = f.run()
  await tick()
  const failure = new Error('permission denied')
  f.child.emit('error', failure)
  await assert.rejects(pending, (error) => error === failure)
  assert.deepEqual(f.calls, ['proxy:false', 'pause', 'launch', 'resume', 'proxy:true', 'delete'])
})

test('synchronous spawn failures are propagated', async () => {
  await assert.rejects(
    launchDetachedProcess('installer', [], (() => {
      throw new Error('invalid executable')
    }) as typeof spawn),
    /invalid executable/
  )
})
