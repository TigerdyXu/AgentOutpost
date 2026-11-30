// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanCopy, cssVariables, pageHtml } from '../../src/client/exportPage.ts'
import { ExportButton } from '../../src/client/ui/ExportButton.tsx'
import { click, find, mount, tEn, text, unmount } from '../fixtures/client.tsx'

afterEach(() => { unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = '' })

/** A page as the panel draws it: actions, content in buttons, tabs, links, an icon, a form. */
function page(): HTMLElement {
  const root = document.createElement('div')
  root.className = 'op-page op-product'
  root.innerHTML = `
    <header class="op-phead"><h1 class="op-page-title">小豆</h1>
      <div class="op-phead-actions"><button class="op-button">立即更新</button></div></header>
    <img class="op-icon" src="/outpost/api/icons/p1" alt="">
    <div role="tablist"><button role="tab" class="op-tab" aria-selected="true">档案</button><button role="tab" class="op-tab" aria-selected="false">动态</button></div>
    <article class="op-card"><h2 class="op-card-title">上线记忆</h2>
      <span class="op-card-actions"><button class="op-link">追问</button></span>
      <a class="op-source" href="https://example.com/a">36氪</a><a href="#local">内部</a></article>
    <ul><li><button class="op-search-hit" data-x="1"><span class="op-search-head">命中</span></button></li></ul>
    <p class="op-topic-with"><button class="op-link" data-export="keep">Muse</button></p>
    <form><textarea>草稿</textarea></form>
    <span class="op-tsection-hint" data-export="omit">点格子跳到对应产品的那张卡</span>
    <p role="alert">出错了</p>`
  document.body.append(root)
  return root
}

describe('the copy', () => {
  it('leaves the controls out and keeps the content, buttons that hold it as plain blocks', () => {
    const copy = cleanCopy(page())
    expect(copy.querySelectorAll('button')).toHaveLength(0)
    expect(copy.textContent).not.toContain('立即更新')
    expect(copy.textContent).not.toContain('追问')
    expect(copy.textContent).not.toContain('草稿')
    expect(copy.textContent).not.toContain('出错了')
    expect(copy.textContent).not.toContain('点格子') // a hint for using the page
    expect(copy.querySelector('div.op-search-hit[data-x="1"] .op-search-head')?.textContent).toBe('命中')
    expect(copy.querySelector('span.op-link')?.textContent).toBe('Muse')
    expect([...copy.querySelectorAll('[role="tab"]')].map(tab => [tab.tagName, tab.textContent])).toEqual([['SPAN', '档案']]) // the tab shown, as a label
    const [source, local] = [...copy.querySelectorAll('a')]
    expect([source!.target, source!.rel, source!.getAttribute('href')]).toEqual(['_blank', 'noopener noreferrer', 'https://example.com/a'])
    expect(local!.hasAttribute('href')).toBe(false)
    expect(document.querySelector('.op-phead-actions')).not.toBeNull() // the page itself is untouched
  })

  it('knows the theme values the stylesheet reads', () => {
    expect(cssVariables('a { color: var(--x); background: var( --y-z ); } b { color: var(--x) }')).toEqual(['--x', '--y-z'])
  })
})

describe('the file', () => {
  it('is one standalone document: the page, its title, the stylesheet with the theme’s values, icons inside', async () => {
    const root = page()
    root.style.setProperty('--dsw-alias-link', 'rgb(1, 2, 3)')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } })))
    const html = await pageHtml(root, { title: '前哨 · <小豆>', head: '前哨 · 小豆 · 导出于 2026-11-30 09:00', lang: 'zh-CN' })
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<html lang="zh-CN">')
    expect(html).toContain('<title>前哨 · &lt;小豆&gt;</title>')
    expect(html).toContain('<p class="op-export-head">前哨 · 小豆 · 导出于 2026-11-30 09:00</p>')
    expect(html).toContain('<h2 class="op-card-title">上线记忆</h2>')
    expect(html).toContain('--dsw-alias-link: rgb(1, 2, 3);')
    expect(html).toContain('.op-card {') // the panel's own stylesheet
    expect(html).toMatch(/<img class="op-icon" src="data:image\/png;base64,[^"]+"/)
    expect(html).not.toContain('/outpost/api/')
  })

  it('leaves out an icon it cannot read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
    const html = await pageHtml(page(), { title: 't', head: 'h', lang: 'en' })
    expect(html).not.toContain('<img')
  })
})

describe('the button', () => {
  it('saves the page it sits on into Downloads and says so; in English too', async () => {
    const made: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => { made.push(blob as Blob); return 'blob:page' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
    const save = vi.fn(async (_request: { url: string; name?: string; mediaType?: string; mode: string }) => ({ status: 'saved' as const, path: '/Users/me/Downloads/前哨-小豆-2026-11-30.html' }))
    const host = globalThis as { dshDesktop?: unknown }
    host.dshDesktop = { protocolVersion: 1, fileActions: { save } }
    try {
      await mount(<div className="op-page"><h1 className="op-page-title">小豆</h1><ExportButton name="小豆" /></div>)
      await click(find('导出 HTML'))
      expect(save).toHaveBeenCalledOnce()
      expect(save.mock.calls[0]![0]).toMatchObject({ url: 'blob:page', mediaType: 'text/html;charset=utf-8', mode: 'download' })
      expect(save.mock.calls[0]![0].name).toMatch(/^前哨-小豆-\d{4}-\d{2}-\d{2}\.html$/)
      const html = await made[0]!.text()
      expect(html).toContain('<h1 class="op-page-title">小豆</h1>')
      expect(html).not.toContain('导出 HTML') // the button itself is not in the file
      expect(text()).toContain('已存到「下载」：前哨-小豆-2026-11-30.html')
      unmount()
      save.mockRejectedValueOnce(new Error('disk full'))
      await mount(<div className="op-page"><ExportButton name="Cue" /></div>, { t: tEn })
      await click(find('Export HTML'))
      expect(document.querySelector('[role="alert"]')?.textContent).toContain('Not exported')
    } finally {
      delete host.dshDesktop
    }
  })
})
