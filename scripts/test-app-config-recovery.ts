import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import ts from 'typescript'
import {
  hardenAppConfigPermissions,
  loadAppConfigFile,
  loadAppConfigFileSync,
  shouldSeedDefaultAppConfig,
  writeAppConfigFile
} from '../src/main/config/app-loader'
import { isDeepStrictEqual } from 'node:util'
import { assertManagedConfig } from '../src/shared/managed-id'
import { parseProfileUpdateInterval } from '../src/shared/profile-update'
import { deepMerge } from '../src/main/utils/merge'
import { writePrivateTextFileAtomic } from '../src/main/config/atomic-file'

const validMain = 'language: en\nsysProxy:\n  enable: true\n'
const validBackup = 'language: zh-Hant\nsysProxy:\n  enable: false\n'

function withConfigPath(t: TestContext): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'kokorobox-config-recovery-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return path.join(directory, 'config.yaml')
}

async function assertBothLoaders(configPath: string, expectedLanguage?: string): Promise<void> {
  assert.equal((await loadAppConfigFile(configPath))?.language, expectedLanguage)
  assert.equal(loadAppConfigFileSync(configPath)?.language, expectedLanguage)
}

test('valid primary config takes precedence over backup', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, validMain)
  writeFileSync(`${configPath}.backup`, validBackup)
  await assertBothLoaders(configPath, 'en')
})

test('missing, corrupt, and unreadable primary configs recover from a valid backup', async (t) => {
  const configPath = withConfigPath(t)
  assert.equal(shouldSeedDefaultAppConfig(configPath), true)
  writeFileSync(`${configPath}.backup`, validBackup)
  assert.equal(shouldSeedDefaultAppConfig(configPath), false)
  await assertBothLoaders(configPath, 'zh-Hant')

  writeFileSync(configPath, 'language: en\nsysProxy: [invalid]\n')
  await assertBothLoaders(configPath, 'zh-Hant')

  rmSync(configPath)
  mkdirSync(configPath)
  await assertBothLoaders(configPath, 'zh-Hant')
})

test('both invalid candidates leave selection to the default config', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, 'sysProxy: null\n')
  writeFileSync(`${configPath}.backup`, 'sysProxy: [invalid]\n')
  await assertBothLoaders(configPath)
})

test('writing after backup recovery preserves the valid backup', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, 'sysProxy: [damaged]\n')
  writeFileSync(`${configPath}.backup`, validBackup)

  await writeAppConfigFile(configPath, validMain, 'win32')

  assert.equal(readFileSync(`${configPath}.backup`, 'utf8'), validBackup)
  await assertBothLoaders(configPath, 'en')
})

test('app config writes and backups use owner-only permissions on Unix', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, validBackup, { mode: 0o644 })

  await writeAppConfigFile(configPath, validMain, 'linux')

  assert.equal(statSync(configPath).mode & 0o777, 0o600)
  assert.equal(statSync(`${configPath}.backup`).mode & 0o777, 0o600)
})

test('existing app config files are hardened to owner-only permissions', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, validMain)
  writeFileSync(`${configPath}.backup`, validBackup)
  chmodSync(configPath, 0o644)
  chmodSync(`${configPath}.backup`, 0o644)

  await hardenAppConfigPermissions(configPath, 'linux')

  assert.equal(statSync(configPath).mode & 0o777, 0o600)
  assert.equal(statSync(`${configPath}.backup`).mode & 0o777, 0o600)
})

test('initial app config creation uses the hardened atomic writer', () => {
  const init = readFileSync('src/main/utils/init.ts', 'utf8')

  assert.match(init, /writeAppConfigFile\(appConfigPath\(\), stringifyYaml\(defaultConfig\)\)/)
  assert.match(init, /await hardenAppConfigPermissions\(appConfigPath\(\)\)/)
})

