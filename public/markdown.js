/**
 * A small, safe Markdown renderer for assistant output (SPEC §8.1, §5.4).
 *
 * The rule this file exists to keep is the **verbatim relay**: agent output is
 * never summarised, paraphrased, prefixed, or annotated. That rules out a
 * "smart" renderer that rewrites what it does not understand, and it rules out
 * `innerHTML` for anything an agent said. So:
 *
 * 1. **Every text node is created with `textContent`.** There is no path in this
 *    file that assigns untrusted text to `innerHTML`, and no path that builds a
 *    tag name from input. A test greps for both.
 * 2. **Only a fixed vocabulary is recognised** — headings, lists (ordered,
 *    unordered, and tasks), fenced and indented code, block quotes, tables,
 *    horizontal rules, paragraphs, and inline code/emphasis/links. Anything
 *    else is text, verbatim, which is what "unsupported Markdown" should look
 *    like.
 * 3. **Links are only rendered as links when the scheme is safe.** `javascript:`
 *    and `data:` are rendered as text, because a link an agent wrote must not
 *    be able to run in the manager's origin.
 *
 * The parser is a pure function from a string to a token tree so it can be
 * tested without a DOM, and the renderer walks that tree. Nothing here reads or
 * writes a global.
 * @module kab/markdown
 */
