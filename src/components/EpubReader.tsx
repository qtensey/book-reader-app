import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ePub, { type Book, type Contents, type NavItem, type Rendition } from 'epubjs'
import { ArrowLeft, CornerDownRight, X } from 'lucide-react'
import {
  db,
  type BookRecord,
  type HighlightColor,
  type HighlightRecord,
  type ReaderSettings,
} from '../db'
import {
  parseEpubForContinuousScroll,
  type FootnoteRef,
  type ParsedContinuousEpub,
} from '../parsers/epubContinuous'
import { ReaderShell, type PendingSelection, type TocItem } from './ReaderShell'

interface EpubReaderProps {
  book: BookRecord
  settings: ReaderSettings
  onSettingsChange: (next: ReaderSettings) => void
  onBack: () => void
}

const THEME_COLORS = {
  light: { bg: '#ffffff', fg: '#1e293b', link: '#4f46e5' },
  sepia: { bg: '#f5ecd7', fg: '#3b2f20', link: '#9a3412' },
  dark: { bg: '#0f172a', fg: '#e2e8f0', link: '#818cf8' },
}

const HIGHLIGHT_FILL: Record<HighlightColor, string> = {
  yellow: '#facc15',
  green: '#4ade80',
  blue: '#60a5fa',
  pink: '#f472b6',
}

interface ParsedBlockHighlight {
  record: HighlightRecord
  chapterIndex: number
  blockIndex: number
  start: number
  end: number
}

interface ActiveFootnotePopup {
  label: string
  entries: Array<{ num?: string; text: string }>
  targetHref?: string
  targetAnchor?: string
  targetChapterIndex?: number
}

function flattenToc(items: NavItem[], depth = 0): TocItem[] {
  const result: TocItem[] = []
  for (const item of items) {
    result.push({
      id: item.id || `${item.href}-${result.length}`,
      label: `${'— '.repeat(depth)}${item.label.trim()}`,
      href: item.href,
    })
    if (item.subitems && item.subitems.length > 0) {
      result.push(...flattenToc(item.subitems, depth + 1))
    }
  }
  return result
}

function parseBlockHighlight(record: HighlightRecord): ParsedBlockHighlight | null {
  if (!record.location.startsWith('scroll:')) return null
  const parts = record.location
    .slice('scroll:'.length)
    .split(':')
    .map((n) => Number.parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null
  }
  const [chapterIndex, blockIndex, start, end] = parts
  if (end <= start) return null
  return { record, chapterIndex, blockIndex, start, end }
}

function parseScrollBookmark(loc?: string): number | null {
  if (!loc || !loc.startsWith('scrollpos:')) return null
  const ratio = Number.parseFloat(loc.slice('scrollpos:'.length))
  return Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null
}

function getOffsetWithinElement(container: HTMLElement, node: Node, offset: number): number {
  const range = document.createRange()
  range.selectNodeContents(container)
  range.setEnd(node, offset)
  return range.toString().length
}

function renderTextWithHighlightsAndFootnotes(
  text: string,
  highlights: ParsedBlockHighlight[],
  footnotes: FootnoteRef[] | undefined,
  onClickFootnote: (ref: FootnoteRef) => void
): ReactNode {
  const hasHl = highlights.length > 0
  const hasFn = Boolean(footnotes && footnotes.length > 0)
  if (!hasHl && !hasFn) return text

  type Segment =
    | { kind: 'hl'; start: number; end: number; hl: ParsedBlockHighlight }
    | { kind: 'fn'; start: number; end: number; fn: FootnoteRef }

  const segments: Segment[] = []
  if (footnotes) {
    for (const fn of footnotes) {
      segments.push({ kind: 'fn', start: fn.start, end: fn.end, fn })
    }
  }
  for (const hl of highlights) {
    segments.push({ kind: 'hl', start: hl.start, end: hl.end, hl })
  }

  // Sort by start offset; footnotes take precedence over overlapping ranges
  segments.sort((a, b) => a.start - b.start || (a.kind === 'fn' ? -1 : 1))

  const nodes: ReactNode[] = []
  let cursor = 0

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const start = Math.max(cursor, Math.min(text.length, seg.start))
    const end = Math.max(start, Math.min(text.length, seg.end))
    if (start > cursor) {
      nodes.push(text.slice(cursor, start))
    }
    if (end > start) {
      if (seg.kind === 'fn') {
        nodes.push(
          <sup key={`fn-${i}-${start}`} className="footnote-sup">
            <button
              type="button"
              className="footnote-btn"
              onClick={(e) => {
                e.stopPropagation()
                onClickFootnote(seg.fn)
              }}
              title={`Сноска [${seg.fn.label}]`}
            >
              {/^[*†‡]+$/.test(seg.fn.label) ? seg.fn.label : `[${seg.fn.label}]`}
            </button>
          </sup>
        )
      } else {
        nodes.push(
          <mark
            key={seg.hl.record.id}
            data-hl-id={seg.hl.record.id}
            className={`text-highlight hl-${seg.hl.record.color}`}
            title={seg.hl.record.note || 'Выделенный фрагмент'}
          >
            {text.slice(start, end)}
          </mark>
        )
      }
      cursor = end
    }
  }

  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

