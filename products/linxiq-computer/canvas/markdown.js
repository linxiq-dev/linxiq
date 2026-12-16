/**
 * An Agent's Markdown as the HTML a card shows (pages/src/card.html). What it wrote as HTML stays words; links go to the
 * person's browser (data-to), pictures and films are the card's own files (data-file), and three kinds of code block are
 * drawn: 图表 / chart (data for ECharts, or its short form), 进度 / progress (percentages) and diff. The page takes in only
 * the elements this makes (pages/src/clean.js).
 */
import { Marked } from 'marked'

const escape = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
/** Words of the Agent's: never an element, whatever marked takes them for; a reference such as &amp; stays one. */
const words = text => String(text ?? '').replace(/&(?!(?:#\d{1,7}|#x[\da-f]{1,6}|\w{1,31});)/gi, '&amp;').replace(/[<>"']/g, c => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
/** Options ECharts writes into the page as HTML. */
const AS_HTML = new Set(['tooltip', 'toolbox', '__proto__'])
const FILM = /\.(?:mp4|m4v|mov|webm)$/i, SOUND = /\.(?:mp3|m4a|wav|ogg|flac)$/i

/** Lines of 进度: "配音 80%" or "80". */
const progress = text => text.split('\n').map(line => line.trim()).filter(Boolean).slice(0, 20).map(line => {
  const found = /^(.*?)[\s:：]*(\d+(?:\.\d+)?)\s*%?$/.exec(line), part = found ? Math.min(100, Number(found[2])) : undefined
  return found ? `<div class="barred"><span>${escape(found[1])}</span><span>${part}%</span></div><div class="bar"><i style="width:${part}%"></i></div>` : `<p>${escape(line)}</p>`
}).join('')
const difference = text => `<pre><code>${text.split('\n').map(line => line.startsWith('+') ? `<ins>${escape(line)}</ins>` : line.startsWith('-') ? `<del>${escape(line)}</del>` : escape(line)).join('\n')}</code></pre>`

/** → { html, wide: a card for it is the wider one, names: the files it shows, ticks: how many boxes it has }; throws with what is wrong. */
export function cardOf(text) {
  const names = new Set()
  let wide = false, ticks = 0
  const marked = new Marked({ gfm: true, breaks: true, async: false })
  marked.use({ renderer: {
    html: ({ text }) => escape(text),
    // After a <pre> or <code> somebody wrote, marked takes words for HTML that is escaped already.
    text({ tokens, text }) { return tokens ? this.parser.parseInline(tokens) : words(text) },
    link({ href, tokens }) { const said = this.parser.parseInline(tokens); return /^https?:\/\//i.test(href) ? `<a data-to="${escape(href)}" title="${escape(href)}">${said}</a>` : said },
    image({ href, text }) {
      const name = String(href).replace(/^linxiq:/, '')
      if (/^[a-z][\w+.-]*:/i.test(name)) throw new Error(`card: a picture is one of the card's assets: { "assets": { "cover.png": "${name.slice(0, 80)}" } } and ![](cover.png)`)
      names.add(name); wide = true
      const file = `data-file="${escape(decodeURI(name))}"`
      return FILM.test(name) ? `<video controls playsinline ${file}></video>` : SOUND.test(name) ? `<audio controls ${file}></audio>` : `<img alt="${escape(text)}" ${file}>`
    },
    code({ text, lang }) {
      const kind = String(lang ?? '').trim().split(/\s/)[0].toLowerCase()
      if (kind === '图表' || kind === 'chart') {
        let data
        try { data = JSON.stringify(JSON.parse(text, (key, value) => AS_HTML.has(key) ? undefined : value)) } catch (error) { throw new Error(`card: the chart is not JSON (${error.message})`) }
        wide = true; names.add('echarts')
        return `<div class="chart" data-chart="${escape(data)}"></div>`
      }
      if (kind === '进度' || kind === 'progress') return progress(text)
      wide = true
      return kind === 'diff' ? difference(text) : `<pre><code>${escape(text)}</code></pre>`
    },
    listitem(item) {
      const body = this.parser.parse(item.tokens.filter(token => token.type !== 'checkbox'), !!item.loose)
      return item.task ? `<li class="tick">${tick(body, item.checked)}</li>` : `<li>${body}</li>`
    },
    paragraph({ tokens, text }) {
      // "[ ] words" outside a list, too.
      const box = /^\[([ xX])\]\s+/.exec(text)
      if (!box) return `<p>${this.parser.parseInline(tokens)}</p>`
      return text.split('\n').map(line => { const one = /^\[([ xX])\]\s+(.*)$/.exec(line); return one ? tick(marked.parseInline(one[2]), one[1] !== ' ') : `<p>${marked.parseInline(line)}</p>` }).join('')
    },
    table(token) {
      wide ||= token.header.length > 2
      const row = (cells, kind) => `<tr>${cells.map(cell => `<${kind}>${this.parser.parseInline(cell.tokens)}</${kind}>`).join('')}</tr>`
      return `<table>${row(token.header, 'th')}${token.rows.map(cells => row(cells, 'td')).join('')}</table>`
    },
  } })
  const tick = (body, on) => { ticks++; return `<label class="tick"><input type="checkbox"${on ? ' checked' : ''}><span>${body.replace(/^<p>|<\/p>\s*$/g, '')}</span></label>` }
  const html = marked.parse(String(text))
  return { html, wide, names: [...names], ticks }
}
