/**
 * Typed configuration from the environment (SPEC §14.2).
 *
 * One image runs two roles. The role decides the object-name prefix and which
 * optional components run, never the wire contract: every pod speaks the same
 * broker protocol, runs the same gateway, and can address every other pod.
 *
 * Startup refuses to boot on an invalid value: one line names the variable and
 * the accepted values. No defaults are guessed for values whose absence would
 * silently change behaviour, and no value is ever echoed when it could be a
 * credential.
 * @module @kab/node/config
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** The two roles the single image can run as (SPEC §3.1). */
export const ROLES = ['manager', 'agent'] as const
export type Role = (typeof ROLES)[number]

/** Harness driver kinds the build knows (SPEC §7.1). */
export const HARNESS_KINDS = ['dsh', 'stub'] as const
export type HarnessKind = (typeof HARNESS_KINDS)[number]

/** The sandbox mode every pod runs with (SPEC §7.4). */
export const REQUIRED_SANDBOX = 'danger-full-access'

/** The approval policy every pod runs with (SPEC §7.4). */
export const REQUIRED_APPROVAL = 'never'

/** Minimum accepted `KAB_HARNESS_TOKEN` / `KAB_BROKER_TOKEN` length. */
export const MIN_SECRET_LENGTH = 16

/** The workspace id of the singleton manager pod (`manager` is reserved). */
export const MANAGER_NODE = 'manager'

/** Log levels accepted by `KAB_LOG_LEVEL`. */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

/** How the permission preset was established. */
export type PermissionSource = 'profile-file' | 'env-only'

/** The resolved, validated permission settings. */
export interface PermissionSettings {
  sandbox: typeof REQUIRED_SANDBOX
  approval: typeof REQUIRED_APPROVAL
  source: PermissionSource
}

/** Where git credentials come from (SPEC §5.2, §10.4). */
export interface GitCredentialSource {
  /** The token value; never logged, never written to a URL or a file. */
  token?: string
  /** The environment variable the token was read from, safe to log. */
  tokenEnv?: string
  /** HTTPS username paired with the token. */
  username: string
}

/** One model entry of a provider route (SPEC §4.4). */
export interface ProviderModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: string[]
  reasoningEfforts?: string[]
}

/** One credential-free provider route (SPEC §4.4). */
export interface ProviderRoute {
  name: string
  type: 'api' | 'claude' | 'codex'
  api?: 'openai-completions' | 'anthropic-messages'
  baseURL?: string
  /** Name of the environment variable holding the key; never the key. */
  apiKeyEnv?: string
  /** Name of the environment variable holding the OAuth token. */
  oauthEnv?: string
  models?: ProviderModel[]
}

/** `provider/model[@effort]`, resolved (SPEC §14.2). */
export interface DefaultModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Broker connection settings (SPEC §3.2). */
export interface BrokerConfig {
  /** `nats://<app>-broker.<namespace>.svc:4222`, from `KAB_BROKER_URL`. */
  url: string
  /** The shared broker token, from `KAB_BROKER_TOKEN`. Never logged. */
  token: string
  /** `KAB_BROKER_TLS`: require TLS for the broker connection. */
  tls: boolean
  /** Reconnect window in milliseconds (default 30 000). */
  reconnectMs: number
}

