import assert from 'node:assert/strict'
import { test } from 'node:test'
import { constants, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'
import { assertManagedConfig } from '../src/shared/managed-id'
import { parseYaml } from '../src/main/utils/yaml'

function fixture(initial: OverrideItem[] = [], active: string[] = []) {
  const files = new Map<string, string>([
    ['/mock/override.yaml', JSON.stringify({ items: initial })]
  ])
  for (const item of initial) files.set(`/mock/${item.id}.${item.ext}`, 'original')
  const requests: ((value: { data: string }) => void)[] = []
  let configWrites = 0
  let failWrite = false
  const applied: string[][] = []
  const dependencies: Record<string, unknown> = {
    'node:crypto': { randomUUID },
    'node:util': { isDeepStrictEqual },
    '../../shared/managed-id': { assertManagedConfig },
    '../../shared/i18n': { tr: (message: string) => message },
    '../utils/dirs': {
      overrideConfigPath: () => '/mock/override.yaml',
      overridePath: (id: string, ext: string) => `/mock/${id}.${ext}`
    },
    './controledMihomo': { getControledMihomoConfig: async () => ({ 'mixed-port': 0 }) },
    './profile': {
      getCurrentProfileItem: async () => ({ override: active }),
      applyCurrentProfile: async () => {
        const config = JSON.parse(files.get('/mock/override.yaml')!) as OverrideConfig
        applied.push(config.items.map((item) => item.id))
      }
    },
    'fs/promises': {
      copyFile: async (source: string, target: string, flags: number) => {
        if (!files.has(source)) throw new Error('missing source')
        if (flags & constants.COPYFILE_EXCL && files.has(target)) throw new Error('target exists')
        files.set(target, files.get(source)!)
      },
      readFile: async (path: string) => files.get(path) || '',
      rm: async (path: string) => {
        files.delete(path)
      }
    },
    fs: { constants, existsSync: (path: string) => files.has(path) },
    axios: {
      __esModule: true,
      default: {
        get: async () =>
          new Promise((resolve) => {
            requests.push(resolve)
          }),
        isAxiosError: () => false
      }
    },
    https: { __esModule: true, default: { Agent: class {} } },
    '../utils/yaml': { parseYaml, stringifyYaml: JSON.stringify },
    '../utils/userAgent': { getUserAgent: async () => 'test' },
    '../utils/pinnedHttpsAgent': { createPinnedHttpsAgent: () => ({}) },
    './atomic-file': {
      writePrivateTextFileAtomic: async (path: string, content: string) => {
        if (path === '/mock/override.yaml') {
          if (failWrite) throw new Error('index write failed')
          configWrites++
        }
        files.set(path, content)
      }
    }
  }
  const code = ts.transpileModule(readFileSync('src/main/config/override.ts', 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText
  const exports = {} as typeof import('../src/main/config/override')
  new Function('require', 'exports', code)((name: string) => {
    assert.ok(Object.hasOwn(dependencies, name), name)
    return dependencies[name]
  }, exports)
  return {
    api: exports,
    files,
    requests,
    applied,
    configWrites: () => configWrites,
    failIndexWrite: () => {
      failWrite = true
    }
  }
}
const remote = {
  id: 'p',
  type: 'remote',
  ext: 'yaml',
  name: 'Original',
  url: 'https://example.test/p',
  global: false,
  updated: 1
} as OverrideItem
async function tick() {
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

test('parallel additions retain both entries and commit each configuration once', async () => {
  const f = fixture()
  await Promise.all(
    ['a', 'b'].map((id) => f.api.addOverrideItem({ id, type: 'local', ext: 'yaml', file: id }))
  )
  assert.deepEqual((await f.api.getOverrideConfig()).items.map((item) => item.id).sort(), [
    'a',
    'b'
  ])
  assert.equal(f.files.get('/mock/a.yaml'), 'a')
  assert.equal(f.files.get('/mock/b.yaml'), 'b')
  assert.equal(f.configWrites(), 2)
})

test('deletion during a download does not recreate content or metadata', async () => {
  const f = fixture([remote])
  const refresh = f.api.addOverrideItem(remote)
  await tick()
  await f.api.removeOverrideItem('p')
  f.requests[0]({ data: 'downloaded' })
  await refresh
  assert.deepEqual((await f.api.getOverrideConfig()).items, [])
  assert.equal(f.files.has('/mock/p.yaml'), false)
})

test('metadata edits during a download reject the old refresh and preserve user settings', async () => {
  const f = fixture([remote])
  const refresh = f.api.addOverrideItem(remote)
  await tick()
  await f.api.updateOverrideItem({ ...remote, global: true })
  f.requests[0]({ data: 'downloaded' })
  await assert.rejects(refresh, /Override changed during refresh/)
  assert.equal((await f.api.getOverrideConfig()).items[0].global, true)
  assert.equal(f.files.get('/mock/p.yaml'), 'original')
})

test('content edits invalidate an in-flight download even when metadata is unchanged', async () => {
  const f = fixture([remote])
  const refresh = f.api.addOverrideItem(remote)
  await tick()
  await f.api.setOverride('p', 'yaml', 'user edit')
  f.requests[0]({ data: 'downloaded' })
  await assert.rejects(refresh, /Override changed during refresh/)
  assert.equal(f.files.get('/mock/p.yaml'), 'user edit')
})

test('the mutation queue recovers from a failed operation and accepts the next update', async () => {
  const f = fixture([remote])
  await assert.rejects(f.api.updateOverrideItem({ ...remote, id: 'missing' }), /Override not found/)
  await f.api.updateOverrideItem({ ...remote, name: 'New name' })
  assert.equal((await f.api.getOverrideConfig()).items[0].name, 'New name')
})

test('changing an override type preserves its contents and deletion removes the moved file', async () => {
  const f = fixture([remote])
  await f.api.updateOverrideItem({ ...remote, ext: 'js' })
  assert.equal((await f.api.getOverrideItem('p'))?.ext, 'js')
  assert.equal(await f.api.getOverride('p', 'js'), 'original')
  assert.equal(f.files.has('/mock/p.yaml'), false)
  await f.api.removeOverrideItem('p')
  assert.equal(f.files.has('/mock/p.js'), false)
})

test('a failed type change keeps the old file and never overwrites another file', async () => {
  const f = fixture([remote])
  const update = () => f.api.updateOverrideItem({ ...remote, ext: 'js' })
  f.files.set('/mock/p.js', 'existing')
  await assert.rejects(update(), /target exists/)
  assert.equal(f.files.get('/mock/p.js'), 'existing')
  f.files.delete('/mock/p.js')
  f.failIndexWrite()
  await assert.rejects(update(), /index write failed/)
  assert.equal(f.files.has('/mock/p.js'), false)
  assert.equal((await f.api.getOverrideItem('p'))?.ext, 'yaml')
  assert.equal(await f.api.getOverride('p', 'yaml'), 'original')
})

test('switching back to the original type recovers files left by an earlier version', async () => {
  const f = fixture([remote])
  f.files.delete('/mock/p.yaml')
  f.files.set('/mock/p.js', 'previous script')
  await f.api.updateOverrideItem({ ...remote, ext: 'js' })
  assert.equal((await f.api.getOverrideItem('p'))?.ext, 'js')
  assert.equal(await f.api.getOverride('p', 'js'), 'previous script')
})

test('malformed YAML cannot install a global override or replace a working remote file', async () => {
  const f = fixture([remote])
  const add = f.api.addOverrideItem({ ...remote, id: 'new', global: true })
  await tick()
  f.requests[0]({ data: 'rules: [' })
  await assert.rejects(add)
  assert.equal(f.files.has('/mock/new.yaml'), false)
  const refresh = f.api.addOverrideItem(remote)
  await tick()
  f.requests[1]({ data: 'Subscription expired' })
  await assert.rejects(refresh, /YAML mapping/)
  assert.equal(f.files.get('/mock/p.yaml'), 'original')
  assert.equal(f.configWrites(), 0)
  assert.deepEqual(f.applied, [])
  await f.api.addOverrideItem({ id: 'draft', type: 'local', ext: 'yaml', global: true })
  assert.equal(f.files.get('/mock/draft.yaml'), '')
})

test('adding a global override and removing active overrides apply the saved configuration once', async () => {
  const f = fixture([remote], [remote.id])
  await f.api.addOverrideItem({ id: 'other', type: 'local', ext: 'yaml', file: 'rules: []' })
  await f.api.removeOverrideItem('other')
  assert.deepEqual(f.applied, [])
  const add = f.api.addOverrideItem({ ...remote, id: '', global: true })
  await tick()
  assert.deepEqual(f.applied, [])
  f.requests[0]({ data: 'rules: []' })
  await add
  const global = (await f.api.getOverrideConfig()).items[1]
  assert.deepEqual(f.applied, [['p', global.id]])
  await f.api.removeOverrideItem(global.id)
  await f.api.removeOverrideItem(remote.id)
  assert.deepEqual(f.applied, [['p', global.id], ['p'], []])
})
