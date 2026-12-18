import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  db,
  type BookRecord,
  type HighlightColor,
  type HighlightRecord,
  type ReaderSettings,
} from '../db'
import { parseFb2, parseTxt } from '../parsers/bookParser'
import { ReaderShell, type PendingSelection, type TocItem } from './ReaderShell'

interface TextReaderProps {
  book: BookRecord
  settings: ReaderSettings
  onSettingsChange: (next: ReaderSettings) => void
  onBack: () => void
}

interface ParsedTextHighlight {
  record: HighlightRecord
  chapterIndex: number
  paragraphIndex: number
  start: number
  end: number
}

function parseLocation(loc?: string): { chapterIndex: number; scrollRatio: number } {
  if (!loc) return { chapterIndex: 0, scrollRatio: 0 }
  const [ch, ratio] = loc.split(':')
  const chapterIndex = Number.parseInt(ch, 10)
  const scrollRatio = Number.parseFloat(ratio)
  return {
    chapterIndex: Number.isFinite(chapterIndex) && chapterIndex >= 0 ? chapterIndex : 0,
    scrollRatio:
      Number.isFinite(scrollRatio) && scrollRatio >= 0 && scrollRatio <= 1
        ? scrollRatio
        : 0,
  }
}

function parseHighlightLocation(record: HighlightRecord): ParsedTextHighlight | null {
  const parts = record.location.split(':').map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null
  }
  const [chapterIndex, paragraphIndex, start, end] = parts
  if (end <= start) return null
  return { record, chapterIndex, paragraphIndex, start, end }
}

function getOffsetWithinParagraph(paragraphEl: HTMLElement, node: Node, offset: number): number {
  const range = document.createRange()
  range.selectNodeContents(paragraphEl)
  range.setEnd(node, offset)
  return range.toString().length
}

function renderParagraphWithHighlights(
  text: string,
  paragraphHighlights: ParsedTextHighlight[]
): ReactNode {
  if (paragraphHighlights.length === 0) return text

  const sorted = [...paragraphHighlights].sort((a, b) => a.start - b.start)
  const nodes: ReactNode[] = []
  let cursor = 0

  for (const hl of sorted) {
    const start = Math.max(cursor, Math.min(text.length, hl.start))
    const end = Math.max(start, Math.min(text.length, hl.end))
    if (start > cursor) {
      nodes.push(text.slice(cursor, start))
    }
    if (end > start) {
      nodes.push(
        <mark
          key={hl.record.id}
          data-hl-id={hl.record.id}
          className={`text-highlight hl-${hl.record.color}`}
          title={hl.record.note || 'Выделенный фрагмент'}
        >
          {text.slice(start, end)}
        </mark>
      )
      cursor = end
    }
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }

  return nodes
}