/** Fully resolved configuration for one pod. */
export interface NodeConfig {
  /** `manager` for the singleton, `agent` for a pool member. */
  role: Role
  /** `<app>`: the project, and the object-name prefix of every object. */
  app: string
  /**
   * This pod's workspace id (SPEC §2, §6.1).
   *
   * `manager` for the singleton, the agent name otherwise. It is the address a
   * message uses (`to: "dev1"`, `to: "manager"`), the subject suffix the pod
   * publishes on, and the group history uses for its conversations.
   */
  nodeId: string
  /** Namespace this pod runs in; reported, never written to (SPEC §10.2). */
  namespace: string
  /** Gateway port. `0` asks the OS for a free port (tests). */
  port: number
  /** Public suffix: `<app>.<suffix>` and `<app>-<agent>.<suffix>`. */
  hostSuffix: string
  /** Durable data root (`/data` in the pod). */
  dataDir: string
  /** Checkout root (`/workspace` in the pod). */
  workspaceDir: string
  /** Pod state under the data root (`<data>/state`). */
  stateDir: string
  /** Transcript directory (`<data>/state/transcripts`). */
  transcriptsDir: string
  /** The broker connection. */
  broker: BrokerConfig
  /** Harness driver selection (SPEC §7.1). */
  harnessKind: HarnessKind
  /** Harness loopback port. */
  harnessPort: number
  /** Bearer token the bridge and the browser-facing mounts share (SPEC §6.5). */
  harnessToken: string
  /** Command that starts the preview devserver (SPEC §6.4). */
  devserverCommand: string
  /** Devserver loopback port. */
  devserverPort: number
  /** Editor binary (code-server, §8.5.1). */
  editorCommand: string
  /** Editor loopback port. */
  editorPort: number
  /** Bridge loopback port (SPEC §3.3). */
  bridgePort: number
  /** Pool ceiling the chart declares (SPEC §4.2); enforced by the chart, reported here. */
  maxAgents: number
  /** Repository sync period in seconds (SPEC §5.2). */
  repoSyncIntervalSeconds: number
  /** Initial pool from `KAB_AGENTS`, in order. */
  agents: string[]
  /** Bootstrap repository index from `KAB_REPOSITORIES`, when set. */
  repositories: unknown
  /** Provider routes (SPEC §4.4), credential-free. */
  providers: ProviderRoute[]
  /** Default model, when configured. */
  defaultModel: DefaultModel | undefined
  /** Queue ceiling for this pod's own turns (SPEC §5.4, §11). */
  queueLimit: number
  /** Log level (SPEC §10.4). */
  logLevel: LogLevel
  /** DSH permission preset; v2 only allows `danger-full-access` (SPEC §7.4). */
  dshPermissionMode: typeof REQUIRED_SANDBOX
  /** Harness home (`/data/dsh-home`). */
  dshHome: string
  /** Directory the chart renders the profile patch into. */
  profileDir: string
  /** Profile files that were actually read, in precedence order. */
  profileFiles: readonly string[]
  /** The pinned permission pair, from the environment or `permission.json`. */
  permission: PermissionSettings
  /** Git credential source (SPEC §5.2): the secret, never logged. */
  git: GitCredentialSource
  /** Pinned harness version (`KAB_HARNESS_VERSION`), for the compatibility gate (AC-12). */
  harnessVersion: string
  /** Provider credential variable names (`KAB_PROVIDER_ENVS`), for a MISSING_CREDENTIAL hint. */
  providerEnvNames: string[]
  /** Transcript retention in days (`KAB_HISTORY_RETENTION_DAYS`); `0` keeps everything. */
  historyRetentionDays: number
  /** Bridge event retention per task (`KAB_EVENT_RETENTION`, default 5000, SPEC §6.5). */
  eventRetention: number
  /** Long-poll cap (`KAB_BRIDGE_MAX_WAIT_MS`, at most 30 000). */
  maxPollWaitMs: number
  /**
   * How long `auto` keeps a task on an agent that answers `working` before it
   * moves the task to the next free agent (`KAB_AUTO_MAX_BUSY_SECONDS`).
   *
   * Without a manager, "the agent is busy" is observed, not decreed: the
   * dispatcher asks every eligible agent and takes the first `accepted`. An
   * agent that holds a task longer than this (a long turn, a crash-looping
   * harness) must not absorb every later `auto` task, so the dispatcher stops
   * counting it as a candidate after this window. `0` disables the rule.
   */
  autoMaxBusySeconds: number
  /** Presence TTL in seconds (`KAB_NODE_TTL_SECONDS`, default 30, SPEC §5.5). */
  nodeTtlSeconds: number
  /** `KAB_RELEASE`: recorded in the status document. */
  release: string
}

