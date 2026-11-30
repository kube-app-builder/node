/**
 * The launcher injection (SPEC §8.1).
 *
 * The application owns its origin, and the gateway adds exactly one thing to a
 * document: a script tag that draws the sparkle launcher and frames the builder
 * panel. It is a pure string function so it can be tested without a socket, and
 * it is idempotent: a document that already carries a marker gets no second tag.
 * @module @kab/node/gateway/launcher
 */

/** Attribute that marks the injected tag, so a second injection is detectable. */
export const INJECT_ATTRIBUTE = 'data-kab-launcher'

/** How many markers a document carries. */
export function countInjectionMarkers(html: string): number {
  return html.match(new RegExp(INJECT_ATTRIBUTE, 'g'))?.length ?? 0
}

/** Whether a document already carries the launcher. */
export function hasInjectionMarker(html: string): boolean {
  return html.includes(INJECT_ATTRIBUTE)
}

/**
 * The script tag for one document.
 * @param app - the project name, exposed to the launcher.
 * @param version - content version of `chrome.js`, so a CDN cannot pin a stale one.
 * @returns the tag.
 */
export function injectTag(app = '', version?: string): string {
  const query = version === undefined ? '' : `?v=${encodeURIComponent(version)}`
  const attributes = [
    INJECT_ATTRIBUTE,
    ...(app === '' ? [] : [`data-kab-app="${app.replaceAll('"', '&quot;')}"`]),
  ].join(' ')
  return `<script src="/_builder/chrome.js${query}" ${attributes} defer></script>`
}

/**
 * Append the launcher to a document, before `</body>` when there is one.
 * @param html - the upstream document.
 * @param app - the project name.
 * @param version - content version of `chrome.js`.
 * @returns the document with the tag, unchanged when one is already present.
 */
export function injectChrome(html: string, app = '', version?: string): string {
  if (hasInjectionMarker(html)) return html
  const tag = injectTag(app, version)
  const closeBody = /<\/body\s*>/i.exec(html)
  if (closeBody !== null) return `${html.slice(0, closeBody.index)}${tag}${html.slice(closeBody.index)}`
  const closeHtml = /<\/html\s*>/i.exec(html)
  if (closeHtml !== null) return `${html.slice(0, closeHtml.index)}${tag}${html.slice(closeHtml.index)}`
  return `${html}${tag}`
}
