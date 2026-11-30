/**
 * Turn the chart's profile into the harness's own provider patch (SPEC §4.4, §7.2).
 *
 * The chart renders `providers`, `defaultModel` and the permission pin into
 * `/opt/kab/profile` as structured JSON — a front-end, not a file format of its
 * own invention. DSH reads its providers from `llm-pi-ai`'s `providers` dict in
 * the profile's patch layer, so this module is the one place that translates one
 * into the other. Without it the chart's providers never reach the harness and
 * DSH falls back to its bundled default route, which is not the project's model
 * and usually has no credential.
 *
 * The patch is written into `$DSH_HOME/profiles/<profile>/cordis.patch.yml`,
 * which is the same layer a user's own DSH install patches (`dsh` documents it as
 * "your patch layer, applied after every bundle layer"). Two entries matter:
 *
 * - `llm-pi-ai`, whose `providers` dict key is the route name;
 * - `agent-default-model`, naming which route and model a session starts on.
 *
 * Nothing here carries a credential: the profile names environment variables
 * (`apiKeyEnv`, `oauthEnv`), and the values arrive through `envFrom` (SPEC §10.4).
 * @module @kab/agent/harness/profile
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SinkLogger } from '../log.ts'

/** One model entry, as the chart renders it. */
export interface ProfileModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: string[]
  reasoningEfforts?: string[] | Record<string, string | null>
}

/** One provider route, as the chart renders it (SPEC §4.4). */
export interface ProfileProvider {
  name: string
  type: 'api' | 'claude' | 'codex'
  api?: string
  baseURL?: string
  apiKeyEnv?: string
  oauthEnv?: string
  models?: ProfileModel[]
}

/** The default model, as the chart renders it. */
export interface ProfileDefaultModel {
  provider: string
  model: string
  reasoningEffort?: string
}

/** What the mount holds, when it holds anything. */
export interface ChartProfile {
  providers?: ProfileProvider[]
  defaultModel?: ProfileDefaultModel
}

/**
 * Read the chart's profile mount, tolerating an absent directory.
 *
 * A local run has no mount and must still start; a pod mount that is present but
 * unreadable is worth a warning, because it means the chart and the image
 * disagree about a path.
 * @param profileDir - `KAB_PROFILE_DIR`.
 * @param logger - for the one line per unreadable file.
 * @returns whatever was readable.
 */
export async function readChartProfile(
  profileDir: string | undefined,
  logger: SinkLogger,
): Promise<ChartProfile> {
  if (profileDir === undefined || profileDir === '') return {}
  const read = async (name: string): Promise<unknown> => {
    try {
      const text = await readFile(join(profileDir, name), 'utf8')
      return JSON.parse(text) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      logger.warn({
        event: 'profile.unreadable',
        message: `profile: ${name} could not be read from ${profileDir}; the harness will use its own defaults`,
        error,
      })
      return undefined
    }
  }
  const providersRaw = await read('providers.json')
  const defaultRaw = await read('default-model.json')
  const profile: ChartProfile = {}
  // The chart renders the list bare; a wrapper object is accepted too, because
  // that is the shape `KAB_PROVIDERS` documents and the two should not differ.
  const list = Array.isArray(providersRaw)
    ? providersRaw
    : (providersRaw as { providers?: unknown } | undefined)?.providers
  if (Array.isArray(list)) {
    profile.providers = list.filter(isProvider)
  }
  if (isDefaultModel(defaultRaw)) profile.defaultModel = defaultRaw
  return profile
}

function isProvider(value: unknown): value is ProfileProvider {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.name === 'string' && record.name !== ''
    && (record.type === 'api' || record.type === 'claude' || record.type === 'codex')
}

function isDefaultModel(value: unknown): value is ProfileDefaultModel {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.provider === 'string' && record.provider !== ''
    && typeof record.model === 'string' && record.model !== ''
}

/** Quote a YAML scalar safely. */
function yamlString(value: string): string {
  return JSON.stringify(value)
}

/**
 * Render one provider entry's `models` list.
 *
 * `reasoningEfforts` may be a list of names (which DSH reads as "offer these
 * levels, spelled as themselves") or a map of name → wire value. A list is
 * normalised to the map form DSH documents, because `off` and `high` are the
 * same word on both sides but a caller cannot be relied on to know that.
 * @param models - the chart's model entries.
 * @param indent - spaces to prefix.
 * @returns the YAML lines.
 */
function renderModels(models: readonly ProfileModel[], indent: number): string[] {
  const pad = ' '.repeat(indent)
  const lines: string[] = []
  for (const model of models) {
    lines.push(`${pad}- id: ${yamlString(model.id)}`)
    if (model.name !== undefined) lines.push(`${pad}  name: ${yamlString(model.name)}`)
    if (model.contextWindow !== undefined) lines.push(`${pad}  contextWindow: ${model.contextWindow}`)
    if (model.maxTokens !== undefined) lines.push(`${pad}  maxTokens: ${model.maxTokens}`)
    if (model.input !== undefined && model.input.length > 0) {
      lines.push(`${pad}  input:`)
      for (const modality of model.input) lines.push(`${pad}    - ${modality}`)
    }
    const efforts = model.reasoningEfforts
    if (Array.isArray(efforts) && efforts.length > 0) {
      lines.push(`${pad}  reasoningEfforts:`)
      for (const effort of efforts) {
        // `off` has no wire spelling: DSH documents it as null.
        lines.push(`${pad}    ${effort}: ${effort === 'off' ? 'null' : effort}`)
      }
    } else if (efforts !== undefined && !Array.isArray(efforts)) {
      lines.push(`${pad}  reasoningEfforts:`)
      for (const [effort, wire] of Object.entries(efforts)) {
        lines.push(`${pad}    ${effort}: ${wire === null ? 'null' : wire}`)
      }
    }
  }
  return lines
}

