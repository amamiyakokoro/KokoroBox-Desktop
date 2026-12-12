import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'
import { createKokoroRuleSaver } from '../src/main/kokoro/rule-save'
import { parseYaml } from '../src/main/utils/yaml'
import { isValidProfileInterval, parseProfileUpdateInterval } from '../src/shared/profile-update'

function loadFunctions(
  path: string,
  names: string[],
  dependencies: Record<string, unknown>
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true)
  const declarations = names.map((name) => {
    const node = source.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name
    )
    assert.ok(node, `missing production function ${name}`)
    return node.getText(source)
  })
  const compiled = ts.transpileModule(declarations.join('\n'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText
  return new Function(
    ...Object.keys(dependencies),
    `const exports = {}; ${compiled}; return {${names.join(',')}};`
  )(...Object.values(dependencies))
}

function coreHarness(failure?: Error, backgroundFailure?: Error) {
  const calls: string[] = []
  const { restartCore } = loadFunctions('src/main/core/manager.ts', ['restartCore'], {
    beginExpectedNetworkTransition: () => {
      calls.push('begin')
      return () => calls.push('finish')
    },
    clearTailscaleAuthNotifications: () => {},
    stopCore: async () => {
      calls.push('stop')
    },
    startCore: async () => {
      calls.push('start')
      if (failure) throw failure
      return [backgroundFailure ? Promise.reject(backgroundFailure) : Promise.resolve()]
    },
    showNotification: async () => {
      calls.push('notify')
    },
    tr: (message: string) => message
  })
  return { restartCore, calls }
}

test('strict core restarts propagate startup and readiness failures and always finish the network transition', async () => {
  for (const readinessFailure of [false, true]) {
    const failure = new Error('core cannot start')
    const { restartCore, calls } = coreHarness(
      readinessFailure ? undefined : failure,
      readinessFailure ? failure : undefined
    )
    await assert.rejects(restartCore({ throwOnError: true }), (error) => error === failure)
    assert.deepEqual(calls, ['begin', 'stop', 'start', 'notify', 'finish'])
  }
  const { restartCore, calls } = coreHarness()
  await restartCore({ throwOnError: true })
  assert.deepEqual(calls, ['begin', 'stop', 'start', 'finish'])
})

test('background restarts keep their notification-only failure handling', async () => {
  const { restartCore, calls } = coreHarness(new Error('offline'))
  await restartCore()
  assert.deepEqual(calls, ['begin', 'stop', 'start', 'notify', 'finish'])
})

test('a persisted subscription with a failed core restart reports a refresh warning while preserving saved rules', async () => {
  const failure = new Error('core port already in use')
  const { restartCore } = coreHarness(failure)
  const writes: string[] = []
  const { writeProfileContent } = loadFunctions(
    'src/main/config/profile.ts',
    ['writeProfileContent'],
    {
      getProfileConfig: async () => ({ current: 'active' }),
      getProfileItem: async () => undefined,
      profilePath: (id: string) => `/profiles/${id}.yaml`,
      writeFile: async () => {
        writes.push('write')
      },
      rename: async () => {
        writes.push('rename')
      },
      rm: async () => {
        assert.fail('restart failure must not discard the saved subscription')
      },
      restartCore,
      process: { pid: 1 }
    }
  )
  const save = createKokoroRuleSaver({
    save: async () => ({ revision: 6 }) as KokoroRuleSet,
    getProfiles: async () => ({
      items: [{ id: 'active', name: 'Active', type: 'remote', kokoro: {} }] as ProfileItem[]
    }),
    refreshProfile: async (id) => {
      await writeProfileContent(id, 'rules: []', undefined, true)
    }
  })
  const result = await save(5, [])
  assert.equal(result.ruleSet.revision, 6)
  assert.deepEqual(result.subscriptionRefreshErrors, ['Active: core port already in use'])
  assert.deepEqual(writes, ['write', 'rename'])
  await writeProfileContent('inactive', 'rules: []', undefined, true)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

function refreshHarness(active = false, hotReloadSubscriptions = false, kokoro = true) {
  const initial = {
    id: 'subscription',
    name: 'Original',
    type: 'remote',
    autoUpdate: false,
    ...(kokoro
      ? { kokoro: { settings: { profile_auto_update: false, profile_update_hours: 3 } } }
      : { url: 'https://old.example.test' })
  } as ProfileItem
  let config: ProfileConfig = {
    ...(active && { current: initial.id }),
    items: [structuredClone(initial)]
  }
  let content: string | undefined = 'old'
  const download = deferred<{ content: string }>()
  let commitWait: Promise<void> = Promise.resolve()
  const calls: string[] = []
  const functions = loadFunctions(
    'src/main/config/profile.ts',
    [
      'withProfileMutation',
      'refreshKokoroProfile',
      'refreshRemoteProfile',
      'addProfileItem',
      'commitPreparedProfile',
      'applyActiveProfile',
      'updateProfileItem',
      'updateProfileItemUnlocked',
      'removeProfileItem',
      'removeProfileItemUnlocked',
      'clearKokoroProfiles',
      'clearKokoroProfilesUnlocked'
    ],
    {
      getAppConfig: async () => ({ hotReloadSubscriptions }),
      readFile: async () => content,
      stringifyYaml: JSON.stringify,
      tryApplyRuntimeConfig: async ({
        subscription: prepared,
        persist
      }: {
        subscription: { content: string }
        persist: (runtime: unknown) => Promise<void>
      }) => {
        calls.push('reload')
        await persist({ perProfile: false, content: prepared.content })
        return true
      },
      replaceProfilePair: async (
        next: ProfileConfig,
        item: ProfileItem,
        _previous: string,
        data: string
      ) => {
        content = data
        config = { ...next, items: [item] }
      },
      profileMutationPromise: Promise.resolve(),
      getProfileItem: async (id: string) =>
        structuredClone(config.items.find((item) => item.id === id)),
      getProfileConfig: async () => structuredClone(config),
      setProfileConfigUnlocked: async (next: ProfileConfig) => {
        config = structuredClone(next)
      },
      isDeepStrictEqual,
      isValidProfileInterval,
      prepareProfile: async (item: ProfileItem) => {
        calls.push('download')
        const downloaded = await download.promise
        return { item: { ...item, updated: 123 }, content: downloaded.content }
      },
      writeProfileContent: async (
        id: string,
        nextContent: string,
        _item: ProfileItem,
        restart: boolean
      ) => {
        calls.push('commit')
        await commitWait
        content = nextContent
        if (restart && config.current === id) calls.push('restart')
      },
      addProfileUpdater: async () => {
        calls.push('schedule')
      },
      delProfileUpdater: async () => {
        calls.push('unschedule')
      },
      existsSync: () => content !== undefined,
      profilePath: () => '/profile.yaml',
      mihomoProfileWorkDir: () => '/work',
      rm: async () => {
        content = undefined
      },
      restartCore: async () => {
        calls.push('restart')
      },
      tr: (message: string) => message
    }
  )
  return {
    refreshKokoroProfile: functions.refreshKokoroProfile,
    addProfileItem: functions.addProfileItem,
    updateProfileItem: functions.updateProfileItem,
    removeProfileItem: functions.removeProfileItem,
    clearKokoroProfiles: functions.clearKokoroProfiles,
    initial,
    download,
    calls,
    state: () => ({ config, content }),
    blockCommit: (wait: Promise<void>) => {
      commitWait = wait
    }
  }
}

async function flush() {
  await new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

test('deleting a subscription during download prevents its content and metadata from being recreated', async () => {
  const h = refreshHarness()
  const refresh = h.refreshKokoroProfile('subscription')
  await flush()
  await h.removeProfileItem('subscription')
  h.download.resolve({ content: 'new' })
  await refresh
  assert.deepEqual(h.state(), { config: { items: [] }, content: undefined })
  assert.deepEqual(h.calls, ['download', 'unschedule'])
})

test('editing a subscription during download preserves new settings and rejects the stale refresh', async () => {
  const h = refreshHarness()
  const refresh = h.refreshKokoroProfile('subscription')
  await flush()
  const edited = { ...h.initial, name: 'User edit', autoUpdate: true }
  await h.updateProfileItem(edited)
  h.download.resolve({ content: 'new' })
  await assert.rejects(refresh, /Subscription changed during refresh/)
  assert.deepEqual(h.state(), { config: { items: [edited] }, content: 'old' })
  assert.deepEqual(h.calls, ['download', 'schedule'])
})

test('deletion waits for an already committing refresh and removes the final file and updater', async () => {
  const h = refreshHarness()
  const commit = deferred<void>()
  h.blockCommit(commit.promise)
  const refresh = h.refreshKokoroProfile('subscription')
  h.download.resolve({ content: 'new' })
  await flush()
  assert.ok(h.calls.includes('commit'))
  const removal = h.removeProfileItem('subscription')
  await flush()
  assert.equal(h.state().config.items.length, 1)
  commit.resolve()
  await Promise.all([refresh, removal])
  assert.deepEqual(h.state(), { config: { items: [] }, content: undefined })
  assert.equal(h.calls.at(-1), 'unschedule')
})

test('clearing Kokoro subscriptions during download cannot restore them, and the mutation queue recovers after failure', async () => {
  const h = refreshHarness()
  const refresh = h.refreshKokoroProfile('subscription')
  await flush()
  await h.clearKokoroProfiles()
  h.download.resolve({ content: 'new' })
  await refresh
  assert.equal(h.state().config.items.length, 0)
  assert.equal(h.state().content, undefined)
  await assert.rejects(h.updateProfileItem(h.initial), /Profile not found/)
  await h.removeProfileItem('subscription')
})

test('an unchanged subscription refresh commits downloaded content without selecting an inactive profile', async () => {
  const h = refreshHarness()
  const refresh = h.refreshKokoroProfile('subscription')
  h.download.resolve({ content: 'new' })
  await refresh
  assert.equal(h.state().content, 'new')
  assert.equal(h.state().config.current, undefined)
  assert.ok((h.state().config.items[0].updated || 0) >= 123)
  assert.deepEqual(h.calls, ['download', 'commit', 'unschedule', 'schedule'])
})

test('only opted-in active subscriptions use the hot reload commit', async () => {
  for (const [active, enabled, expected] of [
    [true, true, 'reload'],
    [true, false, 'restart'],
    [false, true, 'commit']
  ] as const) {
    const h = refreshHarness(active, enabled)
    const refresh = h.addProfileItem(h.initial)
    h.download.resolve({ content: 'new' })
    await refresh
    assert.ok(h.calls.includes(expected))
    assert.equal(h.calls.includes('restart'), active && !enabled)
    assert.equal(h.calls.includes('reload'), active && enabled)
    assert.equal(h.state().content, 'new')
  }
})

test('manual and scheduled Kokoro refreshes use the guarded path and cannot recreate a deleted profile', async () => {
  const h = refreshHarness()
  const refresh = h.addProfileItem(h.initial)
  await flush()
  await h.removeProfileItem('subscription')
  h.download.resolve({ content: 'new' })
  assert.equal(await refresh, 'subscription')
  assert.equal(h.state().config.items.length, 0)
  assert.equal(h.state().content, undefined)
  assert.deepEqual(h.calls, ['download', 'unschedule'])
})

test('a queued remote refresh skips deleted profiles and downloads with the latest settings', async () => {
  const deleted = refreshHarness(false, false, false)
  await deleted.removeProfileItem(deleted.initial.id)
  await deleted.addProfileItem(deleted.initial)
  assert.deepEqual(deleted.calls, ['unschedule'])
  assert.deepEqual(deleted.state(), { config: { items: [] }, content: undefined })

  const edited = refreshHarness(false, false, false)
  const url = 'https://edited.example.test'
  await edited.updateProfileItem({ ...edited.initial, url })
  edited.download.resolve({ content: 'new' })
  await edited.addProfileItem(edited.initial)
  assert.equal(edited.state().config.items[0].url, url)
  assert.equal(edited.state().content, 'new')
})

test('verified remote profiles reject non-config responses before replacing the subscription', async () => {
  let data = ''
  const { prepareProfile } = loadFunctions('src/main/config/profile.ts', ['prepareProfile'], {
    getControledMihomoConfig: async () => ({}),
    getUserAgent: async () => 'test',
    https: { Agent: class {} },
    axios: { get: async () => ({ data, headers: {} }) },
    decryptProfileContent: async (content: string) => content,
    parseYaml,
    tr: (message: string) => message
  })
  const item = { type: 'remote', url: 'https://example.test', verify: true }
  for (data of ['', '  ', '# comment', 'Subscription expired', '[]', '{}', 'rules: [']) {
    await assert.rejects(prepareProfile(item), /Invalid subscription format/, data)
  }
  for (data of ['rules: []', 'proxy-providers: {}', 'proxies: []', '{"mode":"direct"}']) {
    const result = (await prepareProfile(item)) as { content: string }
    assert.equal(result.content, data)
  }
})

test('re-enabling Kokoro updates after an import with no interval schedules the configured default', async () => {
  const h = refreshHarness()
  await h.updateProfileItem({ ...h.initial, autoUpdate: true, interval: 0 })
  const saved = h.state().config.items[0]
  assert.equal(saved.interval, 180)
  assert.equal(saved.kokoro?.customInterval, false)
  assert.deepEqual(h.calls, ['schedule'])
})

test('Kokoro refresh respects local scheduling edits and falls back when the interval header is missing', async () => {
  let profileUpdateInterval: number | undefined = 2
  const { prepareProfile } = loadFunctions('src/main/config/profile.ts', ['prepareProfile'], {
    downloadKokoroProfile: async () => ({ content: 'rules: []', profileUpdateInterval }),
    parseYaml,
    validateMihomoProfileContent: async () => {},
    isValidProfileInterval
  })
  const refresh = async (item: ProfileItem) =>
    ((await prepareProfile(item)) as { item: ProfileItem }).item
  const h = refreshHarness()
  const enabled = { ...h.initial, autoUpdate: true, interval: 180 }
  assert.equal((await refresh(enabled)).interval, 120)
  await h.updateProfileItem({ ...enabled, interval: 45 })
  const edited = await refresh(h.state().config.items[0])
  assert.equal(edited.autoUpdate, true)
  assert.equal(edited.interval, 45)
  const settings = { ...enabled.kokoro!.settings, profile_auto_update: true }
  const disabled = await refresh({ ...enabled, autoUpdate: false, kokoro: { settings } })
  assert.equal(disabled.autoUpdate, false)

  profileUpdateInterval = undefined
  assert.equal((await refresh(enabled)).interval, 180)
  assert.equal((await refresh({ ...enabled, interval: 0 })).interval, 180)
})

test('preparing a Kokoro subscription validates the download before committing any content', async () => {
  let fail = false
  const calls: string[] = []
  const { prepareProfile } = loadFunctions('src/main/config/profile.ts', ['prepareProfile'], {
    downloadKokoroProfile: async () => {
      calls.push('download')
      return { content: 'rules: []', profileName: 'Remote' }
    },
    parseYaml: () => {
      calls.push('parse')
    },
    validateMihomoProfileContent: async () => {
      calls.push('validate')
      if (fail) throw new Error('invalid profile')
    },
    writeProfileContent: () => {
      assert.fail('preparation must not write')
    },
    setProfileStrUnlocked: () => {
      assert.fail('preparation must not write')
    }
  })
  const input = {
    id: 'profile',
    name: 'User name',
    type: 'remote',
    kokoro: { settings: { profile_auto_update: false } }
  }
  const prepared = (await prepareProfile(input)) as { item: ProfileItem; content: string }
  assert.equal(prepared.content, 'rules: []')
  assert.equal(prepared.item.name, 'User name')
  assert.deepEqual(calls, ['download', 'parse', 'validate'])
  fail = true
  await assert.rejects(prepareProfile(input), /invalid profile/)
})

test('invalid interval headers preserve user settings without locking a remote subscription', async () => {
  let header: unknown
  const { prepareProfile } = loadFunctions('src/main/config/profile.ts', ['prepareProfile'], {
    getControledMihomoConfig: async () => ({}),
    getUserAgent: async () => 'test',
    https: { Agent: class {} },
    axios: {
      get: async () => ({ data: 'proxies: []', headers: { 'profile-update-interval': header } })
    },
    decryptProfileContent: async (content: string) => content,
    parseProfileUpdateInterval
  })
  for (const value of ['-1', '0', '1abc', '1.5', '999999999999999999']) {
    header = value
    const prepared = (await prepareProfile({
      type: 'remote',
      url: 'https://example.test',
      interval: 30
    })) as { item: ProfileItem }
    assert.equal(prepared.item.interval, 30, value)
    assert.equal(prepared.item.locked, undefined, value)
  }
  header = '2'
  const prepared = (await prepareProfile({
    type: 'remote',
    url: 'https://example.test',
    interval: 30
  })) as { item: ProfileItem }
  assert.equal(prepared.item.interval, 120)
  assert.equal(prepared.item.locked, true)
})

test('age rewrites prepare encryption before committing a transaction and do not publish new keys on failure', async () => {
  const cache: ProfileConfig = {
    items: [{ id: 'p', ageRecipient: 'old' }] as ProfileItem[]
  }
  let transactions = 0
  const config = structuredClone(cache)
  const { replaceProfilePair } = loadFunctions(
    'src/main/config/profile.ts',
    ['replaceProfilePair'],
    {
      encryptAgeText: async () => {
        throw new Error('invalid recipient')
      },
      stringifyYaml: JSON.stringify,
      writeProfileKeyTransaction: async () => {
        transactions++
      },
      dataDir: () => '/fixture',
      profileConfig: cache
    }
  )
  await assert.rejects(
    replaceProfilePair(config, { id: 'p', ageRecipient: 'new' }, 'old ciphertext', 'plaintext'),
    /invalid recipient/
  )
  assert.equal(transactions, 0)
  assert.equal(config.items[0].ageRecipient, 'old')
})

test('strict stop failures preserve Service ownership and prevent a restart from launching another core', async () => {
  const calls: string[] = []
  const failure = new Error('Service refused stop')
  const { stopCore } = loadFunctions('src/main/core/manager.ts', ['stopCore'], {
    withRuntimeWrite: (run: () => Promise<void>) => run(),
    serviceCoreRuntime: {
      pauseAutoResume: () => {},
      clearStreams: () => {},
      isManaged: () => true,
      setManaged: () => calls.push('unmanaged'),
      stopEventHandlers: () => calls.push('unsubscribed')
    },
    recoverDNS: async () => {},
    getAppConfig: async () => ({ corePermissionMode: 'service' }),
    stopServiceCore: async () => {
      throw failure
    },
    appendAppLog: async () => {},
    stopLegacyDirectCore: async () => calls.push('direct-stop'),
    getAxios: async () => {}
  })
  await assert.rejects(
    stopCore(false, undefined, { throwOnError: true }),
    (error) => error === failure
  )
  assert.deepEqual(calls, [])
  const { restartCore } = loadFunctions('src/main/core/manager.ts', ['restartCore'], {
    beginExpectedNetworkTransition: () => () => {},
    clearTailscaleAuthNotifications: () => {},
    stopCore,
    startCore: () => {
      assert.fail('must not start after an unconfirmed stop')
    },
    showNotification: async () => {},
    tr: (message: string) => message
  })
  await assert.rejects(restartCore({ throwOnError: true }), (error) => error === failure)
  await stopCore()
  assert.deepEqual(calls, ['unmanaged', 'unsubscribed', 'direct-stop'])
})

test('failed profile switches restore the previous selection and restart that profile', async () => {
  let current = 'old'
  const writes: string[] = []
  let restarts = 0
  const failure = new Error('new profile invalid')
  const { changeCurrentProfileUnlocked } = loadFunctions(
    'src/main/config/profile.ts',
    ['changeCurrentProfileUnlocked'],
    {
      getAppConfig: async () => ({}),
      getProfileConfig: async () => ({ current, items: [{ id: 'new' }, { id: 'old' }] }),
      setProfileConfigUnlocked: async (config: ProfileConfig) => {
        current = config.current!
        writes.push(current)
      },
      restartCore: async (options: { throwOnError: boolean }) => {
        assert.equal(options.throwOnError, true)
        if (++restarts === 1) throw failure
      },
      appendAppLog: async () => {}
    }
  )
  await assert.rejects(changeCurrentProfileUnlocked('new'), (error) => error === failure)
  assert.equal(current, 'old')
  assert.deepEqual(writes, ['new', 'old'])
  assert.equal(restarts, 2)
  await assert.rejects(changeCurrentProfileUnlocked('missing'), /Profile not found/)
})

test('the live core is restored after an ambiguous reload or a failed commit', async (t) => {
  const { applySubscriptionRuntime, ReloadRejected } =
    await import('../src/main/core/subscription-reload')
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const work = await mkdtemp(join(tmpdir(), 'kokorobox-reload-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const canonical = join(work, 'config.yaml')
  await writeFile(canonical, 'previous')
  for (const failure of ['invalid', 'rejected', 'reply lost', 'commit failed']) {
    const applied: string[] = []
    await assert.rejects(
      applySubscriptionRuntime(
        canonical,
        'candidate',
        async (path) => {
          assert.equal(await readFile(path, 'utf8'), 'candidate')
          if (failure === 'invalid') throw new Error(failure)
        },
        async (path) => {
          if (failure === 'rejected') throw new ReloadRejected(failure)
          applied.push(await readFile(path, 'utf8'))
          if (failure === 'reply lost' && path !== canonical) throw new Error(failure)
        },
        async () => {
          throw new Error('commit failed')
        }
      ),
      new RegExp(failure)
    )
    assert.deepEqual(
      applied,
      ['invalid', 'rejected'].includes(failure) ? [] : ['candidate', 'previous']
    )
    assert.equal(await readFile(canonical, 'utf8'), 'previous')
    assert.deepEqual(await readdir(work), ['config.yaml'])
  }
})