/** A configuration problem, addressed by environment variable name. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError'
  /** The offending variable (or the profile variable that points at a file). */
  readonly variable: string
  /** Accepted values, for the one-line startup error. */
  readonly accepted: string

  constructor(variable: string, accepted: string, problem: string) {
    super(`${variable} is invalid: ${problem} (accepted: ${accepted})`)
    this.variable = variable
    this.accepted = accepted
  }
}

type Env = Record<string, string | undefined>

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HOST_SUFFIX = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
const PROVIDER_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/

/** Path of the in-cluster service account namespace file. */
export const NAMESPACE_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/namespace'

function required(env: Env, name: string): string {
  const raw = env[name]
  if (raw === undefined || raw === '') {
    throw new ConfigError(name, 'a non-empty value', 'missing and has no default')
  }
  return raw
}

function secret(env: Env, name: string): string {
  const value = required(env, name)
  if (value.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      name,
      `a secret of at least ${MIN_SECRET_LENGTH} characters`,
      `too short (${value.length} characters); a short secret is not a secret`,
    )
  }
  if (/\s/.test(value)) {
    throw new ConfigError(
      name,
      `a secret of at least ${MIN_SECRET_LENGTH} characters without whitespace`,
      'contains whitespace',
    )
  }
  return value
}

function pathValue(env: Env, name: string, fallback: string): string {
  const raw = env[name] === undefined || env[name] === '' ? fallback : env[name]!
  if (!raw.startsWith('/')) {
    throw new ConfigError(name, 'an absolute path', `not absolute: ${JSON.stringify(raw)}`)
  }
  return raw.endsWith('/') && raw !== '/' ? raw.slice(0, -1) : raw
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new ConfigError(name, `an integer in [${min}, ${max}]`, `not an integer: ${JSON.stringify(raw)}`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(name, `an integer in [${min}, ${max}]`, `out of range: ${value}`)
  }
  return value
}

/** Parse a boolean environment value (`true`/`false`, `1`/`0`). */
function boolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw new ConfigError(name, 'true|false', `not a boolean: ${JSON.stringify(raw)}`)
}

function enumeration<T extends string>(env: Env, name: string, fallback: T, accepted: readonly T[]): T {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!accepted.includes(raw as T)) {
    throw new ConfigError(name, accepted.join('|'), `not one of the accepted values: ${JSON.stringify(raw)}`)
  }
  return raw as T
}

/**
 * Parse JSON from one environment variable.
 *
 * The value is never included in the error: `KAB_PROVIDERS` is credential-free,
 * but a mistyped `KAB_REPOSITORIES` could still quote a URL with a token in it,
 * and a startup line is a log line (SPEC §10.4).
 */
function jsonValue(env: Env, name: string): unknown {
  const raw = env[name]
  if (raw === undefined || raw === '') return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new ConfigError(name, 'valid JSON', 'the value is not valid JSON (it is not echoed: it may contain a secret)')
  }
}

/**
 * Parse a provider list from the environment or the profile patch.
 *
 * Accepts either the bare array or `{ "providers": [...] }`, because the chart
 * renders the list and a hand-written ConfigMap may wrap it.
 * @param value - parsed JSON.
 * @param variable - variable named in the error.
 * @returns validated, credential-free routes.
 */
