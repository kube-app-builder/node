/**
 * Structured JSON-lines logging with redaction (SPEC §10.4).
 *
 * One line per event, one correlation id per HTTP request, task, or reconcile
 * pass. The redactor covers `token=`, `authorization`, `cookie`, `apiKey`,
 * any `*_KEY`/`*_TOKEN` assignment, the DSH launch cookie, and `sk-` key shapes
 * in every logged string — including nested error messages — so a credential,
 * a harness token, or an injected `envFrom` secret can never reach a log even
 * when a caller passes a URL or a whole request.
 *
 * The manager writes these lines to stdout; the pod log is the only sink, and
 * the status API never includes the redacted material in the first place
 * (SPEC §10.4).
 * @module @kab/manager/log
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** One structured log record. */
export interface LogRecord {
  level: LogLevel
  /** Short, greppable event name, e.g. `app.transition`. */
  event: string
  message: string
  /** Correlation id of the request or job that caused the line. */
  correlationId?: string
  /** Project (`<app>`) when the line is about the whole release. */
  app?: string
  /** Agent name when the line is about one pool member. */
  agent?: string
  detail?: Record<string, unknown>
  error?: { name: string; message: string; stack?: string; code?: string }
  time: string
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

/** Values redacted wherever they appear in a logged string. */
const REDACTIONS: readonly [RegExp, string][] = [
  [/((?:^|[?&;\s])token=)[^&\s"']+/gi, '$1[redacted]'],
  [/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
  [/(authorization["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[redacted]'],
  [/(\bcookie["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, '$1[redacted]'],
  [/(\bapiKey["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[redacted]'],
  // SPEC §10.4: any `*_KEY` / `*_TOKEN` value, however it reached the line.
  [/(\b[A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET)\s*[=:]\s*)[^\s"',;]+/g, '$1[redacted]'],
  [/\b(dsh-auth-[A-Za-z0-9_-]+=)[^;\s]+/g, '$1[redacted]'],
  [/\b(DEEPSEEK[A-Z0-9_]*\s*[=:]\s*)[^\s"',;]+/g, '$1[redacted]'],
  // `sk-…` and `sk-ant-…`: the key shapes the provider routes use.
  [/\b(sk-)[A-Za-z0-9][A-Za-z0-9_-]{7,}/g, '$1[redacted]'],
  // A credential embedded in a URL's userinfo (`https://oauth2:glpat-…@host`),
  // which is how a git remote is written when a helper is not in use.
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@'],
]

/**
 * Redact secrets from one string.
 * @param text - candidate text.
 * @returns the text with every known secret shape masked.
 */
export function redact(text: string): string {
  let out = text
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement)
  return out
}

/** Replace every string in a JSON-ish value, recursively. */
function redactValue(value: unknown, depth = 0, mask: (text: string) => string = redact): unknown {
  if (depth > 6) return '[depth]'
  if (typeof value === 'string') return mask(value)
  if (Array.isArray(value)) return value.map(item => redactValue(item, depth + 1, mask))
  if (value instanceof Error) {
    return {
      name: value.name,
      message: mask(value.message),
      ...(value.stack === undefined ? {} : { stack: mask(value.stack) }),
      ...(typeof (value as unknown as { code?: unknown }).code === 'string'
        ? { code: (value as unknown as { code: string }).code }
        : {}),
    }
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) out[key] = redactValue(entry, depth + 1, mask)
    return out
  }
  return value
}

/** Fields the caller may set on a log line. */
export interface LogFields {
  event: string
  message: string
  correlationId?: string
  app?: string
  agent?: string
  detail?: Record<string, unknown>
  error?: unknown
}

/**
 * A logger writing JSON lines to one sink.
 *
 * The sink is injectable so tests can assert on records, and so the gateway can
 * keep stdout for the process supervisor's own ring buffer.
 */
export class Logger {
  private readonly level: LogLevel
  private readonly sink: (line: string) => void
  private readonly now: () => Date
  /**
   * Correlation id stamped on every line this logger writes.
   *
   * Held on the child itself rather than in a parent-side `WeakMap`: a map on
   * the parent is invisible to the child's own `write`, and v1 carried that bug
   * until a test read a child's line back.
   */
  private readonly boundCorrelationId: string | undefined
  /**
   * Literal secrets to mask wherever they appear.
   *
   * The pattern table above catches a token in a URL or an assignment; a bare
   * secret that a caller interpolates into a message has no shape to recognise,
   * so the values the process holds are masked literally as well (SPEC §10.4).
   */
  private readonly secrets: readonly string[]

  constructor(options: {
    level?: LogLevel
    sink?: (line: string) => void
    now?: () => Date
    correlationId?: string
    secrets?: readonly string[]
  } = {}) {
    this.level = options.level ?? 'info'
    this.sink = options.sink ?? (line => { process.stdout.write(`${line}\n`) })
    this.now = options.now ?? (() => new Date())
    this.boundCorrelationId = options.correlationId
    this.secrets = (options.secrets ?? []).filter(secret => secret !== '' && secret.length >= 8)
  }

  /** A child logger that stamps every line with a correlation id. */
  child(correlationId: string): Logger {
    return new Logger({
      level: this.level,
      sink: this.sink,
      now: this.now,
      correlationId,
      secrets: this.secrets,
    })
  }

  /** Mask the literal secrets this process holds, then the known shapes. */
  private mask(text: string): string {
    let out = text
    for (const secret of this.secrets) out = out.split(secret).join('[redacted]')
    return redact(out)
  }

  private write(level: LogLevel, fields: LogFields): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return
    const record: LogRecord = {
      level,
      event: fields.event,
      message: this.mask(fields.message),
      time: this.now().toISOString(),
    }
    const correlationId = fields.correlationId ?? this.boundCorrelationId
    if (correlationId !== undefined) record.correlationId = correlationId
    if (fields.app !== undefined) record.app = fields.app
    if (fields.agent !== undefined) record.agent = fields.agent
    if (fields.detail !== undefined) record.detail = redactValue(fields.detail, 0, text => this.mask(text)) as Record<string, unknown>
    if (fields.error !== undefined) {
      record.error = (fields.error instanceof Error
        ? redactValue(fields.error, 0, text => this.mask(text))
        : { name: 'Error', message: this.mask(String(fields.error)) }) as LogRecord['error']
    }
    try {
      this.sink(JSON.stringify(record))
    } catch {
      // A logger must never take the process down; fall back to a bare line.
      this.sink(JSON.stringify({ level, event: fields.event, message: this.mask(fields.message), time: record.time }))
    }
  }

  debug(fields: LogFields): void { this.write('debug', fields) }
  info(fields: LogFields): void { this.write('info', fields) }
  warn(fields: LogFields): void { this.write('warn', fields) }
  error(fields: LogFields): void { this.write('error', fields) }

  /** Convenience for `Logger` style call sites: `log('info', {...})`. */
  log(level: LogLevel, fields: LogFields): void { this.write(level, fields) }
}

/** Narrow sink interface accepted anywhere a logger is optional. */
export interface SinkLogger {
  debug(fields: LogFields): void
  info(fields: LogFields): void
  warn(fields: LogFields): void
  error(fields: LogFields): void
}

/** A logger that discards everything (default for optional dependencies). */
export const silentLogger: SinkLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Adapter for the small `{ level, message, detail }` shape used inside packages. */
export function packageLogger(logger: SinkLogger, event: string): (line: { level: 'info' | 'warn' | 'error'; message: string; detail?: unknown }) => void {
  return (line) => {
    logger[line.level]({
      event,
      message: line.message,
      ...(line.detail === undefined ? {} : { detail: { value: line.detail } }),
    })
  }
}