/**
 * Render the full patch document.
 *
 * The result is a top-level YAML array of loader patch entries, which is what
 * `dsh` reads from `cordis.patch.yml`.
 * @param profile - the chart's providers and default model.
 * @returns the file text, or an empty string when there is nothing to write.
 */
export function renderHarnessPatch(profile: ChartProfile): string {
  const providers = profile.providers ?? []
  if (providers.length === 0 && profile.defaultModel === undefined) return ''
  const lines: string[] = [
    '# Written by the Kube App Builder agent at boot from /opt/kab/profile.',
    '#',
    '# The chart renders the providers and the default model as structured JSON',
    '# (SPEC §4.4); this is the same declaration in the patch layer DSH reads. A',
    '# credential *name* appears here; a credential *value* never does (SPEC §10.4).',
  ]
  if (providers.length > 0) {
    lines.push('- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:')
    for (const provider of providers) {
      lines.push(`      ${provider.name}:`)
      if (provider.apiKeyEnv !== undefined) lines.push(`        apiKeyEnv: ${provider.apiKeyEnv}`)
      if (provider.oauthEnv !== undefined) lines.push(`        oauthEnv: ${provider.oauthEnv}`)
      if (provider.api !== undefined) lines.push(`        api: ${yamlString(provider.api)}`)
      if (provider.baseURL !== undefined) lines.push(`        baseURL: ${yamlString(provider.baseURL)}`)
      const models = provider.models ?? []
      if (models.length > 0) {
        lines.push('        models:')
        lines.push(...renderModels(models, 10))
      }
    }
  }
  if (profile.defaultModel !== undefined) {
    lines.push(
      '- id: agent-default-model',
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      '  config:',
      `    provider: ${yamlString(profile.defaultModel.provider)}`,
      `    model: ${yamlString(profile.defaultModel.model)}`,
    )
    if (profile.defaultModel.reasoningEffort !== undefined && profile.defaultModel.reasoningEffort !== '') {
      lines.push(`    reasoningEffort: ${yamlString(profile.defaultModel.reasoningEffort)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Write the patch into a DSH home's profile, preserving the user's layer.
 *
 * The file is DSH's, not ours: a run that finds no chart profile leaves it
 * untouched, and a re-run replaces only the block this module owns (delimited),
 * so a patch a user added by hand survives.
 * @param options - home, profile name, the chart profile, and where to log.
 * @returns what happened.
 */
export async function applyHarnessProfile(options: {
  dshHome: string
  profile: string
  chartProfile: ChartProfile
  logger: SinkLogger
}): Promise<'written' | 'unchanged' | 'skipped'> {
  const rendered = renderHarnessPatch(options.chartProfile)
  if (rendered === '') {
    options.logger.info({
      event: 'profile.skipped',
      message: 'harness profile: no providers or default model in the chart mount; leaving the harness profile alone',
    })
    return 'skipped'
  }
  const path = join(options.dshHome, 'profiles', options.profile, 'cordis.patch.yml')
  const begin = '# >>> kube-app-builder (generated from /opt/kab/profile)'
  const end = '# <<< kube-app-builder'
  const block = `${begin}\n${rendered}${end}\n`

  // A seeded home carries the shipped empty layer; a home that has never been
  // through `dsh --dump-config` has no file at all. Both mean "nothing to
  // preserve", and writing ours is what makes the harness use the project's
  // model instead of its bundled default. (An earlier version returned here,
  // which is why the deployed pod still carried the untouched `[]`.)
  let existing = ''
  try {
    existing = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    options.logger.info({
      event: 'profile.creating',
      message: `harness profile: creating ${path} with the project's providers`,
      detail: { path },
    })
  }

  // Replace our own block in place; keep everything else byte for byte.
  const start = existing.indexOf(begin)
  const finish = existing.indexOf(end)
  let next: string
  if (start !== -1 && finish > start) {
    next = `${existing.slice(0, start)}${block}${existing.slice(finish + end.length + 1)}`
  } else if (existing.trim() === '' || existing.trim() === '[]') {
    // The shipped layer is the empty list; ours replaces it outright.
    next = `${block}`
  } else {
    // A user's layer: append ours after it, separated by a blank line.
    next = `${existing.trimEnd()}\n\n${block}`
  }
  if (next === existing) {
    options.logger.info({ event: 'profile.unchanged', message: `harness profile: ${path} already carries the project's providers` })
    return 'unchanged'
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, next, 'utf8')
  options.logger.info({
    event: 'profile.written',
    message: `harness profile: wrote ${options.chartProfile.providers?.length ?? 0} provider(s) and the default model to ${path}`,
    detail: { path, defaultModel: options.chartProfile.defaultModel },
  })
  return 'written'
}