export function TextReader({
  book,
  settings,
  onSettingsChange,
  onBack,
}: TextReaderProps) {
  const isContinuous = settings.readingMode === 'scroll'

  const parsed = useMemo(() => {
    if (book.format === 'fb2') {
      return parseFb2(book.fileData, book.title)
    }
    return parseTxt(book.fileData, book.title)
  }, [book.fileData, book.format, book.title])

  const initialPos = useMemo(() => parseLocation(book.lastLocation), [book.lastLocation])
  const [chapterIndex, setChapterIndex] = useState(() =>
    Math.min(initialPos.chapterIndex, Math.max(0, parsed.chapters.length - 1))
  )
  const [scrollRatio, setScrollRatio] = useState(initialPos.scrollRatio)
  const [highlights, setHighlights] = useState<HighlightRecord[]>([])
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null)
  const pendingScrollRatioRef = useRef<number | null>(initialPos.scrollRatio)
  const pendingHighlightIdRef = useRef<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const saveTimerRef = useRef<number | null>(null)

  const currentChapter = parsed.chapters[chapterIndex] ?? parsed.chapters[0]

  const loadHighlights = useCallback(async () => {
    const items = await db.highlights.where('bookId').equals(book.id).sortBy('createdAt')
    setHighlights(items.reverse())
  }, [book.id])

  useEffect(() => {
    void loadHighlights()
  }, [loadHighlights])

  const highlightsByKey = useMemo(() => {
    const map = new Map<string, ParsedTextHighlight[]>()
    for (const hl of highlights) {
      const parsedHl = parseHighlightLocation(hl)
      if (!parsedHl) continue
      const key = `${parsedHl.chapterIndex}:${parsedHl.paragraphIndex}`
      const list = map.get(key) ?? []
      list.push(parsedHl)
      map.set(key, list)
    }
    return map
  }, [highlights])

  const toc: TocItem[] = useMemo(
    () =>
      parsed.chapters.map((ch, idx) => ({
        id: ch.id,
        label: ch.title,
        href: String(idx),
      })),
    [parsed.chapters]
  )

  const computeProgress = useCallback(
    (chIdx: number, ratio: number) => {
      if (isContinuous) {
        return Math.min(100, Math.max(0, ratio * 100))
      }
      const total = parsed.chapters.length
      if (total <= 0) return 0
      return Math.min(100, Math.max(0, ((chIdx + ratio) / total) * 100))
    },
    [isContinuous, parsed.chapters.length]
  )

  const progress = computeProgress(chapterIndex, scrollRatio)
  const currentLocation = `${chapterIndex}:${scrollRatio.toFixed(4)}`

  const persistProgress = useCallback(
    (chIdx: number, ratio: number) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current)
      }
      saveTimerRef.current = window.setTimeout(() => {
        const pct = computeProgress(chIdx, ratio)
        void db.books.update(book.id, {
          lastLocation: `${chIdx}:${ratio.toFixed(4)}`,
          progress: pct,
          lastOpenedAt: Date.now(),
        })
      }, 250)
    },
    [book.id, computeProgress]
  )

  // Restore scroll position on initial open or chapter change
  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return

    if (pendingHighlightIdRef.current) {
      const targetId = pendingHighlightIdRef.current
      pendingHighlightIdRef.current = null
      requestAnimationFrame(() => {
        const markEl = el.querySelector<HTMLElement>(`[data-hl-id="${targetId}"]`)
        markEl?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
      return
    }

    if (pendingScrollRatioRef.current !== null) {
      const ratio = pendingScrollRatioRef.current
      pendingScrollRatioRef.current = null
      requestAnimationFrame(() => {
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        el.scrollTop = maxScroll * ratio
      })
    }
  }, [chapterIndex, isContinuous])

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
    }
  }, [])

  const handleScroll = () => {
    const el = scrollContainerRef.current
    if (!el) return
    const maxScroll = el.scrollHeight - el.clientHeight
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, el.scrollTop / maxScroll)) : 1
    setScrollRatio(ratio)

    let activeCh = chapterIndex
    if (isContinuous && parsed.chapters.length > 1) {
      const sections = el.querySelectorAll<HTMLElement>('[data-ch-idx]')
      const containerTop = el.getBoundingClientRect().top + 80
      for (const sec of sections) {
        if (sec.getBoundingClientRect().top <= containerTop) {
          const idx = Number.parseInt(sec.dataset.chIdx ?? '0', 10)
          if (Number.isFinite(idx)) activeCh = idx
        } else {
          break
        }
      }
      if (activeCh !== chapterIndex) {
        setChapterIndex(activeCh)
      }
    }

    persistProgress(activeCh, ratio)
  }

  const jumpTo = useCallback(
    (targetChapter: number, targetRatio = 0) => {
      setPendingSelection(null)
      const safeIdx = Math.min(Math.max(0, targetChapter), parsed.chapters.length - 1)

      if (isContinuous) {
        setChapterIndex(safeIdx)
        const el = scrollContainerRef.current
        if (el) {
          if (targetRatio > 0) {
            const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
            el.scrollTo({ top: maxScroll * targetRatio, behavior: 'smooth' })
          } else {
            const sec = el.querySelector<HTMLElement>(`[data-ch-idx="${safeIdx}"]`)
            sec?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }
        }
        return
      }

      pendingScrollRatioRef.current = targetRatio
      setChapterIndex(safeIdx)
      setScrollRatio(targetRatio)
      persistProgress(safeIdx, targetRatio)
    },
    [chapterIndex, isContinuous, parsed.chapters.length, persistProgress]
  )

  const goPrev = useCallback(() => {
    const el = scrollContainerRef.current
    if (el && el.scrollTop > 40) {
      el.scrollBy({ top: -el.clientHeight * 0.85, behavior: 'smooth' })
      return
    }
    if (!isContinuous && chapterIndex > 0) {
      jumpTo(chapterIndex - 1, 0)
    }
  }, [chapterIndex, isContinuous, jumpTo])

  const goNext = useCallback(() => {
    const el = scrollContainerRef.current
    if (el && el.scrollTop + el.clientHeight < el.scrollHeight - 40) {
      el.scrollBy({ top: el.clientHeight * 0.85, behavior: 'smooth' })
      return
    }
    if (!isContinuous && chapterIndex < parsed.chapters.length - 1) {
      jumpTo(chapterIndex + 1, 0)
    }
  }, [chapterIndex, isContinuous, jumpTo, parsed.chapters.length])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return
      }
      if (e.key === 'ArrowLeft') goPrev()
      if (e.key === 'ArrowRight') goNext()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [goPrev, goNext])

  const handleTextSelection = () => {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
    const text = selection.toString().trim()
    if (!text) return

    const range = selection.getRangeAt(0)
    const startEl =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement
    const endEl =
      range.endContainer instanceof Element
        ? range.endContainer
        : range.endContainer.parentElement

    const startParagraph = startEl?.closest<HTMLElement>('[data-p-idx]')
    const endParagraph = endEl?.closest<HTMLElement>('[data-p-idx]')

    if (!startParagraph || !endParagraph || startParagraph !== endParagraph) {
      return
    }

    const pIdx = Number.parseInt(startParagraph.dataset.pIdx ?? '', 10)
    const chIdx = Number.parseInt(
      startParagraph.dataset.chIdx ?? String(chapterIndex),
      10
    )
    if (!Number.isFinite(pIdx) || !Number.isFinite(chIdx)) return

    const startOffset = getOffsetWithinParagraph(
      startParagraph,
      range.startContainer,
      range.startOffset
    )
    const endOffset = getOffsetWithinParagraph(
      startParagraph,
      range.endContainer,
      range.endOffset
    )

    if (endOffset <= startOffset) return

    setPendingSelection({
      location: `${chIdx}:${pIdx}:${startOffset}:${endOffset}`,
      text,
    })
  }

  const handleSaveHighlight = async (color: HighlightColor, note: string) => {
    if (!pendingSelection) return
    await db.highlights.add({
      id: crypto.randomUUID(),
      bookId: book.id,
      location: pendingSelection.location,
      text: pendingSelection.text,
      note: note || undefined,
      color,
      createdAt: Date.now(),
    })
    window.getSelection()?.removeAllRanges()
    setPendingSelection(null)
    await loadHighlights()
  }

  const handleDeleteHighlight = async (id: string) => {
    await db.highlights.delete(id)
    await loadHighlights()
  }

  const handleJumpToHighlight = (hl: HighlightRecord) => {
    const parsedHl = parseHighlightLocation(hl)
    if (!parsedHl) return
    if (isContinuous || parsedHl.chapterIndex === chapterIndex) {
      const markEl = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-hl-id="${hl.id}"]`
      )
      markEl?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } else {
      pendingHighlightIdRef.current = hl.id
      setChapterIndex(parsedHl.chapterIndex)
    }
  }

  const visibleChapters = isContinuous
    ? parsed.chapters.map((ch, idx) => ({ ch, idx }))
    : currentChapter
      ? [{ ch: currentChapter, idx: chapterIndex }]
      : []

  return (
    <ReaderShell
      book={book}
      settings={settings}
      onSettingsChange={onSettingsChange}
      onBack={onBack}
      progress={progress}
      currentLocation={currentLocation}
      currentLabel={currentChapter?.title || book.title}
      toc={toc}
      activeTocHref={String(chapterIndex)}
      onSelectToc={(href) => jumpTo(Number.parseInt(href, 10), 0)}
      onJumpToBookmark={(loc) => {
        const pos = parseLocation(loc)
        jumpTo(pos.chapterIndex, pos.scrollRatio)
      }}
      highlights={highlights}
      pendingSelection={pendingSelection}
      onClearPendingSelection={() => {
        window.getSelection()?.removeAllRanges()
        setPendingSelection(null)
      }}
      onSaveHighlight={handleSaveHighlight}
      onDeleteHighlight={handleDeleteHighlight}
      onJumpToHighlight={handleJumpToHighlight}
      onPrev={goPrev}
      onNext={goNext}
    >
      <div
        ref={scrollContainerRef}
        className={`text-reader-scroll font-${settings.fontFamily}`}
        style={{ fontSize: `${settings.fontSize}px` }}
        onScroll={handleScroll}
        onMouseUp={handleTextSelection}
        onTouchEnd={handleTextSelection}
      >
        <article className="text-reader-article">
          {visibleChapters.map(({ ch, idx: chIdx }) => (
            <section key={ch.id} data-ch-idx={chIdx} className="chapter-section">
              <h1 className="chapter-heading chapter-heading-major">{ch.title}</h1>
              {ch.paragraphs.map((p, pIdx) =>
                p.startsWith('data:image/') ? (
                  <figure key={pIdx} className="epub-figure">
                    <img src={p} alt="" className="epub-image" loading="lazy" />
                  </figure>
                ) : (
                  <p
                    key={pIdx}
                    data-ch-idx={chIdx}
                    data-p-idx={pIdx}
                    className="chapter-paragraph"
                  >
                    {renderParagraphWithHighlights(
                      p,
                      highlightsByKey.get(`${chIdx}:${pIdx}`) ?? []
                    )}
                  </p>
                )
              )}
            </section>
          ))}

          {!isContinuous && (
            <div className="chapter-footer-nav">
              {chapterIndex > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => jumpTo(chapterIndex - 1, 0)}
                >
                  ← Предыдущая глава
                </button>
              )}
              {chapterIndex < parsed.chapters.length - 1 && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => jumpTo(chapterIndex + 1, 0)}
                >
                  Следующая глава →
                </button>
              )}
            </div>
          )}
        </article>
      </div>
    </ReaderShell>
  )
}