export function parseProviders(value: unknown, variable = 'KAB_PROVIDERS'): ProviderRoute[] {
  if (value === undefined) return []
  const list = Array.isArray(value)
    ? value
    : (typeof value === 'object' && value !== null && Array.isArray((value as { providers?: unknown }).providers))
      ? (value as { providers: unknown[] }).providers
      : undefined
  if (list === undefined) {
    throw new ConfigError(variable, 'an array of provider routes, or {"providers":[...]}', 'not a provider list')
  }
  const out: ProviderRoute[] = []
  list.forEach((entry, index) => {
    const at = `${variable}[${index}]`
    if (typeof entry !== 'object' || entry === null) {
      throw new ConfigError(variable, 'provider objects with name and type', `${at} is not an object`)
    }
    const record = entry as Record<string, unknown>
    const name = record.name
    if (typeof name !== 'string' || !PROVIDER_NAME.test(name)) {
      throw new ConfigError(variable, 'a DNS-label provider name', `${at}.name is missing or not a DNS label`)
    }
    const type = record.type
    if (type !== 'api' && type !== 'claude' && type !== 'codex') {
      throw new ConfigError(variable, 'type api|claude|codex', `${at}.type is not one of api, claude, codex`)
    }
    const route: ProviderRoute = { name, type }
    if (record.api !== undefined) {
      if (record.api !== 'openai-completions' && record.api !== 'anthropic-messages') {
        throw new ConfigError(variable, 'api openai-completions|anthropic-messages', `${at}.api is not a supported protocol`)
      }
      route.api = record.api
    }
    for (const field of ['baseURL', 'apiKeyEnv', 'oauthEnv'] as const) {
      const value = record[field]
      if (value === undefined) continue
      if (typeof value !== 'string' || value === '') {
        throw new ConfigError(variable, 'a non-empty string', `${at}.${field} is not a string`)
      }
      route[field] = value
    }
    if (record.models !== undefined) {
      if (!Array.isArray(record.models)) {
        throw new ConfigError(variable, 'an array of models', `${at}.models is not an array`)
      }
      route.models = record.models.map((model, modelIndex) => {
        if (typeof model !== 'object' || model === null || typeof (model as { id?: unknown }).id !== 'string'
          || (model as { id: string }).id === '') {
          throw new ConfigError(variable, 'models with a non-empty id', `${at}.models[${modelIndex}].id is missing`)
        }
        return { ...(model as ProviderModel) }
      })
    }
    out.push(route)
  })
  return out
}

/**
 * Parse `provider/model[@effort]` (SPEC §14.2).
 * @param value - the raw configuration value.
 * @param variable - variable named in the error.
 * @returns the resolved default model.
 */
export function parseDefaultModel(value: string, variable = 'KAB_DEFAULT_MODEL'): DefaultModel {
  const accepted = 'provider/model[@effort], e.g. deepseek/deepseek-v4.1-flash@max'
  const raw = value.trim()
  if (raw === '') throw new ConfigError(variable, accepted, 'empty')
  const at = raw.lastIndexOf('@')
  const head = at === -1 ? raw : raw.slice(0, at)
  const effort = at === -1 ? undefined : raw.slice(at + 1)
  if (at !== -1 && (effort === undefined || !/^[A-Za-z][A-Za-z0-9-]*$/.test(effort))) {
    throw new ConfigError(variable, accepted, 'the reasoning effort after @ is not a word')
  }
  const slash = head.indexOf('/')
  if (slash <= 0 || slash === head.length - 1) {
    throw new ConfigError(variable, accepted, 'expected provider/model, with a non-empty provider and model')
  }
  const provider = head.slice(0, slash)
  const model = head.slice(slash + 1)
  if (!PROVIDER_NAME.test(provider)) {
    throw new ConfigError(variable, accepted, `provider ${JSON.stringify(provider)} is not a lowercase DNS label`)
  }
  if (!MODEL_ID.test(model)) {
    throw new ConfigError(variable, accepted, `model ${JSON.stringify(model)} is not a model id`)
  }
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
}

/**
 * Parse a `default-model.json` object into the same shape as the env value.
 * @param value - parsed JSON.
 * @param variable - variable named in the error.
 * @returns the resolved default model.
 */
