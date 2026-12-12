interface AppVersion {
  version: string
  tag?: string
  buildNumber?: number
  changelog: string
}

type AppUpdateChannel = 'stable' | 'rolling'
type AppUpdateLaunchResult = 'native' | 'external'
type AppNotificationMode = 'system' | 'toast'
type AppLanguage = 'system' | 'zh-CN' | 'zh-TW' | 'en'
type AppNotificationVariant = 'default' | 'accent' | 'success' | 'warning' | 'danger'

interface AppNotificationPayload {
  title: string
  body?: string
  persistent?: boolean
  url?: string
  variant?: AppNotificationVariant
}

interface ISysProxyConfig {
  enable: boolean
  host?: string
  mode?: SysProxyMode
  bypass?: string[]
  pacScript?: string
  terminalProxy?: boolean
  guard?: boolean
  guardNotify?: boolean
}

interface IHost {
  domain: string
  value: string | string[]
}

interface AppConfig {
  kokoroSubscriptionSettings?: KokoroSubscriptionSettings
  homeBackground?: import('../home').HomeBackground
  homeBackgroundDisabled?: boolean
  homeDefaultBackgroundId?: import('../home').HomeDefaultBackgroundId
  homeDefaultBackgroundAppearance?: Partial<import('../home').HomeBackgroundAppearance>
  homeCardBackgroundOpacity?: number
  homeNetworkCardBackground?: import('../home').HomeNetworkCardBackground
  homeNetworkCardBackgroundFile?: string
  language?: AppLanguage
  updateChannel: AppUpdateChannel
  notificationMode?: AppNotificationMode
  showUpdateButtonAfterNotification?: boolean
  core: 'mihomo' | 'mihomo-alpha' | 'system'
  systemCorePath?: string
  corePermissionMode?: 'elevated' | 'service'
  serviceRunMode?: 'auto' | 'sandbox' | 'direct'
  serviceAuthKey?: string
  disableLoopbackDetector: boolean
  disableEmbedCA: boolean
  disableSystemCA: boolean
  disableNftables: boolean
  safePaths: string[]
  proxyDisplayOrder: 'default' | 'delay' | 'name'
  proxyDisplayLayout: 'hidden' | 'single' | 'double'
  groupDisplayLayout: 'hidden' | 'single' | 'double'
  showGroupSelectedProxy: boolean
  showProxyDetailTooltip: boolean
  profileDisplayDate?: 'expire' | 'update'
  envType?: ('bash' | 'fish' | 'cmd' | 'powershell' | 'nushell')[]
  proxyCols: 'auto' | '1' | '2' | '3' | '4'
  connectionDirection: 'asc' | 'desc'
  connectionOrderBy: 'time' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed' | 'process'
  connectionGroupByProcess?: boolean
  connectionRightClickRule?: boolean
  connectionGroupSort?: 'name' | 'count' | 'upload' | 'download' | 'uploadSpeed' | 'downloadSpeed'
  connectionGroupDirection?: 'asc' | 'desc'
  connectionInterval?: number
  spinFloatingIcon?: boolean
  disableTray?: boolean
  showFloatingWindow?: boolean
  connectionCardStatus?: CardStatus
  dnsCardStatus?: CardStatus
  logCardStatus?: CardStatus
  kokoroCardStatus?: CardStatus
  appRoutingCardStatus?: CardStatus
  pauseSSID?: string[]
  ssidDirectActive?: boolean
  mihomoCoreCardStatus?: CardStatus
  overrideCardStatus?: CardStatus
  profileCardStatus?: CardStatus
  proxyCardStatus?: CardStatus
  resourceCardStatus?: CardStatus
  ruleCardStatus?: CardStatus
  sniffCardStatus?: CardStatus
  sysproxyCardStatus?: CardStatus
  tunCardStatus?: CardStatus
  githubToken?: string
  gistSyncEnabled?: boolean
  gistEncrypted?: boolean
  gistAgeRecipient?: string
  gistAgeIdentity?: string
  autoLightweight?: boolean
  autoLightweightDelay?: number
  autoLightweightMode?: 'core' | 'tray'
  coreStartupMode?: 'post-up' | 'log'
  mihomoCpuPriority?: Priority
  hotReloadSubscriptions?: boolean
  diffWorkDir?: boolean
  autoSetDNSMode?: 'none' | 'service'
  originDNS?: string
  useWindowFrame: boolean
  enableWindowDrag: boolean
  proxyInTray: boolean
  trayProxyDelayLayout?: 'same-line' | 'new-line'
  siderOrder: string[]
  siderWidth: number
  appTheme: AppTheme
  accentColor?: string
  autoCheckUpdate: boolean
  silentStart: boolean
  autoCloseConnection: boolean
  closeMode: 'all' | 'group'
  sysProxy: ISysProxyConfig
  saveLogs?: boolean
  maxLogDays: number
  maxLogFileSizeMB?: number
  maxLogEntries?: number
  realtimeLogLevel?: LogLevel
  userAgent?: string
  delayTestConcurrency?: number
  delayTestUseGroupApi?: boolean
  delayTestUrl?: string
  delayTestUrlScope?: 'group' | 'global'
  delayTestTimeout?: number
  encryptedPassword?: number[]
  rememberProxyGroupOpenState?: boolean
  controlDns?: boolean
  controlSniff?: boolean
  useDockIcon?: boolean
  showTraffic?: boolean
  customTrayIcon?: string
  useCustomTrayMenu?: boolean
  webdavUrl?: string
  webdavDir?: string
  webdavUsername?: string
  webdavPassword?: string
  hosts: IHost[]
  showWindowShortcut?: string
  showFloatingWindowShortcut?: string
  triggerSysProxyShortcut?: string
  triggerTunShortcut?: string
  ruleModeShortcut?: string
  globalModeShortcut?: string
  directModeShortcut?: string
  restartAppShortcut?: string
  quitWithoutCoreShortcut?: string
  onlyActiveDevice?: boolean
  networkDetection?: boolean
  networkDetectionBypass?: string[]
  networkDetectionInterval?: number
  displayIcon?: boolean
  displayAppName?: boolean
  disableGPU: boolean
  disableAnimation?: boolean
}