(function (global) {
  'use strict'

  /** Fenced-code languages we label; anything else still renders as code. */
  var KNOWN_LANGUAGES = ['bash', 'console', 'css', 'diff', 'go', 'html', 'javascript', 'js', 'json',
    'jsx', 'markdown', 'md', 'python', 'py', 'rust', 'sh', 'shell', 'sql', 'text', 'toml', 'ts',
    'tsx', 'typescript', 'xml', 'yaml', 'yml']

  /** A heading at most this deep; `######` is the last level Markdown defines. */
  var MAX_HEADING = 6

  /** Split a block of lines into fenced code and non-code runs. */
  function splitFences(lines) {
    var blocks = []
    var buffer = []
    for (var index = 0; index < lines.length; index += 1) {
      var line = lines[index]
      var fence = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/.exec(line)
      if (fence === null) {
        buffer.push(line)
        continue
      }
      if (buffer.length > 0) {
        blocks.push({ type: 'lines', lines: buffer })
        buffer = []
      }
      var marker = fence[1]
      var info = fence[2] || ''
      var body = []
      var closed = false
      for (index += 1; index < lines.length; index += 1) {
        var candidate = lines[index]
        // A closing fence is the same character, at least as long, and alone on
        // its line. An unclosed fence runs to the end: truncating the agent's
        // last block would be editing its output.
        if (new RegExp('^ {0,3}' + (marker[0] === '`' ? '`' : '~') + '{' + marker.length + ',}\\s*$').test(candidate)) {
          closed = true
          break
        }
        body.push(candidate)
      }
      blocks.push({
        type: 'code',
        language: info === '' ? '' : info.toLowerCase(),
        // A closed fence's body ends at the newline before the closing marker,
        // so joining is exact. An unclosed fence runs to the end of the input,
        // where the trailing newline *is* part of what the agent wrote.
        text: body.join('\n'),
        closed: closed
      })
    }
    if (buffer.length > 0) blocks.push({ type: 'lines', lines: buffer })
    return blocks
  }

  /** True for a line that starts a new block, so a paragraph can end. */
  function startsBlock(line) {
    if (/^\s*$/.test(line)) return true
    if (/^ {0,3}#{1,6}\s/.test(line)) return true
    if (/^ {0,3}([-*+]|\d{1,9}[.)])\s/.test(line)) return true
    if (/^ {0,3}>/.test(line)) return true
    if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) return true
    if (/^ {4,}\S/.test(line)) return true
    if (/^\s*\|.*\|\s*$/.test(line)) return true
    return false
  }

  /** Parse the table aligned under one header, or undefined when it is not one. */
  function parseTable(lines, start) {
    var header = lines[start]
    var divider = lines[start + 1]
    if (divider === undefined) return undefined
    if (!/^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(divider)) return undefined
    var cells = function (line) {
      var trimmed = line.trim()
      if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
      if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
      return trimmed.split('|').map(function (cell) { return cell.trim() })
    }
    var head = cells(header)
    var rows = []
    var index = start + 2
    for (; index < lines.length; index += 1) {
      if (!/^\s*\|.*\|\s*$/.test(lines[index])) break
      rows.push(cells(lines[index]))
    }
    return { table: { head: head, rows: rows }, next: index }
  }

  /** Parse a run of non-fenced lines into block tokens. */
  function parseBlocks(lines) {
    var blocks = []
    var index = 0
    while (index < lines.length) {
      var line = lines[index]
      if (/^\s*$/.test(line)) {
        index += 1
        continue
      }
      var heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
      if (heading !== null) {
        blocks.push({ type: 'heading', level: Math.min(MAX_HEADING, heading[1].length), text: heading[2] })
        index += 1
        continue
      }
      if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        blocks.push({ type: 'hr' })
        index += 1
        continue
      }
      var table = parseTable(lines, index)
      if (table !== undefined) {
        blocks.push({ type: 'table', head: table.table.head, rows: table.table.rows })
        index = table.next
        continue
      }
      if (/^ {0,3}>/.test(line)) {
        var quoted = []
        while (index < lines.length && (/^ {0,3}>/.test(lines[index]) || /^\s*$/.test(lines[index]))) {
          quoted.push(lines[index].replace(/^ {0,3}>\s?/, ''))
          index += 1
        }
        blocks.push({ type: 'quote', blocks: parseBlocks(quoted) })
        continue
      }
      var listMarker = /^ {0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line)
      if (listMarker !== null) {
        var ordered = /\d/.test(listMarker[1])
        var items = []
        var item = listMarker[2]
        index += 1
        while (index < lines.length) {
          var nested = /^ {0,3}([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(lines[index])
          if (nested !== null && /\d/.test(nested[1]) === ordered) {
            items.push(item)
            item = nested[2]
            index += 1
            continue
          }
          // An indented continuation belongs to the item above it; a blank line
          // followed by more content is the same item (a loose list).
          if (/^\s+\S/.test(lines[index])) {
            item += '\n' + lines[index].trim()
            index += 1
            continue
          }
          if (/^\s*$/.test(lines[index]) && index + 1 < lines.length && /^\s+\S/.test(lines[index + 1])) {
            index += 1
            continue
          }
          break
        }
        items.push(item)
        blocks.push({
          type: 'list',
          ordered: ordered,
          start: ordered ? parseInt(listMarker[1], 10) || 1 : 1,
          items: items.map(function (entry) {
            var task = /^\[([ xX])\]\s+/.exec(entry)
            if (task === null) return { text: entry, task: undefined }
            return { text: entry.slice(task[0].length), task: task[1].toLowerCase() === 'x' }
          })
        })
        continue
      }
      if (/^ {4,}\S/.test(line)) {
        var indented = []
        while (index < lines.length && (/^ {4,}/.test(lines[index]) || /^\s*$/.test(lines[index]))) {
          indented.push(lines[index].replace(/^ {4}/, ''))
          index += 1
        }
        while (indented.length > 0 && /^\s*$/.test(indented[indented.length - 1])) indented.pop()
        blocks.push({ type: 'code', language: '', text: indented.join('\n'), closed: true })
        continue
      }
      var paragraph = []
      while (index < lines.length && !startsBlock(lines[index])) {
        paragraph.push(lines[index])
        index += 1
      }
      if (paragraph.length === 0) {
        // A line that starts a block we do not support (a definition-list
        // marker, an HTML tag): render it as text rather than dropping it.
        paragraph.push(line)
        index += 1
      }
      blocks.push({ type: 'paragraph', text: paragraph.join('\n') })
    }
    return blocks
  }

  /**
   * Scan `[label](href "title")` starting at `start`.
   *
   * A URL may contain balanced parentheses — `javascript:alert(1)` is the case
   * that matters, because a regex that stops at the first `)` would leave the
   * rest of the URL as text and render a *different* string than the agent
   * wrote. One level of nesting is what CommonMark allows and what this scans.
   * @param text - the paragraph.
   * @param start - index of `[`.
   * @returns the link, or undefined when this is not one.
   */
  function scanLink(text, start) {
    var close = text.indexOf(']', start + 1)
    if (close === -1) return undefined
    if (text[close + 1] !== '(') return undefined
    var depth = 1
    var index = close + 2
    while (index < text.length) {
      var char = text[index]
      if (char === '\\') {
        index += 2
        continue
      }
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) break
      } else if (char === ' ' || char === '\n') break
      index += 1
    }
    if (index >= text.length || text[index] !== ')') return undefined
    var href = text.slice(close + 2, index)
    if (href === '') return undefined
    return {
      text: text.slice(start + 1, close),
      href: href,
      title: undefined,
      end: index + 1
    }
  }

  /**
   * Split a paragraph's inline text into tokens.
   *
   * The scanner is deliberately simple and never recursive beyond one level of
   * emphasis, which keeps a pathological input from becoming quadratic. Every
   * token carries its literal text; the renderer decides how much of it to style
   * and never adds a character of its own.
   * @param text - paragraph text, newlines preserved.
   * @returns inline tokens.
   */
  function parseInline(text) {
    var tokens = []
    var buffer = ''
    var index = 0
    function flush() {
      if (buffer !== '') {
        tokens.push({ type: 'text', text: buffer })
        buffer = ''
      }
    }
    while (index < text.length) {
      var char = text[index]
      if (char === '`') {
        var run = 1
        while (text[index + run] === '`') run += 1
        var fence = '`'.repeat(run)
        var close = text.indexOf(fence, index + run)
        if (close !== -1) {
          flush()
          tokens.push({ type: 'code', text: text.slice(index + run, close) })
          index = close + run
          continue
        }
        buffer += fence
        index += run
        continue
      }
      if (char === '[') {
        var label = scanLink(text, index)
        if (label !== undefined) {
          flush()
          tokens.push({ type: 'link', text: label.text, href: label.href, title: label.title })
          index = label.end
          continue
        }
      }
      if (char === '<') {
        // An autolink, or a bare URL in angle brackets. An HTML tag is *not*
        // recognised: it stays text, because rendering it would run a document
        // an agent wrote inside the manager's origin.
        var auto = /^<((?:https?:\/\/|mailto:)[^>\s]+)>/.exec(text.slice(index))
        if (auto !== null) {
          flush()
          tokens.push({ type: 'link', text: auto[1], href: auto[1], title: undefined })
          index += auto[0].length
          continue
        }
      }
      if (char === '*' || char === '_') {
        var strong = text.startsWith(char + char, index)
        var marker = strong ? char + char : char
        var after = index + marker.length
        if (after < text.length && text[after] !== ' ' && text[after] !== char) {
          var end = text.indexOf(marker, after)
          while (end !== -1 && (text[end + marker.length] === char || text[end - 1] === ' ')) {
            end = text.indexOf(marker, end + marker.length)
          }
          if (end !== -1 && end > after) {
            flush()
            tokens.push({
              type: strong ? 'strong' : 'em',
              children: parseInline(text.slice(after, end))
            })
            index = end + marker.length
            continue
          }
        }
      }
      if (char === '~' && text.startsWith('~~', index)) {
        var strikeEnd = text.indexOf('~~', index + 2)
        if (strikeEnd !== -1 && strikeEnd > index + 2) {
          flush()
          tokens.push({ type: 'del', children: parseInline(text.slice(index + 2, strikeEnd)) })
          index = strikeEnd + 2
          continue
        }
      }
      buffer += char
      index += 1
    }
    flush()
    return tokens
  }

  /** Attach inline tokens to every block that has text. */
  function withInline(blocks) {
    return blocks.map(function (block) {
      if (block.type === 'paragraph' || block.type === 'heading') {
        return { type: block.type, level: block.level, text: block.text, inline: parseInline(block.text) }
      }
      if (block.type === 'quote') return { type: 'quote', blocks: withInline(block.blocks) }
      if (block.type === 'list') {
        return {
          type: 'list',
          ordered: block.ordered,
          start: block.start,
          items: block.items.map(function (item) {
            return { text: item.text, task: item.task, inline: parseInline(item.text) }
          })
        }
      }
      if (block.type === 'table') {
        return {
          type: 'table',
          head: block.head.map(parseInline),
          rows: block.rows.map(function (row) { return row.map(parseInline) })
        }
      }
      return block
    })
  }

  /**
   * Parse a Markdown document into block tokens.
   * @param source - the agent's text, exactly as received.
   * @returns block tokens; a parse can never throw.
   */
  function parse(source) {
    if (typeof source !== 'string' || source === '') return []
    try {
      var blocks = []
      var chunks = splitFences(source.replace(/\r\n?/g, '\n').split('\n'))
      for (var index = 0; index < chunks.length; index += 1) {
        var chunk = chunks[index]
        if (chunk.type === 'code') blocks.push(chunk)
        else blocks = blocks.concat(parseBlocks(chunk.lines))
      }
      return withInline(blocks)
    } catch (error) {
      // A renderer that throws loses the agent's output, which is the one thing
      // it must never do. Fall back to the literal text.
      return [{ type: 'paragraph', text: String(source), inline: [{ type: 'text', text: String(source) }] }]
    }
  }

  /** Schemes a link may use. Everything else is rendered as text. */
  var SAFE_SCHEMES = ['http:', 'https:', 'mailto:']

  /**
   * Whether a URL may become an `href`.
   * @param href - the URL an agent wrote.
   * @returns true for http, https, mailto, and relative URLs.
   */
  function isSafeHref(href) {
    if (typeof href !== 'string' || href === '') return false
    // Browsers ignore leading control characters and whitespace, and a
    // `java\nscript:` URL is a classic bypass; strip them before deciding.
    var cleaned = href.replace(/[\u0000-\u0020]/g, '').toLowerCase()
    if (cleaned === '') return false
    var scheme = /^([a-z][a-z0-9+.-]*):/.exec(cleaned)
    if (scheme === null) return true
    return SAFE_SCHEMES.indexOf(scheme[1] + ':') !== -1
  }

  /** Render inline tokens into `parent`, every node built with the DOM API. */
  function renderInline(doc, parent, tokens) {
    for (var index = 0; index < tokens.length; index += 1) {
      var token = tokens[index]
      if (token.type === 'text') {
        parent.appendChild(doc.createTextNode(token.text))
      } else if (token.type === 'code') {
        var code = doc.createElement('code')
        code.className = 'md-code'
        code.textContent = token.text
        parent.appendChild(code)
      } else if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
        var element = doc.createElement(token.type === 'strong' ? 'strong' : token.type === 'em' ? 'em' : 'del')
        renderInline(doc, element, token.children)
        parent.appendChild(element)
      } else if (token.type === 'link') {
        if (!isSafeHref(token.href)) {
          // Not a link: the literal Markdown, so the reader sees what the agent
          // wrote instead of a silently dead or dangerous anchor.
          var literal = doc.createElement('code')
          literal.className = 'md-code'
          literal.textContent = '[' + token.text + '](' + token.href + ')'
          parent.appendChild(literal)
          continue
        }
        var anchor = doc.createElement('a')
        anchor.setAttribute('href', token.href)
        if (token.title !== undefined) anchor.setAttribute('title', token.title)
        // An agent's link leaves this origin; it must not carry a handle back.
        anchor.setAttribute('rel', 'noopener noreferrer')
        anchor.setAttribute('target', '_blank')
        renderInline(doc, anchor, [{ type: 'text', text: token.text }])
        parent.appendChild(anchor)
      } else {
        parent.appendChild(doc.createTextNode(String(token.text || '')))
      }
    }
  }

  /** Copy-to-clipboard button for one code block. */
  function copyButton(doc, text) {
    var button = doc.createElement('button')
    button.type = 'button'
    button.className = 'md-copy'
    button.textContent = 'Copy'
    button.setAttribute('aria-label', 'Copy this code block')
    button.addEventListener('click', function () {
      var done = function (ok) {
        button.textContent = ok ? 'Copied' : 'Copy failed'
        button.classList.toggle('is-copied', ok)
        global.setTimeout(function () {
          button.textContent = 'Copy'
          button.classList.remove('is-copied')
        }, 1200)
      }
      if (global.navigator !== undefined && global.navigator.clipboard !== undefined
        && typeof global.navigator.clipboard.writeText === 'function') {
        global.navigator.clipboard.writeText(text).then(function () { done(true) }, function () { done(false) })
        return
      }
      done(false)
    })
    return button
  }

  /** Render one code block: a labelled, scrollable `<pre>` with a copy button. */
  function renderCode(doc, block) {
    var figure = doc.createElement('figure')
    figure.className = 'md-codeblock'
    var bar = doc.createElement('div')
    bar.className = 'md-codebar'
    var label = doc.createElement('span')
    label.className = 'md-lang'
    label.textContent = block.language === '' ? 'code' : block.language
    bar.appendChild(label)
    bar.appendChild(copyButton(doc, block.text))
    var pre = doc.createElement('pre')
    var code = doc.createElement('code')
    if (block.language !== '') code.className = 'language-' + (KNOWN_LANGUAGES.indexOf(block.language) === -1 ? 'text' : block.language)
    code.textContent = block.text
    pre.appendChild(code)
    figure.appendChild(bar)
    figure.appendChild(pre)
    if (block.closed === false) {
      var note = doc.createElement('figcaption')
      note.className = 'md-unclosed'
      note.textContent = 'the fence was not closed'
      figure.appendChild(note)
    }
    return figure
  }

  /**
   * Render block tokens into `root`.
   * @param {Document} doc - the document to create nodes in.
   * @param {Node} root - the element to fill; its children are replaced.
   * @param {Array} blocks - tokens from {@link parse}.
   */
  function render(doc, root, blocks) {
    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index]
      if (block.type === 'heading') {
        var heading = doc.createElement('h' + Math.min(MAX_HEADING, Math.max(1, block.level || 1)))
        heading.className = 'md-heading'
        renderInline(doc, heading, block.inline)
        root.appendChild(heading)
      } else if (block.type === 'paragraph') {
        var paragraph = doc.createElement('p')
        paragraph.className = 'md-p'
        renderInline(doc, paragraph, block.inline)
        root.appendChild(paragraph)
      } else if (block.type === 'code') {
        root.appendChild(renderCode(doc, block))
      } else if (block.type === 'list') {
        var list = doc.createElement(block.ordered ? 'ol' : 'ul')
        list.className = 'md-list'
        if (block.ordered && block.start !== 1) list.setAttribute('start', String(block.start))
        for (var itemIndex = 0; itemIndex < block.items.length; itemIndex += 1) {
          var item = block.items[itemIndex]
          var li = doc.createElement('li')
          if (item.task !== undefined) {
            li.className = 'md-task'
            var box = doc.createElement('input')
            box.type = 'checkbox'
            box.checked = item.task === true
            box.disabled = true
            li.appendChild(box)
          }
          renderInline(doc, li, item.inline)
          list.appendChild(li)
        }
        root.appendChild(list)
      } else if (block.type === 'quote') {
        var quote = doc.createElement('blockquote')
        quote.className = 'md-quote'
        render(doc, quote, block.blocks)
        root.appendChild(quote)
      } else if (block.type === 'hr') {
        root.appendChild(doc.createElement('hr'))
      } else if (block.type === 'table') {
        var table = doc.createElement('table')
        table.className = 'md-table'
        var thead = doc.createElement('thead')
        var headRow = doc.createElement('tr')
        for (var headIndex = 0; headIndex < block.head.length; headIndex += 1) {
          var th = doc.createElement('th')
          renderInline(doc, th, block.head[headIndex])
          headRow.appendChild(th)
        }
        thead.appendChild(headRow)
        table.appendChild(thead)
        var tbody = doc.createElement('tbody')
        for (var rowIndex = 0; rowIndex < block.rows.length; rowIndex += 1) {
          var tr = doc.createElement('tr')
          for (var cellIndex = 0; cellIndex < block.rows[rowIndex].length; cellIndex += 1) {
            var td = doc.createElement('td')
            renderInline(doc, td, block.rows[rowIndex][cellIndex])
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        }
        table.appendChild(tbody)
        root.appendChild(table)
      } else {
        root.appendChild(doc.createTextNode(String(block.text || '')))
      }
    }
  }

  /** Plain text of a token tree, for tests and for the message list. */
  function toText(blocks) {
    var out = []
    for (var index = 0; index < blocks.length; index += 1) {
      var block = blocks[index]
      if (block.type === 'code') out.push(block.text)
      else if (block.type === 'heading' || block.type === 'paragraph') out.push(inlineText(block.inline))
      else if (block.type === 'list') {
        for (var itemIndex = 0; itemIndex < block.items.length; itemIndex += 1) {
          out.push(inlineText(block.items[itemIndex].inline))
        }
      } else if (block.type === 'quote') out.push(toText(block.blocks))
    }
    return out.join('\n')
  }

  /** Plain text of inline tokens. */
  function inlineText(tokens) {
    var out = ''
    for (var index = 0; index < tokens.length; index += 1) {
      var token = tokens[index]
      if (token.type === 'strong' || token.type === 'em' || token.type === 'del') out += inlineText(token.children)
      else if (token.type === 'link') out += token.text
      else out += token.text === undefined ? '' : token.text
    }
    return out
  }

  global.KabMarkdown = {
    parse: parse,
    render: render,
    toText: toText,
    parseInline: parseInline,
    isSafeHref: isSafeHref,
    KNOWN_LANGUAGES: KNOWN_LANGUAGES
  }
})(typeof globalThis === 'undefined' ? this : globalThis)