export function parseDefaultModelJson(value: unknown, variable = 'KAB_PROFILE_DIR'): DefaultModel {
  const accepted = '{"provider":"…","model":"…","reasoningEffort":"…"}'
  if (typeof value !== 'object' || value === null) {
    throw new ConfigError(variable, accepted, 'default-model.json is not an object')
  }
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || !PROVIDER_NAME.test(record.provider)) {
    throw new ConfigError(variable, accepted, 'default-model.json has no valid provider')
  }
  if (typeof record.model !== 'string' || !MODEL_ID.test(record.model)) {
    throw new ConfigError(variable, accepted, 'default-model.json has no valid model')
  }
  if (record.reasoningEffort !== undefined
    && (typeof record.reasoningEffort !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*$/.test(record.reasoningEffort))) {
    throw new ConfigError(variable, accepted, 'default-model.json has an invalid reasoningEffort')
  }
  return {
    provider: record.provider,
    model: record.model,
    ...(record.reasoningEffort === undefined ? {} : { reasoningEffort: record.reasoningEffort as string }),
  }
}

/** The default HTTPS user git pairs with a token (SPEC §10.4). */
export const DEFAULT_GIT_USERNAME = 'x-access-token'

/** Default per-host token variable name, when the host is unknown. */
export const DEFAULT_GIT_TOKEN_ENV = 'GIT_TOKEN'

/**
 * Read the git credential from the injected secret (SPEC §5.2).
 *
 * Order: an explicit `KAB_GIT_TOKEN_ENV`, then `GITHUB_TOKEN`, then `GIT_TOKEN`.
 * The *value* is never put in an error, a log line, or a URL: only the variable
 * name is reported. No token is a legal configuration — a public project clones
 * anonymously — so this never throws.
 * @param env - environment to read.
 * @returns the credential source, with no token when none is configured.
 */
export function gitCredentials(env: Env = process.env): GitCredentialSource {
  const named = env.KAB_GIT_TOKEN_ENV === undefined || env.KAB_GIT_TOKEN_ENV === ''
    ? undefined
    : env.KAB_GIT_TOKEN_ENV.trim()
  const candidates = named === undefined
    ? ['GITHUB_TOKEN', 'GIT_TOKEN']
    : [named, 'GITHUB_TOKEN', 'GIT_TOKEN']
  if (named !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) {
    throw new ConfigError('KAB_GIT_TOKEN_ENV', 'an environment variable name', 'not a variable name')
  }
  for (const name of candidates) {
    const value = env[name]
    if (value !== undefined && value !== '') {
      return { token: value, tokenEnv: name, username: DEFAULT_GIT_USERNAME }
    }
  }
  const username = env.KAB_GIT_USERNAME === undefined || env.KAB_GIT_USERNAME === ''
    ? DEFAULT_GIT_USERNAME
    : env.KAB_GIT_USERNAME
  if (!/^[A-Za-z0-9._-]+$/.test(username)) {
    throw new ConfigError('KAB_GIT_USERNAME', 'an https username', 'contains characters a URL cannot carry')
  }
  return { username }
}

/** Read one optional profile file; `undefined` when it is absent. */
function readProfileFile(dir: string, fileName: string): unknown {
  const path = join(dir, fileName)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ConfigError('KAB_PROFILE_DIR', `a readable ${fileName}`, `${path} could not be read (${(error as Error).message})`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ConfigError('KAB_PROFILE_DIR', `valid JSON in ${fileName}`, `${path} is not valid JSON`)
  }
}

/** Validate `permission.json`: v2 has exactly one acceptable pair (SPEC §7.4). */
function checkPermission(value: unknown): { sandbox: typeof REQUIRED_SANDBOX; approval: typeof REQUIRED_APPROVAL } {
  const accepted = '{"sandbox":"danger-full-access","approval":"never"}'
  if (typeof value !== 'object' || value === null) {
    throw new ConfigError('KAB_PROFILE_DIR', accepted, 'permission.json is not an object')
  }
  const record = value as Record<string, unknown>
  if (record.approval !== 'never') {
    throw new ConfigError(
      'KAB_PROFILE_DIR',
      accepted,
      `permission.json sets approval=${JSON.stringify(record.approval)}; v2 removes the ask policy (SPEC §7.4)`,
    )
  }
  if (record.sandbox !== REQUIRED_SANDBOX) {
    throw new ConfigError(
      'KAB_PROFILE_DIR',
      accepted,
      `permission.json sets sandbox=${JSON.stringify(record.sandbox)}; v2 requires danger-full-access (SPEC §7.4)`,
    )
  }
  return { sandbox: REQUIRED_SANDBOX, approval: REQUIRED_APPROVAL }
}