type AppRoutingAction = 'proxy' | 'direct' | 'block'
type AppRoutingProtocol = 'tcp' | 'udp' | 'both'
type AppRoutingIdentifierKind =
  | 'windows-executable'
  | 'macos-signing-identifier'
  | 'macos-process-name'
  | 'linux-executable'
  | 'linux-process-name'
type AppRoutingRuntimeState =
  'unsupported' | 'disabled' | 'starting' | 'running' | 'degraded' | 'error'

interface AppRoutingRule {
  id: string
  enabled: boolean
  priority: number
  processPattern: string
  groupId?: string
  identifierKind?: AppRoutingIdentifierKind
  sourcePath?: string
  protocol: AppRoutingProtocol
  action: AppRoutingAction
}

interface AppRoutingRuleGroup {
  id: string
  name: string
  sourceDirectory?: string
  enabled: boolean
}

interface AppRoutingApplicationSelection {
  executablePath: string
  executableName: string
  identifier: string
  identifierKind: AppRoutingIdentifierKind
  iconDataUrl?: string
}

interface AppRoutingDirectorySelection {
  directoryPath: string
  name: string
  applications: AppRoutingApplicationSelection[]
  truncated: boolean
  unreadableDirectoryCount: number
}

interface AppRoutingConfig {
  version: 1
  macosIdentityKindsVersion?: 1
  enabled: boolean
  failClosed: true
  proxyUdpDns: boolean
  defaultAction: AppRoutingAction
  defaultProtocol: AppRoutingProtocol
  diagnosticLogging: boolean
  groups?: AppRoutingRuleGroup[]
  rules: AppRoutingRule[]
}

interface AppRoutingStatus {
  supported: boolean
  state: AppRoutingRuntimeState
  message?: string
  needsUserApproval?: boolean
  proxyPort?: number
  mihomoAvailable: boolean
  firewallReady?: boolean
  protectedApplicationCount?: number
  backend?: string
}

