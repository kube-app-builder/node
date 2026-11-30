/* The launcher and the split view, injected into the application page.
 *
 * The product's shape, restored from v1: the application owns the origin root and
 * is not otherwise touched. This script adds one quiet control on the right edge
 * — a plus that becomes a chevron once the panel is open — and, when the panel
 * opens, gives up part of the viewport: the page narrows and the builder panel
 * takes the space. It is a real split, not an overlay, so the app reflows into
 * what it is given and both halves stay usable.
 *
 * Everything the panel itself draws lives in `/_builder/` (its own document,
 * framed here): the tabs, the conversation, the editor, the status pane. This file
 * only owns the geometry, the launcher, and the state that has to survive a
 * reload. That split is also why the panel looks like the harness: it is a
 * document we control, styled with the harness's own design tokens, rather than
 * markup re-created inside a shadow root on somebody else's page.
 *
 * Geometry is written through CSSOM (`element.style.setProperty`) rather than a
 * `<style>` element or a `style=` attribute, because a strict `style-src` on the
 * application's own CSP must not be able to break the split (CSSOM writes are
 * not blocked by CSP). The launcher's stylesheet is a constructed stylesheet for
 * the same reason, with a `<style>` fallback for older engines.
 */
(() => {
  'use strict'

  const KEY = 'kab.chrome.v1'
  const MARK = 'data-kab-chrome-root'
  if (document.querySelector(`[${MARK}]`)) return

  const appId = document.currentScript?.dataset?.dshApp ?? document.currentScript?.dataset?.kabApp ?? ''
  const version = document.currentScript?.dataset?.kabVersion ?? ''
  const hostKey = `${KEY}:${location.host}`
  const MIN_PX = 320
  const MAX_FRACTION = 0.7
  const STORE = 'kab.chrome.v1'

  /** Clamp a width in percent of the viewport so the panel is never unusable. */
  const clampWidth = (percent) => {
    const width = window.innerWidth
    const pixels = Math.min(Math.max((percent / 100) * width, MIN_PX), Math.max(MIN_PX, width * MAX_FRACTION))
    return (pixels / width) * 100
  }

  const DEFAULTS = { open: false, width: 42 }
  const read = () => {
    try {
      const parsed = JSON.parse(localStorage.getItem(hostKey) ?? 'null') ?? {}
      return {
        open: parsed.open === true,
        width: clampWidth(Number.isFinite(parsed.width) ? parsed.width : DEFAULTS.width),
      }
    } catch {
      return { ...DEFAULTS }
    }
  }
  let state = read()
  const save = () => {
    try {
      localStorage.setItem(hostKey, JSON.stringify(state))
    } catch {
      /* a locked-down browser keeps working for this view */
    }
  }

  /* The launcher's own stylesheet. The palette is the panel's, so the two
   * elements read as one product: neutral-bluish surfaces, the harness blue for
   * focus, and the same state colours the status page uses.
   *
   * The launcher's icon is a sparkle, not a plus: a plus on the right edge reads
   * as "add something here", and this control opens the panel. The sparkle is
   * also the panel's own mark, so the two halves share one idea. */
  const CSS = `
:host{all:initial}
*,*::before,*::after{box-sizing:border-box}
.shell{
  --bg:rgb(255,255,255);--layer:rgb(255,255,255);--hover:rgba(0,0,0,.05);
  --fg:rgb(15,17,21);--dim:rgb(101,103,107);--border:rgba(0,0,0,.12);
  --accent:rgb(65,118,230);--ok:rgb(34,197,94);--bad:rgb(236,19,19);
  --shadow:0 10px 34px rgba(15,18,25,.16);
  font:13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
@media (prefers-color-scheme:dark){.shell{
  --bg:rgb(21,21,23);--layer:rgb(33,33,35);--hover:rgba(255,255,255,.07);
  --fg:rgb(250,250,250);--dim:rgb(162,164,166);--border:rgba(255,255,255,.12);
  --accent:rgb(122,170,255);--ok:rgb(78,209,126);--bad:rgb(255,143,122);
  --shadow:0 10px 34px rgba(0,0,0,.5);
}}
button{font:inherit;color:inherit;background:none;border:0;padding:0}
.launcher{
  position:fixed;inset:50% 0 auto auto;transform:translateY(-50%);
  width:34px;height:54px;display:flex;align-items:center;justify-content:center;
  padding:0;cursor:pointer;color:var(--dim);
  border:1px solid var(--border);border-right:0;border-radius:10px 0 0 10px;
  background:var(--layer);box-shadow:var(--shadow);
  z-index:2147483000;transition:width .16s ease,color .16s ease;
}
.launcher:hover,.launcher:focus-visible{width:40px;color:var(--fg);outline:none;box-shadow:0 0 0 2px var(--accent),var(--shadow)}
/* Open, the panel is the control: its own close button is at hand, and a tab
   floating on the seam would sit on top of both halves. */
.launcher[aria-expanded=true]{display:none}
.launcher svg{width:17px;height:17px;transition:transform .18s ease}
/* The launcher hides once the panel is open, so there is no second state to
   draw: rotating a sparkle would only make it look like a different icon. */
.launcher svg{transform-origin:center}
.launcher[aria-expanded=true]{color:var(--fg)}
.dot{position:absolute;top:7px;left:8px;width:6px;height:6px;border-radius:50%;background:var(--dim);opacity:.45}
.launcher[data-status=idle] .dot,.launcher[data-status=working] .dot{background:var(--ok);opacity:1}
.launcher[data-status=unreachable] .dot{background:var(--bad);opacity:1}
.launcher[data-status=working] .dot{animation:kab-pulse 1.5s ease-in-out infinite}
@keyframes kab-pulse{50%{opacity:.3}}
.dock{
  position:fixed;inset:0 0 0 auto;z-index:2147483001;
  display:flex;flex-direction:column;background:var(--bg);
  border-left:1px solid var(--border);box-shadow:var(--shadow);
  transform:translateX(101%);transition:transform .18s ease;
}
.dock[data-open=true]{transform:translateX(0)}
.dock[hidden]{display:none}
.handle{position:absolute;inset:0 auto 0 -5px;width:9px;cursor:col-resize;touch-action:none;z-index:2}
.handle:hover,.handle:focus-visible{outline:none;background:linear-gradient(to right,transparent 3px,var(--accent) 3px,var(--accent) 5px,transparent 5px)}
.panel{flex:1;min-height:0;border:0;display:block;width:100%;height:100%;background:var(--bg)}
/* Below 768px the panel is the whole viewport: there is no split to drag, so the
   separator goes, and the dock takes the screen edge to edge. The launcher
   STAYS: it is the only way to open the panel, and hiding it left a phone with
   an application and no door to the builder at all. It loses its seam look
   instead — an edge tab belongs on a split, not on a full-screen sheet — and
   becomes a floating control above the page's own corner. */
@media (max-width:767px){
  .dock{width:100vw !important;border-left:0}
  .handle{display:none}
  .launcher{
    inset:auto 12px calc(12px + env(safe-area-inset-bottom)) auto;
    transform:none;width:44px;height:44px;
    border:1px solid var(--border);border-right:1px solid var(--border);
    border-radius:50%;box-shadow:var(--shadow);
  }
  .launcher:hover,.launcher:focus-visible{
    width:44px;
    box-shadow:0 0 0 2px var(--accent),var(--shadow);
  }
  /* A 44px target is the touch minimum (WCAG 2.5.5 / Apple HIG); the status dot
     moves with it so it still reads as a corner badge. */
  .dot{top:9px;left:30px}
}
@media (prefers-reduced-motion:reduce){
  .dock,.launcher,.launcher svg{transition:none}
  .dot{animation:none}
}
`

  const hostElement = document.createElement('div')
  hostElement.setAttribute(MARK, '')
  hostElement.style.cssText = 'position:fixed;width:0;height:0;z-index:2147483000'
  const shadow = hostElement.attachShadow({ mode: 'open' })
  try {
    // Constructed stylesheets are not subject to the page's `style-src`.
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(CSS)
    shadow.adoptedStyleSheets = [sheet]
  } catch {
    const style = document.createElement('style')
    style.textContent = CSS
    shadow.append(style)
  }
  const shell = document.createElement('div')
  shell.className = 'shell'
  shadow.append(shell)

  // ---- the launcher: one quiet plus on the right edge.
  const launcher = document.createElement('button')
  launcher.className = 'launcher'
  launcher.type = 'button'
  launcher.title = 'Builder panel (Ctrl+.)'
  launcher.setAttribute('aria-expanded', 'false')
  launcher.setAttribute('aria-controls', 'kab-dock')
  launcher.setAttribute('aria-label', 'Open the builder panel')
  launcher.innerHTML = '<span class="dot"></span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 4.6a4 4 0 0 0 2.5 2.5L21 12l-4.6 1.9a4 4 0 0 0-2.5 2.5L12 21l-1.9-4.6a4 4 0 0 0-2.5-2.5L3 12l4.6-1.9a4 4 0 0 0 2.5-2.5z"/><path d="M19 3v2M20 4h-2"/></svg>'
  shell.append(launcher)

  // ---- the dock: the panel, in the space the app gives up.
  const dock = document.createElement('section')
  dock.className = 'dock'
  dock.id = 'kab-dock'
  dock.setAttribute('role', 'region')
  dock.setAttribute('aria-label', 'Builder panel')
  dock.dataset.open = 'false'
  dock.hidden = true
  const handle = document.createElement('div')
  handle.className = 'handle'
  handle.tabIndex = 0
  handle.setAttribute('role', 'separator')
  handle.setAttribute('aria-orientation', 'vertical')
  handle.setAttribute('aria-label', 'Resize the builder panel')
  dock.append(handle)
  const frame = document.createElement('iframe')
  frame.className = 'panel'
  frame.title = 'Builder panel'
  frame.setAttribute('allow', 'clipboard-read; clipboard-write')
  dock.append(frame)
  shell.append(dock)

  /**
   * The split: the page narrows, the dock takes the space.
   *
   * The application owned `documentElement`'s inline style before this script
   * existed, so the property is remembered once and restored on close rather
   * than replaced with something the app did not write.
   */
  let split = null
  const splitNodes = () => [document.documentElement, document.body].filter(Boolean)
  const setSplit = (width) => {
    const [root, page] = splitNodes()
    split ??= [root.getAttribute('style'), page?.getAttribute('style')]
    root.style.setProperty('width', `calc(100% - ${width}vw)`, 'important')
    root.style.setProperty('overflow-x', 'clip', 'important')
    page?.style.setProperty('overflow-x', 'clip', 'important')
  }
  const splitOff = () => {
    if (split === null) return
    splitNodes().forEach((node, index) => {
      if (split[index] === null) node.removeAttribute('style')
      else node.setAttribute('style', split[index])
    })
    split = null
  }

  const panelUrl = () => {
    const query = new URLSearchParams({ dock: '1' })
    if (appId !== '') query.set('app', appId)
    if (version !== '') query.set('v', version)
    return `/_builder/?${query.toString()}`
  }

  /** Ask the pool, so the dot says whether an agent is busy or down. */
  const refreshStatus = async () => {
    try {
      const response = await fetch('/_builder/api/status', { headers: { accept: 'application/json' }, credentials: 'same-origin' })
      if (!response.ok) return
      const status = await response.json()
      const statuses = status?.pool?.statuses ?? {}
      const busy = (statuses.working ?? 0) > 0
      const down = (statuses.unreachable ?? 0) > 0
      launcher.dataset.status = busy ? 'working' : down ? 'unreachable' : 'idle'
    } catch {
      /* a page whose API is unreachable still gets a launcher */
    }
  }

  const applyWidth = () => {
    if (!state.open) return
    if (window.innerWidth < 768) {
      dock.style.width = '100vw'
      splitOff()
      return
    }
    const width = Math.round(clampWidth(state.width) * 100) / 100
    state = { ...state, width }
    dock.style.width = `${width}vw`
    setSplit(width)
    handle.setAttribute('aria-valuenow', String(Math.round(width)))
  }

  const open = () => {
    if (state.open) return
    state = { ...state, open: true }
    save()
    dock.hidden = false
    if (frame.getAttribute('src') === null) frame.setAttribute('src', panelUrl())
    applyWidth()
    launcher.setAttribute('aria-expanded', 'true')
    launcher.setAttribute('aria-label', 'Close the builder panel')
    requestAnimationFrame(() => { dock.dataset.open = 'true' })
    void refreshStatus()
  }

  const close = () => {
    if (!state.open) return
    state = { ...state, open: false }
    save()
    dock.dataset.open = 'false'
    launcher.setAttribute('aria-expanded', 'false')
    launcher.setAttribute('aria-label', 'Open the builder panel')
    const teardown = () => {
      if (state.open) return
      dock.hidden = true
      splitOff()
      // Dropping the frame releases its stream and its iframes' sockets.
      frame.removeAttribute('src')
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) teardown()
    else setTimeout(teardown, 190)
  }

  const toggle = () => { if (state.open) close(); else open() }

  launcher.addEventListener('click', toggle)

  // The panel's own ✕ posts here; same-origin only.
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return
    if (event.data?.type === 'kab:close') close()
  })

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === '.') {
      event.preventDefault()
      toggle()
    }
  })
  dock.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      close()
      launcher.focus()
    }
  })

  // ---- drag: the handle resizes the split in the same frame.
  let dragging = false
  handle.addEventListener('pointerdown', (event) => {
    dragging = true
    handle.setPointerCapture(event.pointerId)
    event.preventDefault()
  })
  handle.addEventListener('pointermove', (event) => {
    if (!dragging) return
    state = { ...state, width: clampWidth(((window.innerWidth - event.clientX) / window.innerWidth) * 100) }
    applyWidth()
  })
  handle.addEventListener('pointerup', (event) => {
    dragging = false
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
    save()
  })
  handle.addEventListener('dblclick', () => {
    state = { ...state, width: DEFAULTS.width }
    applyWidth()
    save()
  })
  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home') return
    event.preventDefault()
    const step = 2
    if (event.key === 'Home') state = { ...state, width: DEFAULTS.width }
    else state = { ...state, width: clampWidth(state.width + (event.key === 'ArrowLeft' ? step : -step)) }
    applyWidth()
    save()
  })
  window.addEventListener('resize', applyWidth)

  document.documentElement.append(hostElement)
  if (state.open) {
    dock.hidden = false
    dock.dataset.open = 'true'
    launcher.setAttribute('aria-expanded', 'true')
    launcher.setAttribute('aria-label', 'Close the builder panel')
    frame.setAttribute('src', panelUrl())
    applyWidth()
  }
  void refreshStatus()
  setInterval(() => { if (!state.open) void refreshStatus() }, 15000)

  window.__KAB_CHROME__ = { open, close, toggle, app: appId, stored: STORE }
})();