/**
 * Resolve the broker URL, adding the in-cluster default port when the value is
 * a bare host:port or host.
 * @param raw - `KAB_BROKER_URL`.
 * @returns the URL the client dials.
 */
export function parseBrokerUrl(raw: string): string {
  const trimmed = raw.trim()
  const accepted = 'nats://host:4222, or a bare host:port'
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `nats://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new ConfigError('KAB_BROKER_URL', accepted, 'not a URL')
  }
  if (url.protocol !== 'nats:' && url.protocol !== 'tls:') {
    throw new ConfigError('KAB_BROKER_URL', accepted, `unsupported scheme ${JSON.stringify(url.protocol)}`)
  }
  if (url.hostname === '') throw new ConfigError('KAB_BROKER_URL', accepted, 'no host')
  if (url.port === '') url.port = '4222'
  return url.toString().replace(/\/$/, '')
}

/**
 * Parse a secret environment value without echoing it.
 * @param env - environment.
 * @param name - variable name.
 * @returns the value.
 */
function secretValue(env: Env, name: string): string {
  return secret(env, name)
}

/**
 * Load and validate the configuration for one pod.
 * @param env - environment to read (defaults to `process.env`).
 * @returns the resolved configuration.
 * @throws {ConfigError} on the first invalid value.
 */
export function loadConfig(env: Env = process.env): NodeConfig {
  const role = enumeration(env, 'KAB_ROLE', 'agent', ROLES)

  const app = required(env, 'KAB_APP')
  if (!DNS_LABEL.test(app)) {
    throw new ConfigError('KAB_APP', 'a DNS-1123 label', `not a DNS-1123 label: ${JSON.stringify(app)}`)
  }

  // The node id is the address other pods use (`to: "dev1"`). `manager` is the
  // singleton; every other pod must name itself, because two agents with the
  // same id would steal each other's messages and share one transcript group.
  let nodeId: string
  if (role === 'manager') {
    if (env.KAB_AGENT_NAME !== undefined && env.KAB_AGENT_NAME !== '') {
      throw new ConfigError(
        'KAB_AGENT_NAME',
        'unset in the manager pod',
        'the manager is the node "manager"; a pool agent sets KAB_AGENT_NAME',
      )
    }
    nodeId = MANAGER_NODE
  } else {
    nodeId = required(env, 'KAB_AGENT_NAME')
    if (!DNS_LABEL.test(nodeId)) {
      throw new ConfigError('KAB_AGENT_NAME', 'a DNS-1123 label', `not a DNS label: ${JSON.stringify(nodeId)}`)
    }
    if (nodeId === MANAGER_NODE || nodeId === 'auto' || nodeId === 'all') {
      throw new ConfigError(
        'KAB_AGENT_NAME',
        'a name other than manager, auto, or all',
        `${JSON.stringify(nodeId)} is a reserved workspace`,
      )
    }
  }

  const hostSuffix = env.KAB_HOST_SUFFIX === undefined || env.KAB_HOST_SUFFIX === ''
    ? 'feavy.world'
    : env.KAB_HOST_SUFFIX
  if (!HOST_SUFFIX.test(hostSuffix) || hostSuffix.includes('..')) {
    throw new ConfigError('KAB_HOST_SUFFIX', 'a lowercase DNS suffix', `not a DNS suffix: ${JSON.stringify(hostSuffix)}`)
  }

  // `KAB_PORT=0` is deliberate: it asks the OS for a free port, which is how the
  // integration tests boot several gateways without a port table. The pod sets 8080.
  const port = integer(env, 'KAB_PORT', 8080, 0, 65535)

  let namespace = env.KAB_NAMESPACE
  if (namespace === undefined || namespace === '') {
    try {
      namespace = readFileSync(NAMESPACE_FILE, 'utf8').trim()
    } catch {
      namespace = ''
    }
  }
  if (namespace !== '' && !DNS_LABEL.test(namespace)) {
    throw new ConfigError('KAB_NAMESPACE', 'a DNS-1123 label or empty', 'not a namespace name')
  }

  const dataDir = pathValue(env, 'KAB_DATA_DIR', '/data')
  const workspaceDir = pathValue(env, 'KAB_WORKSPACE_DIR', '/workspace')
  const profileDir = pathValue(env, 'KAB_PROFILE_DIR', '/opt/kab/profile')
  const harnessToken = secretValue(env, 'KAB_HARNESS_TOKEN')
  const brokerToken = secretValue(env, 'KAB_BROKER_TOKEN')
  const brokerUrl = parseBrokerUrl(required(env, 'KAB_BROKER_URL'))

  // SPEC §7.4: `danger-full-access` is the only accepted value. Checked as an
  // exact comparison rather than an enum so the `ask` case gets the sentence an
  // operator needs, instead of a generic "not one of the accepted values".
  const permissionMode = env.DSH_PERMISSION_MODE
  const dshPermissionMode = permissionMode === undefined || permissionMode === ''
    ? REQUIRED_SANDBOX
    : permissionMode
  if (dshPermissionMode === 'ask') {
    throw new ConfigError(
      'DSH_PERMISSION_MODE',
      REQUIRED_SANDBOX,
      'the v1 "ask" approval policy is removed in v2; approval is always "never" (SPEC §7.4)',
    )
  }
  if (dshPermissionMode !== REQUIRED_SANDBOX) {
    throw new ConfigError(
      'DSH_PERMISSION_MODE',
      REQUIRED_SANDBOX,
      `not an accepted mode: ${JSON.stringify(dshPermissionMode)}`,
    )
  }

  const repositories = jsonValue(env, 'KAB_REPOSITORIES')
  const envProviders = parseProviders(jsonValue(env, 'KAB_PROVIDERS'))
  const envDefaultModel = env.KAB_DEFAULT_MODEL === undefined || env.KAB_DEFAULT_MODEL === ''
    ? undefined
    : parseDefaultModel(env.KAB_DEFAULT_MODEL)

  // The chart renders the profile patch into a read-only ConfigMap and sets
  // KAB_PROFILE_DIR. A rendered file wins over the matching environment value:
  // both describe the same fact, and the file is what the chart owns.
  const profileFiles: string[] = []
  const profilePermission = readProfileFile(profileDir, 'permission.json')
  const profileProviders = readProfileFile(profileDir, 'providers.json')
  const profileDefaultModel = readProfileFile(profileDir, 'default-model.json')
  const permission: PermissionSettings = profilePermission === undefined
    ? { sandbox: REQUIRED_SANDBOX, approval: REQUIRED_APPROVAL, source: 'env-only' }
    : { ...checkPermission(profilePermission), source: 'profile-file' }
  if (profilePermission !== undefined) profileFiles.push('permission.json')
  const providers = profileProviders === undefined
    ? envProviders
    : parseProviders(profileProviders, 'KAB_PROFILE_DIR')
  if (profileProviders !== undefined) profileFiles.push('providers.json')
  const defaultModel = profileDefaultModel === undefined
    ? envDefaultModel
    : parseDefaultModelJson(profileDefaultModel)
  if (profileDefaultModel !== undefined) profileFiles.push('default-model.json')

  const agents = (env.KAB_AGENTS ?? '')
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '')

  return {
    role,
    app,
    nodeId,
    namespace,
    port,
    hostSuffix,
    dataDir,
    workspaceDir,
    stateDir: `${dataDir}/state`,
    transcriptsDir: `${dataDir}/state/transcripts`,
    broker: {
      url: brokerUrl,
      token: brokerToken,
      tls: boolean(env, 'KAB_BROKER_TLS', brokerUrl.startsWith('tls:')),
      reconnectMs: integer(env, 'KAB_BROKER_RECONNECT_MS', 30_000, 0, 600_000),
    },
    harnessKind: enumeration(env, 'KAB_HARNESS_KIND', 'dsh', HARNESS_KINDS),
    harnessPort: integer(env, 'KAB_HARNESS_PORT', 3080, 1, 65535),
    harnessToken,
    devserverCommand: env.KAB_DEVSERVER_COMMAND === undefined || env.KAB_DEVSERVER_COMMAND === ''
      ? 'mise run dev'
      : env.KAB_DEVSERVER_COMMAND,
    devserverPort: integer(env, 'KAB_DEVSERVER_PORT', 4100, 1, 65535),
    editorCommand: env.KAB_EDITOR_COMMAND === undefined || env.KAB_EDITOR_COMMAND === ''
      ? 'code-server'
      : env.KAB_EDITOR_COMMAND,
    editorPort: integer(env, 'KAB_EDITOR_PORT', 3095, 1, 65535),
    bridgePort: integer(env, 'KAB_BRIDGE_PORT', 8081, 0, 65535),
    maxAgents: integer(env, 'KAB_MAX_AGENTS', 8, 0, 64),
    repoSyncIntervalSeconds: integer(env, 'KAB_REPO_SYNC_INTERVAL_S', 300, 0, 86_400),
    agents,
    repositories,
    providers,
    defaultModel,
    queueLimit: integer(env, 'KAB_QUEUE_LIMIT', 100, 1, 100_000),
    logLevel: enumeration(env, 'KAB_LOG_LEVEL', 'info', LOG_LEVELS),
    dshPermissionMode: REQUIRED_SANDBOX,
    dshHome: pathValue(env, 'DSH_HOME', `${dataDir}/dsh-home`),
    profileDir,
    profileFiles,
    permission,
    git: gitCredentials(env),
    harnessVersion: env.KAB_HARNESS_VERSION === undefined || env.KAB_HARNESS_VERSION === ''
      ? ''
      : env.KAB_HARNESS_VERSION,
    providerEnvNames: (env.KAB_PROVIDER_ENVS ?? '')
      .split(',')
      .map(name => name.trim())
      .filter(name => name !== '')
      .filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
    historyRetentionDays: integer(env, 'KAB_HISTORY_RETENTION_DAYS', 30, 0, 3650),
    eventRetention: integer(env, 'KAB_EVENT_RETENTION', 5000, 10, 1_000_000),
    maxPollWaitMs: integer(env, 'KAB_BRIDGE_MAX_WAIT_MS', 30_000, 0, 30_000),
    autoMaxBusySeconds: integer(env, 'KAB_AUTO_MAX_BUSY_SECONDS', 1800, 0, 86_400),
    nodeTtlSeconds: integer(env, 'KAB_NODE_TTL_SECONDS', 30, 5, 3600),
    release: env.KAB_RELEASE ?? '',
  }
}

/**
 * Render a configuration failure as the single startup line SPEC §14.2 asks for.
 * @param error - the thrown value.
 * @returns one line naming the variable and the accepted values.
 */
export function formatConfigError(error: unknown): string {
  if (error instanceof ConfigError) return `kab-node: config: ${error.message}`
  return `kab-node: config: ${error instanceof Error ? error.message : String(error)}`
}

/**
 * The public URL of one workspace (SPEC §3.5).
 * @param config - resolved configuration.
 * @param node - workspace id, or `manager`.
 * @returns the HTTPS origin the browser opens.
 */
export function workspaceUrl(config: Pick<NodeConfig, 'app' | 'hostSuffix'>, node: string): string {
  const host = node === MANAGER_NODE ? config.app : `${config.app}-${node}`
  return `https://${host}.${config.hostSuffix}/`
}