function ContinuousEpubReader({
  book,
  settings,
  onSettingsChange,
  onBack,
}: EpubReaderProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const saveTimerRef = useRef<number | null>(null)
  const restoredScrollRef = useRef(false)
  const latestRatioRef = useRef(
    parseScrollBookmark(book.lastLocation) ?? book.progress / 100
  )

  const [parsed, setParsed] = useState<ParsedContinuousEpub | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [progress, setProgress] = useState(book.progress)
  const [activeChapterIdx, setActiveChapterIdx] = useState(0)
  const [activeHeadingLabel, setActiveHeadingLabel] = useState<string>('')
  const [scrollRatio, setScrollRatio] = useState(
    () => parseScrollBookmark(book.lastLocation) ?? book.progress / 100
  )
  const [highlights, setHighlights] = useState<HighlightRecord[]>([])
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null)
  const [activeFootnote, setActiveFootnote] = useState<ActiveFootnotePopup | null>(null)
  const [returnScrollTop, setReturnScrollTop] = useState<number | null>(null)

  const loadHighlights = useCallback(async () => {
    const items = await db.highlights.where('bookId').equals(book.id).sortBy('createdAt')
    setHighlights(items.reverse())
  }, [book.id])

  useEffect(() => {
    let active = true
    void db.highlights
      .where('bookId')
      .equals(book.id)
      .sortBy('createdAt')
      .then((items) => {
        if (active) setHighlights(items.reverse())
      })
    return () => {
      active = false
    }
  }, [book.id])

  useEffect(() => {
    let cancelled = false
    let urlsToRevoke: string[] = []
    restoredScrollRef.current = false

    void (async () => {
      try {
        const result = await parseEpubForContinuousScroll(book.fileData)
        if (cancelled) {
          result.blobUrls.forEach((u) => URL.revokeObjectURL(u))
          return
        }
        urlsToRevoke = result.blobUrls
        setParsed(result)
      } catch (err) {
        console.error('Continuous EPUB parse error:', err)
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    })()

    return () => {
      cancelled = true
      urlsToRevoke.forEach((u) => URL.revokeObjectURL(u))
    }
  }, [book.id, book.fileData])

  const syncVisiblePosition = useCallback(
    (persist: boolean) => {
      const el = scrollRef.current
      if (!el || !parsed) return

      const maxScroll = el.scrollHeight - el.clientHeight
      const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, el.scrollTop / maxScroll)) : 0
      const pct = ratio * 100
      latestRatioRef.current = ratio
      setScrollRatio(ratio)
      setProgress(pct)

      const threshold = el.getBoundingClientRect().top + 110

      // 1. Track active spine section
      const sections = el.querySelectorAll<HTMLElement>('[data-ch-idx]')
      let currentIdx = 0
      for (const sec of sections) {
        if (sec.getBoundingClientRect().top <= threshold) {
          const idx = Number.parseInt(sec.dataset.chIdx ?? '0', 10)
          if (Number.isFinite(idx)) currentIdx = idx
        } else {
          break
        }
      }
      setActiveChapterIdx(currentIdx)

      // 2. Track exact latest visible heading above viewport threshold
      const headings = el.querySelectorAll<HTMLElement>('[data-heading-label]')
      let latestHeading = ''
      for (const h of headings) {
        if (h.getBoundingClientRect().top <= threshold) {
          const lbl = h.dataset.headingLabel?.trim()
          if (lbl) latestHeading = lbl
        } else {
          break
        }
      }
      setActiveHeadingLabel(latestHeading || parsed.chapters[currentIdx]?.title || book.title)

      if (persist) {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = window.setTimeout(() => {
          void db.books.update(book.id, {
            lastLocation: `scrollpos:${ratio.toFixed(5)}`,
            progress: pct,
            lastOpenedAt: Date.now(),
          })
        }, 250)
      }
    },
    [book.id, book.title, parsed]
  )

  // Restore scroll position once chapters mount and immediately sync active chapter label
  useEffect(() => {
    if (!parsed || restoredScrollRef.current) return
    const el = scrollRef.current
    if (!el) return
    restoredScrollRef.current = true
    const savedRatio =
      parseScrollBookmark(book.lastLocation) ??
      (book.progress > 0 ? Math.min(1, book.progress / 100) : 0)

    requestAnimationFrame(() => {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      if (maxScroll > 0 && savedRatio > 0) {
        el.scrollTop = maxScroll * savedRatio
      }
      syncVisiblePosition(false)
    })
  }, [parsed, book.lastLocation, book.progress, syncVisiblePosition])

  // Flush reading progress immediately on app hide / page leave
  useEffect(() => {
    const flushNow = () => {
      const ratio = latestRatioRef.current
      void db.books.update(book.id, {
        lastLocation: `scrollpos:${ratio.toFixed(5)}`,
        progress: ratio * 100,
        lastOpenedAt: Date.now(),
      })
    }
    const onVisChange = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    document.addEventListener('visibilitychange', onVisChange)
    window.addEventListener('pagehide', flushNow)
    return () => {
      document.removeEventListener('visibilitychange', onVisChange)
      window.removeEventListener('pagehide', flushNow)
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
      flushNow()
    }
  }, [book.id])

  const highlightsByKey = useMemo(() => {
    const map = new Map<string, ParsedBlockHighlight[]>()
    for (const hl of highlights) {
      const parsedHl = parseBlockHighlight(hl)
      if (!parsedHl) continue
      const key = `${parsedHl.chapterIndex}:${parsedHl.blockIndex}`
      const list = map.get(key) ?? []
      list.push(parsedHl)
      map.set(key, list)
    }
    return map
  }, [highlights])

  const toc = useMemo<TocItem[]>(() => {
    if (!parsed) return []
    if (parsed.toc.length > 0) return parsed.toc
    return parsed.chapters.map((ch) => ({
      id: `ch-${ch.index}`,
      label: ch.title,
      href: ch.href,
    }))
  }, [parsed])

  const activeChapter = parsed?.chapters[activeChapterIdx]
  const currentLocation = `scrollpos:${scrollRatio.toFixed(5)}`

  const scrollToHrefOrAnchor = useCallback(
    (href?: string, anchor?: string, chapterIdxHint?: number): boolean => {
      const el = scrollRef.current
      if (!el || !parsed) return false

      let ch =
        typeof chapterIdxHint === 'number' ? parsed.chapters[chapterIdxHint] : undefined

      if (!ch && href) {
        const cleanPath = decodeURIComponent(href.split('#')[0].replace(/^\/+/, ''))
        ch = parsed.chapters.find(
          (c) =>
            c.href === cleanPath ||
            c.href.endsWith(`/${cleanPath}`) ||
            cleanPath.endsWith(`/${c.href}`)
        )
      }

      if (anchor) {
        if (ch) {
          const anchorEl = el.querySelector<HTMLElement>(
            `[data-anchor-ids~="${CSS.escape(`${ch.index}:${anchor}`)}"]`
          )
          if (anchorEl) {
            anchorEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
            return true
          }
        }
        const anyAnchorEl = el.querySelector<HTMLElement>(
          `[data-raw-anchors~="${CSS.escape(anchor)}"]`
        )
        if (anyAnchorEl) {
          anyAnchorEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
          return true
        }
      }

      if (ch) {
        const secEl = el.querySelector<HTMLElement>(`[data-ch-idx="${ch.index}"]`)
        if (secEl) {
          secEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
          return true
        }
      }
      return false
    },
    [parsed]
  )

  const handleSelectToc = (href: string) => {
    const [rawPath, hash] = href.split('#')
    scrollToHrefOrAnchor(rawPath, hash ? decodeURIComponent(hash) : undefined)
  }

  const handleFootnoteClick = useCallback(
    (ref: FootnoteRef) => {
      if (!parsed) return

      const entries: Array<{ num?: string; text: string }> = []
      if (ref.targetAnchor && parsed.footnotes[ref.targetAnchor]) {
        entries.push({ num: ref.label, text: parsed.footnotes[ref.targetAnchor] })
      } else {
        for (const num of ref.numbers) {
          const text = parsed.footnotes[`num:${num}`]
          if (text) entries.push({ num, text })
        }
      }

      // Find chapter index if there's a target anchor or matching note block
      let targetChapterIndex: number | undefined
      if (ref.targetHref) {
        const cleanPath = ref.targetHref.replace(/^\/+/, '')
        const matched = parsed.chapters.find(
          (c) =>
            c.href === cleanPath ||
            c.href.endsWith(`/${cleanPath}`) ||
            cleanPath.endsWith(`/${c.href}`)
        )
        targetChapterIndex = matched?.index
      }

      setActiveFootnote({
        label: ref.label,
        entries,
        targetHref: ref.targetHref,
        targetAnchor: ref.targetAnchor,
        targetChapterIndex,
      })
    },
    [parsed]
  )

  const handleJumpToFootnoteSource = () => {
    if (!activeFootnote || !scrollRef.current) return
    const savedTop = scrollRef.current.scrollTop
    const jumped = scrollToHrefOrAnchor(
      activeFootnote.targetHref,
      activeFootnote.targetAnchor,
      activeFootnote.targetChapterIndex
    )
    if (jumped) {
      setReturnScrollTop(savedTop)
    }
    setActiveFootnote(null)
  }

  const handleJumpToBookmark = (loc: string) => {
    const ratio = parseScrollBookmark(loc)
    const el = scrollRef.current
    if (ratio !== null && el) {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
      el.scrollTo({ top: maxScroll * ratio, behavior: 'smooth' })
    }
  }

  const goPrev = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollBy({ top: -el.clientHeight * 0.85, behavior: 'smooth' })
  }, [])

  const goNext = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollBy({ top: el.clientHeight * 0.85, behavior: 'smooth' })
  }, [])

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

    const startBlock = startEl?.closest<HTMLElement>('[data-b-idx]')
    const endBlock = endEl?.closest<HTMLElement>('[data-b-idx]')
    if (!startBlock || !endBlock || startBlock !== endBlock) return

    const chIdx = Number.parseInt(startBlock.dataset.chIdx ?? '', 10)
    const bIdx = Number.parseInt(startBlock.dataset.bIdx ?? '', 10)
    if (!Number.isFinite(chIdx) || !Number.isFinite(bIdx)) return

    const startOffset = getOffsetWithinElement(
      startBlock,
      range.startContainer,
      range.startOffset
    )
    const endOffset = getOffsetWithinElement(
      startBlock,
      range.endContainer,
      range.endOffset
    )
    if (endOffset <= startOffset) return

    setPendingSelection({
      location: `scroll:${chIdx}:${bIdx}:${startOffset}:${endOffset}`,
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
    const markEl = scrollRef.current?.querySelector<HTMLElement>(
      `[data-hl-id="${hl.id}"]`
    )
    markEl?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  return (
    <ReaderShell
      book={book}
      settings={settings}
      onSettingsChange={onSettingsChange}
      onBack={onBack}
      progress={progress}
      currentLocation={currentLocation}
      currentLabel={activeHeadingLabel || activeChapter?.title || book.title}
      toc={toc}
      activeTocHref={activeChapter?.href}
      onSelectToc={handleSelectToc}
      onJumpToBookmark={handleJumpToBookmark}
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
        ref={scrollRef}
        className={`text-reader-scroll font-${settings.fontFamily}`}
        style={{ fontSize: `${settings.fontSize}px` }}
        onScroll={() => syncVisiblePosition(true)}
        onMouseUp={handleTextSelection}
        onTouchEnd={handleTextSelection}
      >
        {isLoading ? (
          <div className="reader-loading">Відкриваю книгу...</div>
        ) : (
          <article className="text-reader-article">
            {parsed?.chapters.map((ch) => {
              const isTitleOnly =
                ch.blocks.length > 0 && ch.blocks.every((b) => b.type === 'heading')
              return (
                <section
                  key={`${ch.index}-${ch.href}`}
                  data-ch-idx={ch.index}
                  className={`chapter-section ${isTitleOnly ? 'chapter-section-title-only' : ''}`}
                >
                  {ch.blocks.map((block, bIdx) => {
                    const hlList = highlightsByKey.get(`${ch.index}:${bIdx}`) ?? []
                    const scopedAnchors = block.anchorIds?.length
                      ? block.anchorIds.map((id) => `${ch.index}:${id}`).join(' ')
                      : undefined
                    const rawAnchors = block.anchorIds?.length
                      ? block.anchorIds.join(' ')
                      : undefined

                    if (block.type === 'image' && block.src) {
                      return (
                        <figure
                          key={bIdx}
                          data-anchor-ids={scopedAnchors}
                          data-raw-anchors={rawAnchors}
                          className="epub-figure"
                        >
                          <img
                            src={block.src}
                            alt={block.alt || ''}
                            className="epub-image"
                            loading="lazy"
                          />
                        </figure>
                      )
                    }

                    if (block.type === 'heading') {
                      const isMajor = (block.level ?? 1) <= 2 || bIdx === 0
                      return (
                        <h2
                          key={bIdx}
                          data-ch-idx={ch.index}
                          data-b-idx={bIdx}
                          data-anchor-ids={scopedAnchors}
                          data-raw-anchors={rawAnchors}
                          data-heading-label={block.text}
                          className={`chapter-heading ${isMajor ? 'chapter-heading-major' : 'chapter-heading-sub'}`}
                        >
                          {renderTextWithHighlightsAndFootnotes(
                            block.text ?? '',
                            hlList,
                            block.footnotes,
                            handleFootnoteClick
                          )}
                        </h2>
                      )
                    }

                    if (block.type === 'quote') {
                      return (
                        <blockquote
                          key={bIdx}
                          data-ch-idx={ch.index}
                          data-b-idx={bIdx}
                          data-anchor-ids={scopedAnchors}
                          data-raw-anchors={rawAnchors}
                          className="epub-quote"
                        >
                          {renderTextWithHighlightsAndFootnotes(
                            block.text ?? '',
                            hlList,
                            block.footnotes,
                            handleFootnoteClick
                          )}
                        </blockquote>
                      )
                    }

                    return (
                      <p
                        key={bIdx}
                        data-ch-idx={ch.index}
                        data-b-idx={bIdx}
                        data-anchor-ids={scopedAnchors}
                        data-raw-anchors={rawAnchors}
                        className="chapter-paragraph"
                      >
                        {renderTextWithHighlightsAndFootnotes(
                          block.text ?? '',
                          hlList,
                          block.footnotes,
                          handleFootnoteClick
                        )}
                      </p>
                    )
                  })}
                </section>
              )
            })}
          </article>
        )}
      </div>

      {activeFootnote && (
        <div className="footnote-popup" role="dialog" aria-label="Сноска">
          <div className="footnote-popup-header">
            <strong>Сноска [{activeFootnote.label}]</strong>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setActiveFootnote(null)}
              title="Закрыть"
            >
              <X size={16} />
            </button>
          </div>

          <div className="footnote-popup-body">
            {activeFootnote.entries.length > 0 ? (
              activeFootnote.entries.map((entry, idx) => (
                <p key={idx} className="footnote-popup-text">
                  {activeFootnote.entries.length > 1 && entry.num && (
                    <strong>[{entry.num}] </strong>
                  )}
                  {entry.text}
                </p>
              ))
            ) : (
              <p className="footnote-popup-text">
                Текст сноски находится в разделе примечаний в конце книги.
              </p>
            )}
          </div>

          {(activeFootnote.targetAnchor || activeFootnote.targetHref) && (
            <div className="footnote-popup-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={handleJumpToFootnoteSource}
              >
                <CornerDownRight size={15} />
                <span>Перейти к сноске в книге</span>
              </button>
            </div>
          )}
        </div>
      )}

      {returnScrollTop !== null && (
        <button
          type="button"
          className="return-reading-pill"
          onClick={() => {
            scrollRef.current?.scrollTo({ top: returnScrollTop, behavior: 'smooth' })
            setReturnScrollTop(null)
          }}
        >
          <ArrowLeft size={15} />
          <span>Вернуться к чтению</span>
        </button>
      )}
    </ReaderShell>
  )
}

