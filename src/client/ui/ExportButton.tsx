/**
 * 「导出 HTML」 (M3.6): the page it sits on, as it shows now, saved as one standalone HTML file (`pageHtml`): in the
 * desktop app into the Downloads folder, in a browser as a download. Says where it went, or why it could not.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { describeError } from '../api.ts'
import { fileName, saveFile } from '../csv.ts'
import { pageHtml } from '../exportPage.ts'
import { useShell } from '../shell/context.ts'
import { clockTime, localDay } from '../time.ts'

/** How long 「已存到…」 stays. */
const NOTE_MS = 8000

/** `name`: what the page is, for the file's name and title (「小豆」, 「11月29日 · 周日」…). */
export function ExportButton({ name }: { name: string }): ReactNode {
  const { t } = useShell()
  const button = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ text: string; problem: boolean } | null>(null)
  useEffect(() => {
    if (!note || note.problem) return
    const timer = setTimeout(() => { setNote(null) }, NOTE_MS)
    return () => { clearTimeout(timer) }
  }, [note])

  const save = async () => {
    const page = button.current?.closest<HTMLElement>('.op-page')
    if (!page) return
    setBusy(true)
    setNote(null)
    try {
      const now = new Date().toISOString()
      const day = localDay(now) ?? ''
      const html = await pageHtml(page, {
        title: `${t('panel')} · ${name}`,
        head: t('export.head', { panel: t('panel'), name, when: `${day} ${clockTime(now) ?? ''}`.trim() }),
        lang: t('export.lang'),
      })
      const file = fileName(`${t('panel')}-${name}-${day}.html`)
      const path = await saveFile(file, html, 'text/html;charset=utf-8')
      setNote({ text: t('export.saved', { file: path ? path.split(/[\\/]/).at(-1)! : file }), problem: false })
    } catch (failure) {
      setNote({ text: t('export.failed', { reason: describeError(t, failure instanceof Error ? failure : new Error(String(failure))) }), problem: true })
    } finally {
      setBusy(false)
    }
  }

  return <span className="op-export">
    <button ref={button} type="button" className="op-button" data-size="small" disabled={busy} aria-busy={busy || undefined}
      title={t('export.hint')} onClick={() => { void save() }}>{t(busy ? 'export.busy' : 'export.button')}</button>
    {note && <span className={note.problem ? 'op-form-problem' : 'op-export-note'} role={note.problem ? 'alert' : 'status'}>{note.text}</span>}
  </span>
}