function loadTransactionalAppConfigModule() {
  const defaultConfig = {
    language: 'system',
    sysProxy: { enable: false, mode: 'manual' }
  } as AppConfig
  let persistedConfig = structuredClone(defaultConfig)
  let writeError: Error | undefined
  const source = ts.transpileModule(readFileSync('src/main/config/app.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const dependencies: Record<string, unknown> = {
    '../utils/dirs': { appConfigPath: () => '/mock/config.yaml' },
    '../utils/yaml': { stringifyYaml: (value: AppConfig) => JSON.stringify(value) },
    '../utils/merge': { deepMerge },
    '../utils/template': { defaultConfig },
    '../../shared/build-flags': {
      systemCoreDefaultPath: '',
      systemCoreOnlyBuild: false
    },
    './app-loader': {
      parseValidAppConfig: (content: string) => JSON.parse(content) as AppConfig,
      loadAppConfigFile: async () => structuredClone(persistedConfig),
      loadAppConfigFileSync: () => structuredClone(persistedConfig),
      writeAppConfigFile: async (_path: string, content: string) => {
        if (writeError) throw writeError
        persistedConfig = JSON.parse(content) as AppConfig
      }
    },
    'node:fs/promises': {
      readFile: async () => {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      }
    },
    './atomic-file': { writePrivateTextFileAtomic: async () => {} }
  }
  const module = { exports: {} as typeof import('../src/main/config/app') }
  new Function('require', 'module', 'exports', source)(
    (name: string) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`)
      return dependencies[name]
    },
    module,
    module.exports
  )

  return {
    api: module.exports,
    defaultConfig,
    failNextWrite(error: Error) {
      writeError = error
    },
    allowWrites() {
      writeError = undefined
    },
    persisted: () => structuredClone(persistedConfig)
  }
}

test('failed app config writes do not commit cache changes or mutate defaults', async () => {
  const loaded = loadTransactionalAppConfigModule()
  const initial = await loaded.api.getAppConfig()
  assert.equal(initial.sysProxy.enable, false)
  loaded.failNextWrite(new Error('disk full'))

  await assert.rejects(loaded.api.patchAppConfig({ sysProxy: { enable: true } }), /disk full/)

  assert.equal((await loaded.api.getAppConfig()).sysProxy.enable, false)
  assert.equal(loaded.defaultConfig.sysProxy.enable, false)
  assert.equal(loaded.persisted().sysProxy.enable, false)

  loaded.allowWrites()
  await loaded.api.patchAppConfig({ sysProxy: { enable: true } })
  assert.equal((await loaded.api.getAppConfig()).sysProxy.enable, true)
  assert.equal(loaded.persisted().sysProxy.enable, true)
})

test('secret migration removes WebDAV password from primary config and recovery backup', async () => {
  const defaultConfig = { sysProxy: { enable: false }, webdavPassword: 'old-password' } as AppConfig
  let primary = structuredClone(defaultConfig)
  let backup = structuredClone(defaultConfig)
  const source = ts.transpileModule(readFileSync('src/main/config/app.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const dependencies: Record<string, unknown> = {
    '../utils/dirs': { appConfigPath: () => '/mock/config.yaml' },
    '../utils/yaml': { stringifyYaml: JSON.stringify },
    '../utils/merge': { deepMerge },
    '../utils/template': { defaultConfig },
    '../../shared/build-flags': { systemCoreDefaultPath: '', systemCoreOnlyBuild: false },
    './app-loader': {
      loadAppConfigFile: async () => structuredClone(primary),
      loadAppConfigFileSync: () => structuredClone(primary),
      parseValidAppConfig: (content: string) => JSON.parse(content) as AppConfig,
      writeAppConfigFile: async (_path: string, content: string) => {
        backup = structuredClone(primary)
        primary = JSON.parse(content) as AppConfig
      }
    },
    'node:fs/promises': { readFile: async () => JSON.stringify(backup) },
    './atomic-file': {
      writePrivateTextFileAtomic: async (_path: string, content: string) => {
        backup = JSON.parse(content) as AppConfig
      }
    }
  }
  const module = { exports: {} as typeof import('../src/main/config/app') }
  new Function('require', 'module', 'exports', source)(
    (name: string) => dependencies[name],
    module,
    module.exports
  )
  await module.exports.removeLegacyAppSecret('webdavPassword')
  assert.equal(primary.webdavPassword, undefined)
  assert.equal(backup.webdavPassword, undefined)
})

function loadTransactionalControlledConfigModule(
  initialConfig: Partial<MihomoConfig> = {
    dns: { enable: true },
    sniffer: { enable: true }
  }
) {
  const defaultConfig = {
    dns: { enable: true, ipv6: true, nameserver: ['default.example'] },
    sniffer: { enable: true }
  } as Partial<MihomoConfig>
  let persistedConfig = structuredClone(initialConfig)
  let writeError: Error | undefined
  const generatedConfigs: Partial<MihomoConfig>[] = []
  const overrides = { controlDns: true, controlSniff: true }
  const source = ts.transpileModule(readFileSync('src/main/config/controledMihomo.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const dependencies: Record<string, unknown> = {
    '../utils/dirs': { controledMihomoConfigPath: () => '/mock/mihomo.yaml' },
    'fs/promises': {
      readFile: async () => JSON.stringify(persistedConfig),
      writeFile: async (_path: string, content: string) => {
        if (writeError) throw writeError
        persistedConfig = JSON.parse(content) as Partial<MihomoConfig>
      }
    },
    '../utils/yaml': {
      parseYaml: (content: string) => JSON.parse(content),
      stringifyYaml: (value: Partial<MihomoConfig>) => JSON.stringify(value)
    },
    '../core/manager': {},
    './profile-key-transaction': {},
    '../core/factory': {
      generateProfile: async (config: Partial<MihomoConfig>) => {
        generatedConfigs.push(structuredClone(config))
      }
    },
    './app': {
      getAppConfig: async () => overrides
    },
    '../utils/template': { defaultControledMihomoConfig: defaultConfig },
    '../utils/merge': { deepMerge },
    './atomic-file': {
      writePrivateTextFileAtomic: async (_path: string, content: string) => {
        if (writeError) throw writeError
        persistedConfig = JSON.parse(content) as Partial<MihomoConfig>
      }
    }
  }
  const module = { exports: {} as typeof import('../src/main/config/controledMihomo') }
  new Function('require', 'module', 'exports', source)(
    (name: string) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`)
      return dependencies[name]
    },
    module,
    module.exports
  )

  return {
    api: module.exports,
    defaultConfig,
    generatedConfigs,
    overrides,
    failWrites(error: Error) {
      writeError = error
    },
    allowWrites() {
      writeError = undefined
    },
    persisted: () => structuredClone(persistedConfig)
  }
}

