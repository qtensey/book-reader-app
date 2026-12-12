import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Bookmark,
  BookmarkPlus,
  ChevronLeft,
  ChevronRight,
  Highlighter,
  List,
  Trash2,
  Type,
  X,
} from 'lucide-react'
import {
  db,
  type BookmarkRecord,
  type BookRecord,
  type HighlightColor,
  type HighlightRecord,
  type ReaderFont,
  type ReaderSettings,
  type ReaderTheme,
  type ReadingMode,
} from '../db'

export interface TocItem {
  id: string
  label: string
  href: string
}

export interface PendingSelection {
  location: string
  text: string
}

interface ReaderShellProps {
  book: BookRecord
  settings: ReaderSettings
  onSettingsChange: (next: ReaderSettings) => void
  onBack: () => void
  progress: number
  currentLocation: string | null
  currentLabel: string
  toc: TocItem[]
  activeTocHref?: string
  onSelectToc: (href: string) => void
  onJumpToBookmark: (location: string) => void
  highlights: HighlightRecord[]
  pendingSelection: PendingSelection | null
  onClearPendingSelection: () => void
  onSaveHighlight: (color: HighlightColor, note: string) => Promise<void>
  onDeleteHighlight: (id: string) => Promise<void>
  onJumpToHighlight: (highlight: HighlightRecord) => void
  onPrev: () => void
  onNext: () => void
  children: ReactNode
}

const HIGHLIGHT_COLORS: Array<{ id: HighlightColor; label: string; hex: string }> = [
  { id: 'yellow', label: 'Жовтий', hex: '#fde047' },
  { id: 'green', label: 'Зелений', hex: '#86efac' },
  { id: 'blue', label: 'Синій', hex: '#93c5fd' },
  { id: 'pink', label: 'Рожевий', hex: '#f9a8d4' },
]

