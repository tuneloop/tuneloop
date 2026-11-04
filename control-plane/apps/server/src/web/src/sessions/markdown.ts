/**
 * Escaping and Markdown for the transcript, ported from tuneloop-enterprise's
 * `client/core.ts` (`esc`, `renderMd`) so a message renders the same in both.
 *
 * `renderMd` is escape-first by construction: code is pulled out to
 * placeholders, everything else is HTML-escaped -- so no raw HTML from a
 * transcript is ever rendered -- and then a small set of block and inline
 * rules is applied. Links are limited to http(s), relative and anchor hrefs.
 */
export function esc(s: unknown): string {
  return String(s == null ? '' : s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
  )
}

export function renderMd(src: string): string {
  let text = String(src == null ? '' : src)
  const codes: string[] = []
  const inls: string[] = []
  // A private-use sentinel around code placeholders: never in real text, and
  // it survives `esc`.
  const Z = String.fromCharCode(0xe000)
  text = text.replace(/```[ \t]*[\w+-]*\n?([\s\S]*?)```/g, (_m, code: string) => {
    codes.push('<pre class="md-code"><code>' + esc(code.replace(/\n+$/, '')) + '</code></pre>')
    return Z + 'C' + (codes.length - 1) + Z
  })
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    inls.push('<code>' + esc(code) + '</code>')
    return Z + 'I' + (inls.length - 1) + Z
  })

  const inline = (s: string): string => {
    s = esc(s)
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>')
    s = s.replace(/(^|[^*])\*([^*\s][^*]*?)\*/g, '$1<em>$2</em>')
    s = s.replace(/(^|[^_\w])_([^_\s][^_]*?)_/g, '$1<em>$2</em>')
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
    s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/|#)[^\s)]+)\)/g, (_m, label: string, href: string) => {
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + '</a>'
    })
    return s
  }
  const codeLine = new RegExp('^' + Z + 'C(\\d+)' + Z + '$')
  const restore = (s: string): string =>
    s
      .replace(new RegExp(Z + 'C(\\d+)' + Z, 'g'), (_m, i: string) => codes[Number(i)] ?? '')
      .replace(new RegExp(Z + 'I(\\d+)' + Z, 'g'), (_m, i: string) => inls[Number(i)] ?? '')

  const lines = text.split('\n')
  const out: string[] = []
  let i = 0
  const flushPara = (buf: string[]) => {
    if (buf.length) out.push('<p>' + buf.map(inline).join('<br>') + '</p>')
  }
  const at = (n: number) => lines[n] ?? ''
  while (i < lines.length) {
    const line = at(i)
    const cb = line.trim().match(codeLine)
    if (cb) {
      out.push(codes[Number(cb[1])] ?? '')
      i++
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      out.push('<div class="md-h md-h' + h[1]!.length + '">' + inline(h[2] ?? '') + '</div>')
      i++
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(at(i))) q.push(at(i++).replace(/^\s*>\s?/, ''))
      out.push('<blockquote>' + q.map(inline).join('<br>') + '</blockquote>')
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(at(i)))
        ul.push('<li>' + inline(at(i++).replace(/^\s*[-*+]\s+/, '')) + '</li>')
      out.push('<ul>' + ul.join('') + '</ul>')
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(at(i)))
        ol.push('<li>' + inline(at(i++).replace(/^\s*\d+\.\s+/, '')) + '</li>')
      out.push('<ol>' + ol.join('') + '</ol>')
      continue
    }
    const para: string[] = []
    while (
      i < lines.length &&
      at(i).trim() &&
      !codeLine.test(at(i).trim()) &&
      !/^(#{1,6})\s+/.test(at(i)) &&
      !/^\s*>\s?/.test(at(i)) &&
      !/^\s*[-*+]\s+/.test(at(i)) &&
      !/^\s*\d+\.\s+/.test(at(i))
    ) {
      para.push(at(i++))
    }
    flushPara(para)
  }
  return restore(out.join(''))
}
