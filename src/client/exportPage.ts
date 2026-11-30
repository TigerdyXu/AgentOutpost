/**
 * A page of the panel as one standalone HTML file (M3.6): what the page shows now, as it looks now (the theme's colours
 * resolved into the file), with the controls left out, product icons inside the file, and links to sources kept. It opens
 * in any browser with nothing else: no Outpost, no network.
 */
import STYLES from './styles.css?raw'

/** Buttons whose text is the page's content (a search hit, a day of the history, a matrix cell…): kept, as plain blocks. */
const CONTENT_BUTTONS = ['op-search-hit', 'op-history-day', 'op-topic-row', 'op-matrix-product', 'op-matrix-cell', 'op-map-point', 'op-run-open', 'op-chip']
/** Whole parts that are only for using the page: left out. */
const OMIT = [
  '.op-day-nav', '.op-phead-actions', '.op-recap-nav', '.op-export', '.op-filter', '.op-menu', '.op-thead-actions', '.op-topic-actions',
  'form', 'input', 'textarea', 'select', '[data-export="omit"]', '[role="alert"]',
].join(', ')

/** The custom properties the stylesheet reads (`var(--name`), each once. */
export function cssVariables(css: string): string[] {
  return [...new Set([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]!))]
}

/** `name` made safe inside the file's <title> and text. */
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]!))

/** A copy of `page` with its controls left out and its content buttons made plain blocks. */
export function cleanCopy(page: HTMLElement): HTMLElement {
  const copy = page.cloneNode(true) as HTMLElement
  for (const element of copy.querySelectorAll(OMIT)) element.remove()
  // Tabs: only the one shown stays, as a label.
  for (const tab of copy.querySelectorAll('[role="tab"]')) {
    if (tab.getAttribute('aria-selected') !== 'true') tab.remove()
  }
  for (const button of [...copy.querySelectorAll('button')]) {
    const keep = button.getAttribute('role') === 'tab' || button.dataset.export === 'keep' || CONTENT_BUTTONS.some(name => button.classList.contains(name))
    if (!keep) { button.remove(); continue }
    const block = copy.ownerDocument.createElement(button.getAttribute('role') === 'tab' || button.dataset.export === 'keep' ? 'span' : 'div')
    for (const { name, value } of [...button.attributes]) {
      if (name === 'class' || name === 'role' || name.startsWith('data-') || name === 'style' || name === 'aria-current' || name === 'aria-selected') block.setAttribute(name, value)
    }
    block.append(...button.childNodes)
    button.replaceWith(block)
  }
  for (const element of copy.querySelectorAll('[aria-busy], [data-loading]')) { element.removeAttribute('aria-busy'); element.removeAttribute('data-loading') }
  for (const link of copy.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (/^https?:/i.test(link.getAttribute('href') ?? '')) { link.target = '_blank'; link.rel = 'noopener noreferrer' }
    else link.removeAttribute('href')
  }
  return copy
}

/** Each image of `copy` (and its source in the live page) put inside the file as data; one that cannot be read is left out. */
async function inlineImages(copy: HTMLElement, live: HTMLElement): Promise<void> {
  const sources = [...live.querySelectorAll<HTMLImageElement>('img')].map(img => img.src)
  const images = [...copy.querySelectorAll<HTMLImageElement>('img')]
  const cache = new Map<string, Promise<string | null>>()
  const read = (url: string) => {
    if (!cache.has(url)) {
      cache.set(url, (async () => {
        try {
          const response = await fetch(url)
          if (!response.ok) return null
          const type = (response.headers.get('content-type') ?? 'image/png').split(';')[0]!.trim()
          const bytes = new Uint8Array(await response.arrayBuffer())
          let binary = ''
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
          return `data:${type};base64,${btoa(binary)}`
        } catch { return null }
      })())
    }
    return cache.get(url)!
  }
  await Promise.all(images.map(async (img, i) => {
    const source = sources[i] ?? img.src
    if (!source || source.startsWith('data:')) return
    const data = await read(source)
    if (data) img.src = data
    else img.remove()
  }))
}

export interface ExportOptions {
  /** The file's title: what the page is. */
  title: string
  /** The line at the top of the file (「前哨 · 导出于 …」). */
  head: string
  lang: string
}

/** The page `page` (an `.op-page` in the panel) as a standalone HTML document. */
export async function pageHtml(page: HTMLElement, { title, head, lang }: ExportOptions): Promise<string> {
  const copy = cleanCopy(page)
  await inlineImages(copy, page)
  // The theme's values as the page has them now (DSH sets them on the document; the file has no DSH).
  const computed = getComputedStyle(page)
  const variables = cssVariables(STYLES).flatMap(name => { const value = computed.getPropertyValue(name).trim(); return value ? [`  ${name}: ${value};`] : [] })
  const app = page.closest('.op-app') as HTMLElement | null
  const ground = [app, page.closest('.op-content'), document.body].map(element => element ? getComputedStyle(element).backgroundColor : '').find(colour => colour && colour !== 'rgba(0, 0, 0, 0)' && colour !== 'transparent') ?? 'Canvas'
  const scheme = getComputedStyle(document.documentElement).colorScheme || 'light'
  // The panel's stylesheet without its comments (they are for its authors, and only make the file bigger).
  const css = `${STYLES.replace(/\/\*[\s\S]*?\*\//g, '')}
:root {
${variables.join('\n')}
  color-scheme: ${scheme};
}
html, body { margin: 0; background: ${ground}; }
/* Standalone: the page scrolls as a document, centred; no middle column. */
.op-app { display: block; height: auto; overflow: visible; }
.op-content { overflow: visible; max-width: 1180px; margin: 0 auto; }
.op-export-head { margin: 0 0 18px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
`
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${css}
</style>
</head>
<body>
<div class="op-app"><main class="op-content">
<p class="op-export-head">${escapeHtml(head)}</p>
${copy.outerHTML}
</main></div>
</body>
</html>
`
}