test('controlled Mihomo writes are serialized without mutating defaults or failed-write cache', async () => {
  const loaded = loadTransactionalControlledConfigModule()
  await loaded.api.getControledMihomoConfig()
  loaded.failWrites(new Error('write failure'))

  await assert.rejects(
    loaded.api.patchControledMihomoConfig({ dns: { nameserver: ['changed.example'] } }),
    /write failure/
  )

  assert.deepEqual((await loaded.api.getControledMihomoConfig()).dns, { enable: true })
  assert.deepEqual(loaded.persisted().dns, { enable: true })
  assert.deepEqual(loaded.defaultConfig.dns?.nameserver, ['default.example'])
  assert.deepEqual(loaded.generatedConfigs.at(-1)?.dns?.nameserver, ['changed.example'])

  loaded.allowWrites()
  await loaded.api.patchControledMihomoConfig({ dns: { nameserver: ['saved.example'] } })
  assert.deepEqual((await loaded.api.getControledMihomoConfig()).dns?.nameserver, ['saved.example'])
  assert.deepEqual(loaded.persisted().dns?.nameserver, ['saved.example'])
})

test('temporarily using subscription DNS and sniffing preserves the saved overrides across reloads', async () => {
  const saved = {
    dns: { enable: true, nameserver: ['custom.example'], 'use-hosts': true },
    hosts: { 'internal.example': '192.0.2.1' },
    sniffer: { enable: true, 'skip-domain': ['+.internal.example'] }
  }
  const loaded = loadTransactionalControlledConfigModule(saved)
  loaded.overrides.controlDns = false
  loaded.overrides.controlSniff = false
  await loaded.api.patchControledMihomoConfig({})
  assert.deepEqual(loaded.persisted(), saved)

  await loaded.api.patchControledMihomoConfig({ 'mixed-port': 18341 })
  const expected = { ...saved, 'mixed-port': 18341 }
  assert.deepEqual(await loaded.api.getControledMihomoConfig(true), expected)
  loaded.overrides.controlDns = true
  loaded.overrides.controlSniff = true
  await loaded.api.patchControledMihomoConfig({})
  assert.deepEqual(loaded.generatedConfigs.at(-1), expected)
  assert.deepEqual(loaded.persisted(), expected)
})

