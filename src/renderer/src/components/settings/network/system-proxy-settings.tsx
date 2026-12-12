import { tr } from '../../../../../shared/i18n'
import { Button, Switch } from '@heroui/react'
import { KokoTextField } from '@renderer/components/base/koko-form'
import { KokoSegmentedControl } from '@renderer/components/base/base-controls'
import BasePage from '@renderer/components/base/base-page'
import SettingItem from '@renderer/components/base/base-setting-item'
import SettingSubgroup from '@renderer/components/base/base-setting-subgroup'
import FeatureSettingsLayout, {
  FeatureSettingsPanelAction,
  FeatureSettingsSaveButton,
  FeatureSettingsSection
} from '@renderer/components/base/base-feature-settings'
import PacEditorModal from '@renderer/components/sysproxy/pac-editor-modal'
import UwpLoopbackModal from '@renderer/components/sysproxy/uwp-loopback-modal'
import SystemProxyDiagnosticsAction from '@renderer/components/sysproxy/system-proxy-diagnostics-action'
import { useAppConfig } from '@renderer/hooks/use-app-config'
import { useSysProxyOperation } from '@renderer/hooks/use-sysproxy-operation'
import { platform } from '@renderer/utils/init'
import {
  changeSysProxy,
  getAppConfig,
  patchAppConfig as persistAppConfig,
  serviceStatus
} from '@renderer/utils/ipc'
import React, { useEffect, useState } from 'react'
import ByPassEditorModal from '@renderer/components/sysproxy/bypass-editor-modal'
import { useSettingsSave } from '@renderer/hooks/use-settings-save'
import { useUnsavedChangesGuard } from '@renderer/hooks/use-unsaved-changes'
import { defaultSystemProxyBypass, normalizeProxyHost } from '../../../../../shared/system-proxy'

const defaultPacScript = `
function FindProxyForURL(url, host) {
  return "PROXY 127.0.0.1:%mixed-port%; SOCKS5 127.0.0.1:%mixed-port%; DIRECT;";
}
`

interface Props {
  embedded?: boolean
}

const bypassPreviewLimit = 5

