/**
 * The subject layout (SPEC §7.5).
 *
 * One function builds every subject, so a typo cannot silently address a topic
 * nobody listens on, and the layout is documented in one place:
 *
 * ```
 * kab.<app>.message.<workspace>   to one pod (`dev1`), to `all`, or to `auto`
 * kab.<app>.task.<agent>          task records and acks for one agent
 * kab.<app>.event.<agent>         transcript events for one agent
 * kab.<app>.presence.<node>       one pod's presence document
 * kab.<app>.announce              boot / reconnect / roll call
 * ```
 *
 * `<app>` is a DNS label validated at startup, so it is also a safe subject
 * token: no whitespace, no wildcard, no dot that would change the hierarchy.
 * @module @kab/node/broker/subjects
 */

/** The literals a chat message may address. */
export const ALL_TARGET = 'all'
export const AUTO_TARGET = 'auto'
export const MANAGER_NODE = 'manager'

/** Subject tokens a name must not contain. */
const FORBIDDEN = /[*>\s]/

/**
 * Refuse a name that would change the subject hierarchy or match a wildcard.
 * @param name - the app, agent, or node name.
 * @returns the name, when it is safe.
 */
export function assertToken(name: string): string {
  if (name === '' || FORBIDDEN.test(name) || name.includes('.')) {
    throw new Error(`${JSON.stringify(name)} is not a safe subject token`)
  }
  return name
}

/** The subject builder for one project. */
export class Subjects {
  readonly app: string

  constructor(app: string) {
    this.app = assertToken(app)
  }

  /** The base every subject starts with. */
  get base(): string {
    return `kab.${this.app}`
  }

  /** A chat message addressed to one workspace (`all`, `auto`, or a pod). */
  message(target: string): string {
    return `${this.base}.message.${assertToken(target)}`
  }

  /** Every chat message, for a pod that needs to see traffic it did not receive. */
  get allMessages(): string {
    return `${this.base}.message.*`
  }

  /** One agent's task records and acks. */
  task(agent: string): string {
    return `${this.base}.task.${assertToken(agent)}`
  }

  /** Every agent's task records. */
  get allTasks(): string {
    return `${this.base}.task.*`
  }

  /** One agent's transcript events. */
  event(agent: string): string {
    return `${this.base}.event.${assertToken(agent)}`
  }

  /** Every agent's transcript events. */
  get allEvents(): string {
    return `${this.base}.event.*`
  }

  /** One pod's presence. */
  presence(node: string): string {
    return `${this.base}.presence.${assertToken(node)}`
  }

  /** Every pod's presence. */
  get allPresence(): string {
    return `${this.base}.presence.*`
  }

  /** Announcements: boot, reconnection, roll call. */
  get announce(): string {
    return `${this.base}.announce`
  }

  /** KV bucket names. */
  get presenceBucket(): string {
    return `kab_${this.app}_presence`
  }

  get projectBucket(): string {
    return `kab_${this.app}_project`
  }

  /** Per-pod bucket, holding that pod's tasks and its transcripts. */
  nodeBucket(node: string): string {
    return `kab_${this.app}_node_${assertToken(node)}`
  }
}

/**
 * The plan for one `all` message: a total order of recipients (SPEC §5.4).
 *
 * A broadcast has to run somewhere, and running it everywhere at once would give
 * the project N concurrent turns on the same prompt. The order is a
 * hierarchy — `manager` first, then the pool in the chart's order — and a pod
 * handles the message only when it is the first reachable member of that order.
 * The order is carried on the wire (the sender includes it) so a pod cannot
 * disagree with another about who is first.
 * @param manager - whether the manager is in the order.
 * @param agents - the pool, in order.
 * @returns the ordered recipients.
 */
export function allRecipients(manager: boolean, agents: readonly string[]): string[] {
  return [...(manager ? [MANAGER_NODE] : []), ...agents]
}

/**
 * The rank of one recipient in an `all` order.
 *
 * A fixed-width, human-readable string so a recipient can compare its own rank
 * with the rank on the wire without trusting an index it did not compute.
 * @param order - the ordered recipients.
 * @param node - the recipient.
 * @returns the rank, or undefined when the node is not in the order.
 */
export function rankOf(order: readonly string[], node: string): string | undefined {
  const index = order.indexOf(node)
  if (index === -1) return undefined
  return `${String(index).padStart(4, '0')}:${node}`
}

/**
 * Whether a rank is the first in the order.
 * @param rank - a rank string, or empty.
 * @returns true for the first member.
 */
export function isFirstRank(rank: string): boolean {
  return /^0000:/.test(rank)
}