test('unrelated controlled config patches preserve custom DNS without an IPv6 field across reloads', async () => {
  const dns: MihomoDNSConfig = {
    enable: true,
    'default-nameserver': ['tls://1.1.1.1'],
    nameserver: ['https://custom.example/dns-query'],
    'nameserver-policy': { 'example.com': ['https://policy.example/dns-query'] },
    'fake-ip-filter': ['custom.example'],
    'proxy-server-nameserver': []
  }
  for (const existing of [dns, { ...dns, ipv6: false }, { ...dns, ipv6: true }, {}]) {
    const loaded = loadTransactionalControlledConfigModule({ dns: existing })
    await loaded.api.patchControledMihomoConfig({ 'mixed-port': 18341 })
    assert.deepEqual(loaded.persisted().dns, existing)
    assert.deepEqual(loaded.generatedConfigs.at(-1)?.dns, existing)
    assert.deepEqual((await loaded.api.getControledMihomoConfig(true)).dns, existing)
    // Startup migrations can patch unrelated, newly introduced core options.
    await loaded.api.patchControledMihomoConfig({ 'tcp-concurrent': true })
    assert.deepEqual(loaded.persisted().dns, existing)
    assert.equal(loaded.persisted()['mixed-port'], 18341)
  }
})

test('partial DNS edits preserve unedited custom DNS fields when IPv6 is omitted', async () => {
  const dns: MihomoDNSConfig = {
    enable: false,
    nameserver: [],
    'default-nameserver': ['tls://1.1.1.1'],
    'nameserver-policy': { 'example.com': 'system' }
  }
  const loaded = loadTransactionalControlledConfigModule({ dns })
  const nameserver = ['https://changed.example/dns-query']
  await loaded.api.patchControledMihomoConfig({ dns: { nameserver } })
  assert.deepEqual(loaded.persisted().dns, { ...dns, nameserver })
  assert.deepEqual(loaded.generatedConfigs.at(-1)?.dns, { ...dns, nameserver })
})

test('missing controlled DNS is initialized without changing the default template', async () => {
  const loaded = loadTransactionalControlledConfigModule({ sniffer: { enable: true } })
  const defaults = structuredClone(loaded.defaultConfig)
  await loaded.api.patchControledMihomoConfig({ 'mixed-port': 18341 })
  assert.deepEqual(loaded.persisted().dns, defaults.dns)
  await loaded.api.patchControledMihomoConfig({ dns: { nameserver: ['custom.example'] } })
  assert.deepEqual(loaded.defaultConfig, defaults)
  assert.deepEqual(loaded.persisted().dns, { ...defaults.dns, nameserver: ['custom.example'] })
})

test('controlled DNS saves replace routing and fallback policy maps rather than retaining old keys', async () => {
  const loaded = loadTransactionalControlledConfigModule()
  await loaded.api.patchControledMihomoConfig({
    dns: {
      'nameserver-policy': { 'geosite:cn': ['223.5.5.5'] },
      'proxy-server-nameserver-policy': { '+.example.com': ['119.29.29.29'] },
      fallback: ['https://dns.alidns.com/dns-query'],
      'fallback-filter': { geoip: true, 'geoip-code': 'CN' }
    }
  })
  await loaded.api.patchControledMihomoConfig({
    dns: {
      'nameserver-policy': { '+.arpa': ['system'] },
      'proxy-server-nameserver-policy': {},
      fallback: [],
      'fallback-filter': {}
    }
  })
  for (const dns of [
    loaded.persisted().dns,
    (await loaded.api.getControledMihomoConfig()).dns,
    loaded.generatedConfigs.at(-1)?.dns
  ]) {
    assert.deepEqual(dns?.['nameserver-policy'], { '+.arpa': ['system'] })
    assert.deepEqual(dns?.['proxy-server-nameserver-policy'], {})
    assert.deepEqual(dns?.['fallback-filter'], {})
    assert.deepEqual(dns?.fallback, [])
  }
})

test('shared private atomic writer replaces files with owner-only permissions', async (t) => {
  const configPath = withConfigPath(t)
  writeFileSync(configPath, 'old', { mode: 0o644 })

  await writePrivateTextFileAtomic(configPath, 'new', 'linux')

  assert.equal(readFileSync(configPath, 'utf8'), 'new')
  assert.equal(statSync(configPath).mode & 0o777, 0o600)
})