function PaginatedEpubReader({
  book,
  settings,
  onSettingsChange,
  onBack,
}: EpubReaderProps) {
  const viewerRef = useRef<HTMLDivElement>(null)
  const renditionRef = useRef<Rendition | null>(null)
  const epubRef = useRef<Book | null>(null)
  const activeContentsRef = useRef<Contents | null>(null)

  const [toc, setToc] = useState<TocItem[]>([])
  const [progress, setProgress] = useState(book.progress)
  const [currentLocation, setCurrentLocation] = useState<string | null>(
    book.lastLocation?.startsWith('epubcfi(') ? book.lastLocation : null
  )
  const [currentLabel, setCurrentLabel] = useState('')
  const [isLoading, setIsLoading] = useState(true)
  const [highlights, setHighlights] = useState<HighlightRecord[]>([])
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null)

  const loadHighlights = useCallback(async () => {
    const items = await db.highlights.where('bookId').equals(book.id).sortBy('createdAt')
    const ordered = items.reverse()
    setHighlights(ordered)
    return ordered
  }, [book.id])

  const applyTheme = useCallback(
    (rendition: Rendition, currentSettings: ReaderSettings) => {
      const colors = THEME_COLORS[currentSettings.theme]
      const fontStack =
        currentSettings.fontFamily === 'serif'
          ? 'Georgia, "Times New Roman", serif'
          : 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'

      rendition.themes.default({
        html: { background: `${colors.bg} !important` },
        body: {
          background: `${colors.bg} !important`,
          color: `${colors.fg} !important`,
          'font-family': `${fontStack} !important`,
          'font-size': `${currentSettings.fontSize}px !important`,
          'line-height': '1.75 !important',
          padding: '16px 24px !important',
        },
        'p, div, span, li': {
          color: `${colors.fg} !important`,
          'font-family': `${fontStack} !important`,
          'line-height': '1.75 !important',
        },
        p: {
          'text-align': 'justify !important',
          hyphens: 'auto !important',
          '-webkit-hyphens': 'auto !important',
        },
        'h1, h2': {
          'text-align': 'center !important',
          'font-weight': '700 !important',
          'font-size': '1.38em !important',
          margin: '1.2em 0 0.7em !important',
        },
        a: { color: `${colors.link} !important` },
      })
    },
    []
  )

  const goPrev = useCallback(() => {
    setPendingSelection(null)
    void renditionRef.current?.prev()
  }, [])

  const goNext = useCallback(() => {
    setPendingSelection(null)
    void renditionRef.current?.next()
  }, [])

  useEffect(() => {
    const container = viewerRef.current
    if (!container) return

    let cancelled = false
    container.innerHTML = ''
    setIsLoading(true)

    const epubBook = ePub(book.fileData.slice(0))
    epubRef.current = epubBook

    const rendition = epubBook.renderTo(container, {
      width: '100%',
      height: '100%',
      flow: 'paginated',
      spread: 'none',
      allowScriptedContent: false,
    })
    renditionRef.current = rendition
    applyTheme(rendition, settings)

    rendition.on('keyup', (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') void rendition.prev()
      if (e.key === 'ArrowRight') void rendition.next()
    })

    rendition.on('selected', (cfiRange: string, contents: Contents) => {
      if (cancelled) return
      const selectedText = contents.window.getSelection()?.toString().trim() ?? ''
      if (!selectedText) return
      activeContentsRef.current = contents
      setPendingSelection({ location: cfiRange, text: selectedText })
    })

    rendition.on(
      'relocated',
      (location: { start?: { cfi?: string; percentage?: number; href?: string } }) => {
        if (cancelled) return
        const cfi = location?.start?.cfi
        if (!cfi) return

        setCurrentLocation(cfi)
        let pct = book.progress
        if (epubBook.locations.length() > 0) {
          pct = epubBook.locations.percentageFromCfi(cfi) * 100
        } else if (typeof location.start?.percentage === 'number') {
          pct = location.start.percentage * 100
        }
        const safePct = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0
        setProgress(safePct)

        const href = location.start?.href
        const navMatch = epubBook.navigation?.toc?.find(
          (item) => href && item.href.split('#')[0] === href.split('#')[0]
        )
        setCurrentLabel(navMatch?.label?.trim() || `${Math.round(safePct)}%`)

        void db.books.update(book.id, {
          lastLocation: cfi,
          progress: safePct,
          lastOpenedAt: Date.now(),
        })
      }
    )

    void (async () => {
      try {
        await epubBook.ready
        if (cancelled) return
        const nav = await epubBook.loaded.navigation
        if (!cancelled && nav?.toc) setToc(flattenToc(nav.toc))

        const initialCfi = book.lastLocation?.startsWith('epubcfi(')
          ? book.lastLocation
          : undefined
        await rendition.display(initialCfi)
        if (cancelled) return

        const savedHighlights = await loadHighlights()
        if (!cancelled) {
          for (const hl of savedHighlights) {
            if (hl.location.startsWith('epubcfi(')) {
              rendition.annotations.add('highlight', hl.location, {}, undefined, 'epub-hl', {
                fill: HIGHLIGHT_FILL[hl.color],
                'fill-opacity': '0.35',
              })
            }
          }
          setIsLoading(false)
        }

        await epubBook.locations.generate(1600)
      } catch (err) {
        console.error('EPUB paginated render error:', err)
        if (!cancelled) setIsLoading(false)
      }
    })()

    return () => {
      cancelled = true
      renditionRef.current = null
      epubRef.current = null
      activeContentsRef.current = null
      try {
        epubBook.destroy()
      } catch {
        // ignore
      }
      container.innerHTML = ''
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id])

  useEffect(() => {
    if (renditionRef.current) applyTheme(renditionRef.current, settings)
  }, [settings, applyTheme])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (e.key === 'ArrowLeft') goPrev()
      if (e.key === 'ArrowRight') goNext()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [goPrev, goNext])

  const handleSaveHighlight = async (color: HighlightColor, note: string) => {
    if (!pendingSelection) return
    const record: HighlightRecord = {
      id: crypto.randomUUID(),
      bookId: book.id,
      location: pendingSelection.location,
      text: pendingSelection.text,
      note: note || undefined,
      color,
      createdAt: Date.now(),
    }
    await db.highlights.add(record)
    renditionRef.current?.annotations.add('highlight', record.location, {}, undefined, 'epub-hl', {
      fill: HIGHLIGHT_FILL[color],
      'fill-opacity': '0.35',
    })
    activeContentsRef.current?.window.getSelection()?.removeAllRanges()
    setPendingSelection(null)
    await loadHighlights()
  }

  const handleDeleteHighlight = async (id: string) => {
    const target = highlights.find((h) => h.id === id)
    await db.highlights.delete(id)
    if (target?.location.startsWith('epubcfi(')) {
      renditionRef.current?.annotations.remove(target.location, 'highlight')
    }
    await loadHighlights()
  }

  return (
    <ReaderShell
      book={book}
      settings={settings}
      onSettingsChange={onSettingsChange}
      onBack={onBack}
      progress={progress}
      currentLocation={currentLocation}
      currentLabel={currentLabel}
      toc={toc}
      onSelectToc={(href) => void renditionRef.current?.display(href)}
      onJumpToBookmark={(cfi) => {
        if (cfi.startsWith('epubcfi(')) void renditionRef.current?.display(cfi)
      }}
      highlights={highlights}
      pendingSelection={pendingSelection}
      onClearPendingSelection={() => {
        activeContentsRef.current?.window.getSelection()?.removeAllRanges()
        setPendingSelection(null)
      }}
      onSaveHighlight={handleSaveHighlight}
      onDeleteHighlight={handleDeleteHighlight}
      onJumpToHighlight={(hl) => {
        if (hl.location.startsWith('epubcfi(')) void renditionRef.current?.display(hl.location)
      }}
      onPrev={goPrev}
      onNext={goNext}
    >
      <div className="epub-stage">
        {isLoading && <div className="reader-loading">Відкриваю книгу...</div>}
        <div ref={viewerRef} className="epub-viewer" />
      </div>
    </ReaderShell>
  )
}

export function EpubReader(props: EpubReaderProps) {
  if (props.settings.readingMode === 'scroll') {
    return <ContinuousEpubReader {...props} />
  }
  return <PaginatedEpubReader {...props} />
}