interface ProfileConfig {
  current?: string
  items: ProfileItem[]
}

interface ProfileItem {
  id: string
  type: 'remote' | 'local'
  name: string
  url?: string // remote
  fingerprint?: string // remote
  ua?: string // remote
  file?: string // local
  verify?: boolean // remote
  interval?: number
  home?: string
  updated?: number
  override?: string[]
  useProxy?: boolean
  ageRecipient?: string
  ageIdentity?: string
  extra?: SubscriptionUserInfo
  locked?: boolean
  autoUpdate?: boolean
  kokoro?: {
    settings: KokoroSubscriptionSettings
    customInterval?: boolean
  }
}

interface SubscriptionUserInfo {
  upload: number
  download: number
  total: number
  expire: number
}

type KokoroProtocol = 'vmess' | 'anytls' | 'hysteria2'
type KokoroISP = 'ct' | 'cu' | 'cm' | 'other'
type KokoroMode = 'relay' | 'direct'
type KokoroRuleSource = 'origin' | 'mirror'
type KokoroFinalRoute = 'proxy' | 'direct'

interface KokoroSubscriptionSettings {
  format: 'mihomo'
  protocol: KokoroProtocol
  plan: string | null
  isp: KokoroISP | null
  mode: KokoroMode
  rule_source: KokoroRuleSource
  final_route: KokoroFinalRoute
  rule_provider_auto_update: boolean
  profile_auto_update: boolean
  profile_update_hours: number
}

interface KokoroPlan {
  name: string
  description?: string | null
  supported_isps: string[]
}

interface KokoroUser {
  osu_id: string
  username?: string | null
  avatar_url?: string | null
  plans: string[]
  plans_details: KokoroPlan[]
  traffic_usage: number
  bandwidth_limit: number
  subscription_expires_at?: string | null
}

interface KokoroSubscriptionOptions {
  formats: Array<{
    value: string
    content_type: string
    filename: string
    target_version?: string
    testing: boolean
  }>
  protocols: Array<{ value: string; label: string; supports_direct: boolean }>
  plans: KokoroPlan[]
  isps: Array<{ value: string; label: string }>
  rule_sources: string[]
  final_routes: string[]
  profile_update: { min_hours: number; max_hours: number }
  defaults: {
    format: string
    protocol: string
    plan: string | null
    isp: string | null
    mode: string
    rule_source: string
    final_route: string
    rule_provider_auto_update: boolean
    profile_auto_update: boolean
    profile_update_hours: number
  }
}

interface KokoroSession {
  authenticated: boolean
  user?: KokoroUser
  options?: KokoroSubscriptionOptions
}

type KokoroCustomRuleType =
  'DOMAIN-SUFFIX' | 'DOMAIN-KEYWORD' | 'DOMAIN' | 'IP-CIDR' | 'PROCESS-NAME' | 'RULE-SET' | 'MATCH'

interface KokoroCustomRuleInput {
  type: KokoroCustomRuleType
  payload: string | null
  target: string
}

interface KokoroCustomRule extends KokoroCustomRuleInput {
  id: number
  priority: number
  updated_at: string
}

interface KokoroRuleSet {
  id: number
  name: string
  revision: number
  created_at: string
  updated_at: string
  rules: KokoroCustomRule[]
}

interface KokoroCustomRulesOptions {
  schema_version: 1
  rule_types: KokoroCustomRuleType[]
  targets: string[]
  rule_providers: Array<{ name: string; behavior: string }>
  limits: Record<string, number>
}

interface KokoroDefaultRules {
  ruleSet: KokoroRuleSet
  options: KokoroCustomRulesOptions
}

interface KokoroRuleSaveResult {
  ruleSet: KokoroRuleSet
  subscriptionRefreshErrors: string[]
}

interface OverrideConfig {
  items: OverrideItem[]
}

interface OverrideItem {
  id: string
  type: 'remote' | 'local'
  ext: 'js' | 'yaml'
  name: string
  updated: number
  global?: boolean
  url?: string
  ua?: string
  file?: string
  fingerprint?: string
}