function loadTransactionalProfileConfigModule() {
  let persistedConfig = { items: [] } as ProfileConfig
  let writeError: Error | undefined
  const source = ts.transpileModule(readFileSync('src/main/config/profile.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const noOp = async () => undefined
  const dependencies: Record<string, unknown> = {
    'node:util': { isDeepStrictEqual },
    '../../shared/managed-id': { assertManagedConfig },
    '../../shared/profile-update': { parseProfileUpdateInterval },
    '../utils/log': { appendAppLog: noOp },
    './profile-key-transaction': {
      recoverProfileKeyTransaction: noOp,
      writeProfileKeyTransaction: noOp,
      readProfileKeySnapshot: noOp
    },
    '../../shared/i18n': { tr: (message: string) => message },
    './controledMihomo': { getControledMihomoConfig: async () => ({}) },
    '../utils/dirs': {
      dataDir: () => '/mock',
      mihomoProfileWorkDir: (id: string) => `/mock/work/${id}`,
      mihomoWorkDir: () => '/mock/work',
      profileConfigPath: () => '/mock/profile.yaml',
      profilePath: (id: string) => `/mock/${id}.yaml`
    },
    '../core/profileUpdater': { addProfileUpdater: noOp, delProfileUpdater: noOp },
    'fs/promises': {
      readFile: async () => JSON.stringify(persistedConfig),
      writeFile: noOp,
      rm: noOp,
      mkdir: noOp,
      rename: noOp
    },
    'kokorobox-native': {
      fileToStr: () => ({ outputs: {} }),
      repairManagedFilePermissions: noOp
    },
    '../core/manager': { restartCore: noOp },
    './app': { getAppConfig: async () => ({}) },
    fs: { existsSync: () => false },
    axios: { __esModule: true, default: { get: noOp, isAxiosError: () => false } },
    https: { __esModule: true, default: { Agent: class {} } },
    '../utils/yaml': {
      parseYaml: (content: string) => JSON.parse(content),
      stringifyYaml: (value: ProfileConfig) => JSON.stringify(value)
    },
    '../utils/template': { defaultProfile: {} },
    path,
    '../utils/merge': { deepMerge },
    '../utils/userAgent': { getUserAgent: async () => 'KokoroBox/test' },
    '../utils/age': {
      decryptAgeText: async (value: string) => value,
      encryptAgeText: async (value: string) => value,
      isAgeEncryptedText: () => false
    },
    '../utils/url': { isHttpUrl: () => true },
    '../kokoro/client': { downloadKokoroProfile: noOp },
    '../kokoro/profile-check': { validateMihomoProfileContent: noOp },
    '../utils/pinnedHttpsAgent': { createPinnedHttpsAgent: () => ({}) },
    './atomic-file': {
      writePrivateTextFileAtomic: async (_path: string, content: string) => {
        if (writeError) throw writeError
        persistedConfig = JSON.parse(content) as ProfileConfig
      }
    }
  }
  const module = { exports: {} as typeof import('../src/main/config/profile') }
  new Function('require', 'module', 'exports', source)(
    (name: string) => {
      assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`)
      return dependencies[name]
    },
    module,
    module.exports
  )

  return {
    api: module.exports,
    failWrites(error: Error) {
      writeError = error
    },
    allowWrites() {
      writeError = undefined
    },
    persisted: () => structuredClone(persistedConfig)
  }
}

test('profile config commits cloned cache only after an atomic write succeeds', async () => {
  const loaded = loadTransactionalProfileConfigModule()
  const mutableRead = await loaded.api.getProfileConfig()
  mutableRead.current = 'caller-mutation'
  assert.equal((await loaded.api.getProfileConfig()).current, undefined)

  loaded.failWrites(new Error('profile write failure'))
  await assert.rejects(
    loaded.api.setProfileConfig({ items: [], current: 'failed' }),
    /profile write failure/
  )
  assert.equal((await loaded.api.getProfileConfig()).current, undefined)
  assert.equal(loaded.persisted().current, undefined)

  loaded.allowWrites()
  await loaded.api.setProfileConfig({ items: [], current: 'saved' })
  assert.equal((await loaded.api.getProfileConfig()).current, 'saved')
  assert.equal(loaded.persisted().current, 'saved')
})
