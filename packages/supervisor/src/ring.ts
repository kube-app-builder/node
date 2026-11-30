/**
 * Bounded log ring buffer per supervised process.
 *
 * SPEC §10.1: the last 500 lines, 8 KiB per line. Lines are captured from
 * stdout/stderr, ANSI escapes are stripped before storage, and the buffer never
 * grows past its caps — a runaway devserver that prints an infinite line cannot
 * exhaust memory.
 * @module @builder/supervisor/ring
 */

/** One captured line with an arrival stamp. */
export interface RingLine {
  /** Monotonic sequence number within this ring. */
  seq: number
  /** `out` for stdout, `err` for stderr. */
  stream: 'out' | 'err'
  time: string
  text: string
}

/** Options for {@link LogRing}. */
export interface LogRingOptions {
  /** Maximum retained lines. */
  maxLines?: number
  /** Maximum bytes per line, truncated at this length. */
  maxLineBytes?: number
  /** Clock override for tests. */
  now?: () => Date
}

/** ANSI escape sequences (CSI, OSC) that pollute captured devserver output. */
const ANSI_PATTERN = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-_])/g

/** Remove ANSI escapes from one line. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

/**
 * Truncate to a byte budget on a UTF-8 boundary.
 * @param text - candidate text.
 * @param maxBytes - budget.
 * @returns the possibly truncated text with a marker.
 */
export function truncateBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return text
  // Slice conservatively, then trim a possibly split code point.
  let end = Math.min(text.length, maxBytes)
  let slice = text.slice(0, end)
  while (Buffer.byteLength(slice, 'utf8') > maxBytes && end > 0) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(slice, 'utf8') - maxBytes) / 4))
    slice = text.slice(0, Math.max(0, end))
  }
  return `${slice}… [truncated]`
}

/** A fixed-capacity ring of recent output lines. */
export class LogRing {
  private readonly lines: RingLine[] = []
  private readonly partial: Record<'out' | 'err', string> = { out: '', err: '' }
  private nextSeq = 1
  private readonly maxLines: number
  private readonly maxLineBytes: number
  private readonly now: () => Date

  constructor(options: LogRingOptions = {}) {
    this.maxLines = options.maxLines ?? 500
    this.maxLineBytes = options.maxLineBytes ?? 8192
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Accept a raw chunk from one stream, splitting on newlines.
   * @param stream - which pipe produced it.
   * @param chunk - raw bytes or text.
   */
  push(stream: 'out' | 'err', chunk: string): void {
    const combined = this.partial[stream] + chunk
    const parts = combined.split(/\r?\n/)
    // The trailing element is an unterminated line: keep it for the next chunk.
    this.partial[stream] = parts.pop() ?? ''
    // A partial line that alone exceeds the cap must not grow without bound.
    if (Buffer.byteLength(this.partial[stream], 'utf8') > this.maxLineBytes) {
      this.append(stream, this.partial[stream])
      this.partial[stream] = ''
    }
    for (const part of parts) this.append(stream, part)
  }

  /** Flush any unterminated trailing line (called on process exit). */
  flush(): void {
    for (const stream of ['out', 'err'] as const) {
      const rest = this.partial[stream]
      this.partial[stream] = ''
      if (rest !== '') this.append(stream, rest)
    }
  }

  private append(stream: 'out' | 'err', raw: string): void {
    const text = truncateBytes(stripAnsi(raw).replace(/\u0000/g, ''), this.maxLineBytes)
    this.lines.push({ seq: this.nextSeq++, stream, time: this.now().toISOString(), text })
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines)
    }
  }

  /**
   * The most recent lines.
   * @param count - how many trailing lines to return.
   * @returns oldest-to-newest selection.
   */
  tail(count: number): RingLine[] {
    if (count <= 0) return []
    return this.lines.slice(Math.max(0, this.lines.length - count))
  }

  /** Tail as plain text lines (what the Status tab renders). */
  tailText(count: number): string[] {
    return this.tail(count).map(line => line.text)
  }

  /**
   * The most recent non-empty line that looks like an error, used for
   * `lastError` in the status model.
   * @returns the line text, or undefined.
   */
  lastErrorLine(): string | undefined {
    for (let index = this.lines.length - 1; index >= 0; index -= 1) {
      const line = this.lines[index]!
      if (line.stream !== 'err') continue
      const text = line.text.trim()
      if (text !== '') return text
    }
    // Some toolchains print failures on stdout; accept a matching stdout line.
    for (let index = this.lines.length - 1; index >= 0; index -= 1) {
      const line = this.lines[index]!
      if (/\b(error|failed|cannot|EADDRINUSE)\b/i.test(line.text)) return line.text.trim()
    }
    return undefined
  }

  /** Drop all retained lines (log rotation between restarts). */
  clear(): void {
    this.lines.length = 0
    this.partial.out = ''
    this.partial.err = ''
  }

  /** Total retained lines. */
  get size(): number {
    return this.lines.length
  }
}