export function ReaderShell({
  book,
  settings,
  onSettingsChange,
  onBack,
  progress,
  currentLocation,
  currentLabel,
  toc,
  activeTocHref,
  onSelectToc,
  onJumpToBookmark,
  highlights,
  pendingSelection,
  onClearPendingSelection,
  onSaveHighlight,
  onDeleteHighlight,
  onJumpToHighlight,
  onPrev,
  onNext,
  children,
}: ReaderShellProps) {
  const [drawer, setDrawer] = useState<
    'none' | 'toc' | 'bookmarks' | 'highlights' | 'appearance'
  >('none')
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([])
  const [noteInput, setNoteInput] = useState('')
  const [highlightNote, setHighlightNote] = useState('')
  const [highlightColor, setHighlightColor] = useState<HighlightColor>('yellow')
  const [toast, setToast] = useState<string | null>(null)

  const loadBookmarks = async () => {
    const items = await db.bookmarks
      .where('bookId')
      .equals(book.id)
      .sortBy('createdAt')
    setBookmarks(items.reverse())
  }

  useEffect(() => {
    let active = true
    void db.bookmarks
      .where('bookId')
      .equals(book.id)
      .sortBy('createdAt')
      .then((items) => {
        if (active) setBookmarks(items.reverse())
      })
    return () => {
      active = false
    }
  }, [book.id])

  const showToast = (msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((prev) => (prev === msg ? null : prev)), 2500)
  }

  const handleAddBookmark = async () => {
    if (!currentLocation) {
      showToast('Зачекайте, книга ще завантажується')
      return
    }
    const item: BookmarkRecord = {
      id: crypto.randomUUID(),
      bookId: book.id,
      location: currentLocation,
      label: currentLabel || `${Math.round(progress)}%`,
      note: noteInput.trim() || undefined,
      createdAt: Date.now(),
    }
    await db.bookmarks.add(item)
    setNoteInput('')
    await loadBookmarks()
    showToast('Закладку збережено')
  }

  const handleDeleteBookmark = async (id: string) => {
    await db.bookmarks.delete(id)
    await loadBookmarks()
  }

  const handleConfirmHighlight = async () => {
    await onSaveHighlight(highlightColor, highlightNote.trim())
    setHighlightNote('')
    showToast('Виділення та нотатку збережено')
  }

  const setTheme = (theme: ReaderTheme) => onSettingsChange({ ...settings, theme })
  const setFontFamily = (fontFamily: ReaderFont) =>
    onSettingsChange({ ...settings, fontFamily })
  const setReadingMode = (readingMode: ReadingMode) =>
    onSettingsChange({ ...settings, readingMode })
  const changeFontSize = (delta: number) =>
    onSettingsChange({
      ...settings,
      fontSize: Math.min(30, Math.max(13, settings.fontSize + delta)),
    })

  return (
    <div className={`reader-shell theme-${settings.theme}`}>
      <header className="reader-topbar">
        <div className="reader-topbar-inner">
          <button type="button" className="icon-btn" onClick={onBack} title="До бібліотеки">
            <ArrowLeft size={20} />
          </button>

          <div className="reader-title-wrap">
            <h2 className="reader-title">{book.title}</h2>
            <span className="reader-sub">{currentLabel || book.author}</span>
          </div>

          <div className="reader-controls">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void handleAddBookmark()}
              title="Швидка закладка"
            >
              <BookmarkPlus size={20} />
            </button>
            <button
              type="button"
              className={`icon-btn ${drawer === 'highlights' ? 'active' : ''}`}
              onClick={() => setDrawer(drawer === 'highlights' ? 'none' : 'highlights')}
              title="Виділення та нотатки"
            >
              <Highlighter size={20} />
            </button>
            <button
              type="button"
              className={`icon-btn ${drawer === 'bookmarks' ? 'active' : ''}`}
              onClick={() => setDrawer(drawer === 'bookmarks' ? 'none' : 'bookmarks')}
              title="Закладки"
            >
              <Bookmark size={20} />
            </button>
            <button
              type="button"
              className={`icon-btn ${drawer === 'toc' ? 'active' : ''}`}
              onClick={() => setDrawer(drawer === 'toc' ? 'none' : 'toc')}
              title="Зміст"
            >
              <List size={20} />
            </button>
            <button
              type="button"
              className={`icon-btn ${drawer === 'appearance' ? 'active' : ''}`}
              onClick={() => setDrawer(drawer === 'appearance' ? 'none' : 'appearance')}
              title="Вигляд"
            >
              <Type size={20} />
            </button>
          </div>
        </div>
      </header>

      <div className="reader-body">{children}</div>

      {pendingSelection && (
        <div className="highlight-popover" role="dialog" aria-label="Додати виділення">
          <div className="highlight-popover-header">
            <span className="highlight-popover-title">Виділити фрагмент</span>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setHighlightNote('')
                onClearPendingSelection()
              }}
              title="Закрити"
            >
              <X size={16} />
            </button>
          </div>

          <blockquote className="highlight-quote">
            «{pendingSelection.text.slice(0, 180)}
            {pendingSelection.text.length > 180 ? '…' : ''}»
          </blockquote>

          <div className="color-picker-row">
            {HIGHLIGHT_COLORS.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`color-dot ${highlightColor === c.id ? 'selected' : ''}`}
                style={{ background: c.hex }}
                title={c.label}
                onClick={() => setHighlightColor(c.id)}
              />
            ))}
          </div>

          <div className="highlight-note-row">
            <input
              type="text"
              placeholder="Додати нотатку (необов'язково)..."
              value={highlightNote}
              onChange={(e) => setHighlightNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleConfirmHighlight()
              }}
            />
            <button
              type="button"
              className="btn-primary"
              onClick={() => void handleConfirmHighlight()}
            >
              Зберегти
            </button>
          </div>
        </div>
      )}

      <footer className="reader-bottombar">
        <div className="reader-bottombar-inner">
          <button type="button" className="nav-btn" onClick={onPrev}>
            <ChevronLeft size={20} />
            <span>Назад</span>
          </button>

          <div className="reader-progress-wrap">
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
              />
            </div>
            <span className="progress-text">{Math.round(progress)}%</span>
          </div>

          <button type="button" className="nav-btn" onClick={onNext}>
            <span>Далі</span>
            <ChevronRight size={20} />
          </button>
        </div>
      </footer>

      {drawer !== 'none' && (
        <div className="drawer-backdrop" onClick={() => setDrawer('none')}>
          <aside className="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <h3>
                {drawer === 'toc' && 'Зміст'}
                {drawer === 'bookmarks' && `Закладки (${bookmarks.length})`}
                {drawer === 'highlights' && `Нотатки (${highlights.length})`}
                {drawer === 'appearance' && 'Налаштування читання'}
              </h3>
              <button type="button" className="icon-btn" onClick={() => setDrawer('none')}>
                <X size={20} />
              </button>
            </div>

            {drawer === 'toc' && (
              <div className="drawer-content">
                {toc.length === 0 ? (
                  <p className="drawer-empty">Зміст відсутній</p>
                ) : (
                  <ul className="toc-list">
                    {toc.map((item) => {
                      const isActive =
                        !!activeTocHref &&
                        (item.href === activeTocHref ||
                          item.href.split('#')[0] === activeTocHref.split('#')[0])
                      const isSubItem = item.label.startsWith('— ')
                      return (
                        <li key={item.id}>
                          <button
                            type="button"
                            className={`toc-item-btn ${isSubItem ? 'toc-sub' : 'toc-major'} ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              onSelectToc(item.href)
                              setDrawer('none')
                            }}
                          >
                            {item.label}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}

            {drawer === 'highlights' && (
              <div className="drawer-content">
                {highlights.length === 0 ? (
                  <p className="drawer-empty">
                    Виділіть будь-яке слово або речення в тексті книги — з&apos;явиться панель
                    для вибору кольору та додавання нотатки.
                  </p>
                ) : (
                  <ul className="bookmark-list">
                    {highlights.map((hl) => (
                      <li key={hl.id} className="bookmark-item">
                        <button
                          type="button"
                          className="bookmark-jump"
                          onClick={() => {
                            onJumpToHighlight(hl)
                            setDrawer('none')
                          }}
                        >
                          <span className={`highlight-chip hl-${hl.color}`}>
                            «{hl.text}»
                          </span>
                          {hl.note && <span className="bookmark-note">{hl.note}</span>}
                          <span className="bookmark-date">
                            {new Date(hl.createdAt).toLocaleString('uk-UA', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger"
                          title="Видалити виділення"
                          onClick={() => void onDeleteHighlight(hl.id)}
                        >
                          <Trash2 size={16} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {drawer === 'bookmarks' && (
              <div className="drawer-content">
                <div className="bookmark-form">
                  <input
                    type="text"
                    placeholder="Нотатка до закладки (необов'язково)"
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleAddBookmark()
                    }}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => void handleAddBookmark()}
                  >
                    Зберегти
                  </button>
                </div>

                {bookmarks.length === 0 ? (
                  <p className="drawer-empty">
                    Закладок поки немає. Натисніть кнопку вище, щоб запам&apos;ятати поточну
                    сторінку.
                  </p>
                ) : (
                  <ul className="bookmark-list">
                    {bookmarks.map((bm) => (
                      <li key={bm.id} className="bookmark-item">
                        <button
                          type="button"
                          className="bookmark-jump"
                          onClick={() => {
                            onJumpToBookmark(bm.location)
                            setDrawer('none')
                          }}
                        >
                          <strong>{bm.label}</strong>
                          {bm.note && <span className="bookmark-note">{bm.note}</span>}
                          <span className="bookmark-date">
                            {new Date(bm.createdAt).toLocaleString('uk-UA', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn danger"
                          title="Видалити закладку"
                          onClick={() => void handleDeleteBookmark(bm.id)}
                        >
                          <Trash2 size={16} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {drawer === 'appearance' && (
              <div className="drawer-content settings-panel">
                <div className="setting-group">
                  <label>Тема</label>
                  <div className="segmented">
                    {(
                      [
                        ['light', 'Світла'],
                        ['sepia', 'Сепія'],
                        ['dark', 'Темна'],
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={settings.theme === value ? 'active' : ''}
                        onClick={() => setTheme(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="setting-group">
                  <label>Розмір шрифту ({settings.fontSize}px)</label>
                  <div className="font-size-row">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => changeFontSize(-2)}
                    >
                      A−
                    </button>
                    <span className="font-size-preview">{settings.fontSize}px</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => changeFontSize(2)}
                    >
                      A+
                    </button>
                  </div>
                </div>

                <div className="setting-group">
                  <label>Режим чтения</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={settings.readingMode === 'scroll' ? 'active' : ''}
                      onClick={() => setReadingMode('scroll')}
                    >
                      Скролл
                    </button>
                    <button
                      type="button"
                      className={settings.readingMode === 'paginated' ? 'active' : ''}
                      onClick={() => setReadingMode('paginated')}
                    >
                      По страницам
                    </button>
                  </div>
                </div>

                <div className="setting-group">
                  <label>Шрифт</label>
                  <div className="segmented">
                    <button
                      type="button"
                      className={settings.fontFamily === 'serif' ? 'active' : ''}
                      onClick={() => setFontFamily('serif')}
                    >
                      Книжковий (Serif)
                    </button>
                    <button
                      type="button"
                      className={settings.fontFamily === 'sans' ? 'active' : ''}
                      onClick={() => setFontFamily('sans')}
                    >
                      Сучасний (Sans)
                    </button>
                  </div>
                </div>
              </div>
            )}
          </aside>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
