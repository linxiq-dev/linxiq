  /** What linxiq made of an Agent's Markdown (canvas/markdown.js), taken into this page piece by piece: known elements with
   *  known attributes, nothing else. It is read in a document of its own first, where nothing runs or loads. */
  const KNOWN = { P: [], BR: [], STRONG: [], EM: [], DEL: [], INS: [], CODE: [], PRE: [], H1: [], H2: [], H3: [], H4: [], H5: [], H6: [], UL: [], OL: ['start'], LI: ['class'], BLOCKQUOTE: [], HR: [], A: ['data-to', 'title'],
    TABLE: [], TR: [], TD: [], TH: [], DIV: ['class', 'data-chart'], SPAN: [], I: ['style'], LABEL: ['class'], INPUT: ['type', 'checked'], IMG: ['id', 'alt', 'data-file'], VIDEO: ['controls', 'playsinline', 'data-file'], AUDIO: ['controls', 'data-file'] }
  const RIGHT = { class: /^(?:tick|bar|barred|chart)$/, style: /^width:[\d.]+%$/, type: /^checkbox$/, id: /^live$/, start: /^\d+$/ }
  function clean(html) {
    const made = document.createDocumentFragment()
    const take = (from, to) => {
      for (const one of from.childNodes) {
        if (one.nodeType === 3) to.append(one.data)
        if (one.nodeType !== 1 || /^(?:SCRIPT|STYLE|TEMPLATE)$/i.test(one.tagName)) continue
        const known = KNOWN[one.tagName]
        if (!known) { take(one, to); continue }
        const next = document.createElement(one.tagName)
        for (const name of known) if (one.hasAttribute(name) && (RIGHT[name]?.test(one.getAttribute(name)) ?? true)) name === 'style' ? next.style.width = one.getAttribute(name).slice(6) : next.setAttribute(name, one.getAttribute(name))
        if (one.tagName === 'INPUT') next.type = 'checkbox'
        take(one, next); to.append(next)
      }
    }
    take(new DOMParser().parseFromString(html, 'text/html').body, made)
    return made
  }
  /** Options for ECharts without what it writes into the page as HTML. */
  const plainChart = value => Array.isArray(value) ? value.map(plainChart) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => !['tooltip', 'toolbox', '__proto__'].includes(key)).map(([key, one]) => [key, plainChart(one)])) : value