const BypassListPreview: React.FC<{ items: string[] }> = ({ items }) => {
  const previewItems = items.slice(0, bypassPreviewLimit)
  const remaining = Math.max(0, items.length - previewItems.length)

  return (
    <div
      className="overflow-hidden rounded-xl border border-separator/80 bg-surface-secondary/40"
      data-bypass-preview
    >
      {previewItems.length > 0 ? (
        <ul aria-label={tr('Proxy bypass list')} className="divide-y divide-separator/60">
          {previewItems.map((item, index) => (
            <li key={`${item}-${index}`} className="min-w-0 px-3 py-1">
              <code
                className="block min-w-0 truncate font-mono text-xs leading-5 text-muted"
                title={item}
              >
                {item}
              </code>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-3 py-2 text-xs leading-5 text-muted">{tr('No bypass entries')}</p>
      )}
      {remaining > 0 && (
        <p className="border-t border-separator/60 px-3 py-1.5 text-xs leading-4 text-muted">
          {tr('+ {0} more', [remaining])}
        </p>
      )}
    </div>
  )
}

const Sysproxy: React.FC<Props> = ({ embedded = false }) => {
  const defaultBypass = defaultSystemProxyBypass(platform)

  const { appConfig, patchAppConfig, mutateAppConfig } = useAppConfig()
  const proxyOperation = useSysProxyOperation()
  const { sysProxy, onlyActiveDevice = false } =
    appConfig || ({ sysProxy: { enable: false } } as AppConfig)
  const [changed, setChanged] = useState(false)
  const { isSaving, runSave } = useSettingsSave()
  const [values, originSetValues] = useState({
    enable: sysProxy.enable,
    host: sysProxy.host ?? '',
    bypass: sysProxy.bypass ?? defaultBypass,
    mode: sysProxy.mode ?? 'manual',
    pacScript: sysProxy.pacScript ?? defaultPacScript,
    terminalProxy: sysProxy.terminalProxy ?? false,
    guard: sysProxy.guard ?? false,
    guardNotify: sysProxy.guardNotify ?? false
  })
  const syncValuesFromSysProxy = (nextSysProxy: AppConfig['sysProxy']): void => {
    originSetValues((prev) => ({
      ...prev,
      enable: nextSysProxy.enable,
      host: nextSysProxy.host ?? '',
      bypass: nextSysProxy.bypass ?? defaultBypass,
      mode: nextSysProxy.mode ?? 'manual',
      pacScript: nextSysProxy.pacScript ?? defaultPacScript,
      terminalProxy: nextSysProxy.terminalProxy ?? false,
      guard: nextSysProxy.guard ?? false,
      guardNotify: nextSysProxy.guardNotify ?? false
    }))
  }
  useEffect(() => {
    if (!appConfig) return
    if (changed) {
      // The sidebar and tray own the live switch. Other fields belong to the draft.
      originSetValues((prev) =>
        prev.enable === sysProxy.enable ? prev : { ...prev, enable: sysProxy.enable }
      )
      return
    }
    syncValuesFromSysProxy(sysProxy)
  }, [sysProxy, changed])
  const [openEditor, setOpenEditor] = useState(false)
  const [openPacEditor, setOpenPacEditor] = useState(false)
  const [openUwpLoopback, setOpenUwpLoopback] = useState(false)

  const setValues = (v: typeof values): void => {
    originSetValues(v)
    setChanged(true)
  }

  const validateServiceAvailability = async (): Promise<typeof values> => {
    if (!values.enable || platform === 'win32') {
      return values
    }

    const status = await serviceStatus().catch(() => 'unknown' as const)
    if (status === 'running') {
      return values
    }

    throw new Error(tr('The service may not be installed'))
  }

  const onSave = async (): Promise<boolean> => {
    let awaitingConfirmation = false
    const saved = await runSave(async () => {
      const nextValues = await validateServiceAvailability()
      const nextHost =
        nextValues.enable &&
        (nextValues.mode === 'manual' || (platform === 'linux' && nextValues.terminalProxy))
          ? normalizeProxyHost(nextValues.host)
          : nextValues.host
      await persistAppConfig({
        sysProxy: { ...nextValues, host: nextHost, enable: sysProxy.enable }
      })
      if (
        nextValues.enable ||
        nextValues.enable !== (proxyOperation.confirmed ?? sysProxy.enable) ||
        proxyOperation.phase === 'waiting-network' ||
        proxyOperation.phase === 'unconfirmed'
      ) {
        const result = await changeSysProxy(nextValues.enable, onlyActiveDevice)
        awaitingConfirmation = result.phase === 'unconfirmed'
      }
      const nextConfig = await getAppConfig(true)
      syncValuesFromSysProxy(nextConfig.sysProxy)
      await mutateAppConfig()
    })
    if (saved && !awaitingConfirmation) setChanged(false)
    return saved && !awaitingConfirmation
  }

  useUnsavedChangesGuard({
    id: 'system-proxy-settings',
    label: tr('System proxy settings'),
    isDirty: changed,
    isSaving,
    onSave,
    onDiscard: () => {
      syncValuesFromSysProxy(sysProxy)
      setChanged(false)
    }
  })

  const saveButton = changed ? (
    <FeatureSettingsSaveButton isDirty={changed} isSaving={isSaving} onPress={onSave} />
  ) : null

  const content = (
    <>
      {openPacEditor && (
        <PacEditorModal
          script={values.pacScript || defaultPacScript}
          onCancel={() => setOpenPacEditor(false)}
          onConfirm={(script: string) => {
            setValues({ ...values, pacScript: script })
            setOpenPacEditor(false)
          }}
        />
      )}
      {openUwpLoopback && <UwpLoopbackModal onClose={() => setOpenUwpLoopback(false)} />}
      {openEditor && (
        <ByPassEditorModal
          bypass={values.bypass}
          onCancel={() => setOpenEditor(false)}
          onConfirm={async (list: string[]) => {
            setOpenEditor(false)
            setValues({
              ...values,
              bypass: list
            })
          }}
        />
      )}
      <FeatureSettingsPanelAction action={embedded ? saveButton : undefined} />
      <FeatureSettingsLayout applyMode="save" className="sysproxy-settings" isDirty={changed}>
        <FeatureSettingsSection title={tr('Proxy configuration')}>
          {(values.mode === 'manual' || (platform === 'linux' && values.terminalProxy)) && (
            <SettingItem
              title={tr('Proxy host')}
              description={tr('Leave empty to use 127.0.0.1')}
              divider
            >
              <KokoTextField
                controlWidth="short"
                value={values.host}
                placeholder="127.0.0.1"
                onChangeValue={(v) => {
                  setValues({ ...values, host: v })
                }}
              />
            </SettingItem>
          )}
          <SettingItem
            title={tr('Proxy mode')}
            help={tr(
              'Manual configures a fixed proxy endpoint. PAC uses a script to decide which requests use the proxy.'
            )}
            divider={values.mode !== 'auto'}
          >
            <KokoSegmentedControl
              ariaLabel={tr('Proxy mode')}
              selectedKey={values.mode}
              options={[
                { id: 'manual', label: tr('Manual') },
                { id: 'auto', label: 'PAC' }
              ]}
              onChange={(key) => setValues({ ...values, mode: key as SysProxyMode })}
            />
          </SettingItem>
          {values.mode === 'auto' && (
            <SettingSubgroup label={tr('Proxy mode')}>
              <SettingItem title={tr('PAC script')}>
                <Button size="sm" variant="secondary" onPress={() => setOpenPacEditor(true)}>
                  {tr('Edit')}
                </Button>
              </SettingItem>
            </SettingSubgroup>
          )}
        </FeatureSettingsSection>

        <FeatureSettingsSection title={tr('System integration')}>
          {platform === 'win32' && (
            <SettingItem title={tr('UWP loopback')} divider>
              <Button size="sm" variant="secondary" onPress={() => setOpenUwpLoopback(true)}>
                {tr('Manage apps')}
              </Button>
            </SettingItem>
          )}
          {platform === 'linux' && (
            <SettingItem
              title={tr('Terminal proxy')}
              help={tr(
                'Existing terminals do not update automatically after enabling or disabling this setting. Fully close and reopen the terminal; some desktop environments may require signing in again.'
              )}
            >
              <Switch
                size="sm"
                isSelected={values.terminalProxy}
                onChange={(v) => {
                  setValues({ ...values, terminalProxy: v })
                }}
              >
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Content>
              </Switch>
            </SettingItem>
          )}
          {platform !== 'linux' && (
            <SettingItem
              title={tr('Active interfaces only')}
              help={tr('Apply the system proxy only to active network interfaces')}
            >
              <Switch
                size="sm"
                isSelected={onlyActiveDevice}
                onChange={(v) => {
                  patchAppConfig({ onlyActiveDevice: v })
                }}
              >
                <Switch.Content>
                  <Switch.Control>
                    <Switch.Thumb />
                  </Switch.Control>
                </Switch.Content>
              </Switch>
            </SettingItem>
          )}
        </FeatureSettingsSection>

        <FeatureSettingsSection title={tr('Reliability and exclusions')}>
          <SystemProxyDiagnosticsAction divider />
          <SettingItem
            title={tr('System proxy watchdog')}
            description={tr(
              'While enabled, it may replace system proxy settings changed by other applications.'
            )}
            help={
              platform === 'win32'
                ? tr(
                    'Automatically restore changed proxy settings when KokoroBox Service is in use.'
                  )
                : tr('Restore the system proxy automatically if it is changed')
            }
            divider={!values.guard && values.mode === 'manual'}
          >
            <Switch
              size="sm"
              isSelected={values.guard}
              onChange={(v) => {
                setValues({ ...values, guard: v, guardNotify: v ? values.guardNotify : false })
              }}
            >
              <Switch.Content>
                <Switch.Control>
                  <Switch.Thumb />
                </Switch.Control>
              </Switch.Content>
            </Switch>
          </SettingItem>
          {values.guard && (
            <SettingSubgroup label={tr('System proxy watchdog')}>
              <SettingItem
                title={tr('Watchdog notifications')}
                help={tr('Notify when system proxy restoration succeeds or fails')}
              >
                <Switch
                  size="sm"
                  isSelected={values.guardNotify}
                  isDisabled={!values.guard}
                  onChange={(v) => {
                    setValues({ ...values, guardNotify: v })
                  }}
                >
                  <Switch.Content>
                    <Switch.Control>
                      <Switch.Thumb />
                    </Switch.Control>
                  </Switch.Content>
                </Switch>
              </SettingItem>
            </SettingSubgroup>
          )}
          {values.mode === 'manual' && (
            <SettingItem title={tr('Proxy bypass list')} align="start">
              <div className="flex w-full min-w-0 flex-col gap-2">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <span className="text-xs leading-5 text-muted tabular-nums">
                    {tr('{0} items', [values.bypass.length])}
                  </span>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onPress={() => {
                        setValues({
                          ...values,
                          bypass: Array.from(new Set([...defaultBypass, ...values.bypass]))
                        })
                      }}
                    >
                      {tr('Add defaults')}
                    </Button>
                    <Button size="sm" variant="secondary" onPress={() => setOpenEditor(true)}>
                      {tr('Edit')}
                    </Button>
                  </div>
                </div>
                <BypassListPreview items={values.bypass} />
              </div>
            </SettingItem>
          )}
        </FeatureSettingsSection>
      </FeatureSettingsLayout>
    </>
  )

  if (embedded) return content

  return (
    <BasePage
      title={tr('System proxy settings')}
      contentClassName="no-scrollbar"
      header={saveButton}
    >
      {content}
    </BasePage>
  )
}

export default Sysproxy
