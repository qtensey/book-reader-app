import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  ArrowUpDown,
  BookOpen,
  Cloud,
  CloudCheck,
  Download,
  LayoutGrid,
  List as ListIcon,
  MonitorDown,
  Pencil,
  Play,
  Plus,
  Search,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  db,
  exportProgressBackup,
  importProgressBackup,
  type BookRecord,
  type SyncBackupPayload,
} from '../db'
import { parseUploadedBook } from '../parsers/bookParser'
import { isGoogleConnected } from '../sync/googleDrive'
import { GoogleDriveModal } from './GoogleDriveModal'

interface LibraryProps {
  books: BookRecord[]
  onOpenBook: (book: BookRecord) => void
  onRefresh: () => Promise<void>
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

type SortOption = 'recent' | 'added' | 'title' | 'author' | 'genre' | 'progress'
type FilterShelf = 'all' | 'reading' | 'favorites' | 'unread' | 'finished'
type ViewMode = 'grid' | 'list'

const COVER_GRADIENTS = [
  'linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)',
  'linear-gradient(135deg, #0f766e 0%, #0d9488 100%)',
  'linear-gradient(135deg, #b45309 0%, #d97706 100%)',
  'linear-gradient(135deg, #be123c 0%, #e11d48 100%)',
  'linear-gradient(135deg, #1d4ed8 0%, #2563eb 100%)',
  'linear-gradient(135deg, #4338ca 0%, #6366f1 100%)',
]

function getGradient(title: string): string {
  let hash = 0
  for (let i = 0; i < title.length; i++) {
    hash = title.charCodeAt(i) + ((hash << 5) - hash)
  }
  return COVER_GRADIENTS[Math.abs(hash) % COVER_GRADIENTS.length]
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`
}

export function Library({ books, onOpenBook, onRefresh }: LibraryProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const importInputRef = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<SortOption>('recent')
  const [shelf, setShelf] = useState<FilterShelf>('all')
  const [genreFilter, setGenreFilter] = useState<string>('all')
  const [viewMode, setViewMode] = useState<ViewMode>('grid')
  const [editingBook, setEditingBook] = useState<BookRecord | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editAuthor, setEditAuthor] = useState('')
  const [editGenre, setEditGenre] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const [loadingText, setLoadingText] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [showDriveModal, setShowDriveModal] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null)

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault()
      setInstallPrompt(e as BeforeInstallPromptEvent)
    }
    const onInstalled = () => {
      setInstallPrompt(null)
    }
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onInstalled)
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onInstalled)
    }
  }, [])

  const showToast = (msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((prev) => (prev === msg ? null : prev)), 3500)
  }

  const handleInstallPwa = async () => {
    if (!installPrompt) return
    await installPrompt.prompt()
    const choice = await installPrompt.userChoice
    if (choice.outcome === 'accepted') {
      setInstallPrompt(null)
      showToast('Приложение установлено!')
    }
  }

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return
    const files = Array.from(fileList)
    setLoadingText(`Загружаю книг: ${files.length}...`)
    let added = 0
    const errors: string[] = []

    for (const file of files) {
      try {
        const record = await parseUploadedBook(file)
        await db.books.add(record)
        added++
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Ошибка чтения файла'
        errors.push(`${file.name}: ${message}`)
      }
    }

    setLoadingText(null)
    await onRefresh()

    if (errors.length > 0) {
      showToast(`Добавлено: ${added}. Ошибки: ${errors[0]}`)
    } else if (added > 0) {
      showToast(added === 1 ? 'Книга добавлена в библиотеку' : `Добавлено книг: ${added}`)
    }
  }

  const handleDelete = async (e: React.MouseEvent, book: BookRecord) => {
    e.stopPropagation()
    if (!window.confirm(`Удалить «${book.title}» из библиотеки?`)) return
    await db.books.delete(book.id)
    await db.bookmarks.where('bookId').equals(book.id).delete()
    await db.highlights.where('bookId').equals(book.id).delete()
    await onRefresh()
    showToast('Книга удалена')
  }

  const handleToggleFavorite = async (e: React.MouseEvent, book: BookRecord) => {
    e.stopPropagation()
    await db.books.update(book.id, { favorite: !book.favorite })
    await onRefresh()
  }

  const openEditModal = (e: React.MouseEvent, book: BookRecord) => {
    e.stopPropagation()
    setEditingBook(book)
    setEditTitle(book.title)
    setEditAuthor(book.author)
    setEditGenre(book.genre ?? '')
  }

  const handleSaveEdit = async () => {
    if (!editingBook) return
    await db.books.update(editingBook.id, {
      title: editTitle.trim() || editingBook.title,
      author: editAuthor.trim() || 'Неизвестный автор',
      genre: editGenre.trim() || undefined,
    })
    setEditingBook(null)
    await onRefresh()
    showToast('Данные книги обновлены')
  }

  const handleExportSync = async () => {
    const payload = await exportProgressBackup()
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `listalka-backup-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    showToast('Файл с закладками и заметками скачан')
  }

  const handleImportSync = async (file: File | undefined) => {
    if (!file) return
    try {
      const text = await file.text()
      const payload = JSON.parse(text) as SyncBackupPayload
      const res = await importProgressBackup(payload)
      await onRefresh()
      showToast(
        `Синхронизировано: книг ${res.updatedBooks}, закладок +${res.addedBookmarks}, заметок +${res.addedHighlights}`
      )
    } catch {
      showToast('Не удалось прочитать файл резервной копии')
    }
  }

  const handleDragOver = (e: DragEvent) => {
    e.preventDefault()
    setIsDragging(true)
  }

  const handleDragLeave = (e: DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return
    setIsDragging(false)
  }

  const handleDrop = (e: DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    void handleFiles(e.dataTransfer.files)
  }

  const availableGenres = useMemo(() => {
    const set = new Set<string>()
    for (const b of books) {
      if (b.genre?.trim()) set.add(b.genre.trim())
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'ru'))
  }, [books])

  const lastReadBook = useMemo(() => {
    const opened = books.filter((b) => typeof b.lastOpenedAt === 'number')
    if (opened.length === 0) return null
    return opened.sort((a, b) => (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0))[0]
  }, [books])

  const counts = useMemo(
    () => ({
      all: books.length,
      reading: books.filter((b) => b.progress > 0 && b.progress < 99).length,
      favorites: books.filter((b) => b.favorite).length,
      unread: books.filter((b) => b.progress === 0).length,
      finished: books.filter((b) => b.progress >= 99).length,
    }),
    [books]
  )

  const filteredAndSortedBooks = useMemo(() => {
    const q = search.trim().toLowerCase()
    const filtered = books.filter((b) => {
      if (shelf === 'reading' && !(b.progress > 0 && b.progress < 99)) return false
      if (shelf === 'favorites' && !b.favorite) return false
      if (shelf === 'unread' && b.progress !== 0) return false
      if (shelf === 'finished' && b.progress < 99) return false
      if (genreFilter !== 'all' && (b.genre ?? '') !== genreFilter) return false

      if (!q) return true
      return (
        b.title.toLowerCase().includes(q) ||
        b.author.toLowerCase().includes(q) ||
        (b.genre ?? '').toLowerCase().includes(q) ||
        b.format.includes(q)
      )
    })

    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case 'recent':
          return (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt)
        case 'added':
          return b.addedAt - a.addedAt
        case 'title':
          return a.title.localeCompare(b.title, 'ru')
        case 'author':
          return a.author.localeCompare(b.author, 'ru')
        case 'genre':
          return (a.genre ?? 'яяя').localeCompare(b.genre ?? 'яяя', 'ru')
        case 'progress':
          return b.progress - a.progress
      }
    })
  }, [books, search, shelf, genreFilter, sortBy])

  return (
    <div
      className="library-page"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="library-header">
        <div className="library-brand">
          <div className="brand-icon">
            <BookOpen size={22} />
          </div>
          <div>
            <h1>Листалка</h1>
            <p className="brand-sub">Офлайн-библиотека • EPUB, FB2, TXT</p>
          </div>
        </div>

        <div className="library-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setShowDriveModal(true)}
            title="Синхронізація книг і закладок через Google Диск"
          >
            {isGoogleConnected() ? <CloudCheck size={16} /> : <Cloud size={16} />}
            <span className="hide-sm">Google Диск</span>
          </button>

          {installPrompt && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void handleInstallPwa()}
              title="Установить как приложение на устройство"
            >
              <MonitorDown size={16} />
              <span>Установить</span>
            </button>
          )}

          <button
            type="button"
            className="btn-secondary"
            onClick={handleExportSync}
            title="Скачать закладки и заметки для переноса на другое устройство"
            disabled={books.length === 0}
          >
            <Download size={16} />
            <span className="hide-sm">Экспорт</span>
          </button>

          <button
            type="button"
            className="btn-secondary"
            onClick={() => importInputRef.current?.click()}
            title="Загрузить закладки и заметки с другого устройства"
          >
            <Upload size={16} />
            <span className="hide-sm">Импорт</span>
          </button>

          <button
            type="button"
            className="btn-primary"
            onClick={() => fileInputRef.current?.click()}
          >
            <Plus size={18} />
            <span>
              Добавить<span className="hide-sm"> книгу</span>
            </span>
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept=".epub,.fb2,.txt"
            multiple
            hidden
            onChange={(e) => {
              void handleFiles(e.target.files)
              e.target.value = ''
            }}
          />

          <input
            ref={importInputRef}
            type="file"
            accept=".json"
            hidden
            onChange={(e) => {
              void handleImportSync(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </div>
      </header>

      <main className="library-main">
        {loadingText && <div className="status-banner">{loadingText}</div>}

        {lastReadBook && (
          <section className="continue-card" onClick={() => onOpenBook(lastReadBook)}>
            <div
              className="continue-cover"
              style={
                lastReadBook.coverUrl
                  ? undefined
                  : { background: getGradient(lastReadBook.title) }
              }
            >
              {lastReadBook.coverUrl ? (
                <img src={lastReadBook.coverUrl} alt={lastReadBook.title} />
              ) : (
                <span>{lastReadBook.title.slice(0, 2).toUpperCase()}</span>
              )}
            </div>
            <div className="continue-info">
              <span className="continue-eyebrow">Продолжить чтение</span>
              <h2>{lastReadBook.title}</h2>
              <p>
                {lastReadBook.author}
                {lastReadBook.genre ? ` • ${lastReadBook.genre}` : ''}
              </p>
              <div className="progress-row">
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{
                      width: `${Math.min(100, Math.max(0, lastReadBook.progress))}%`,
                    }}
                  />
                </div>
                <span className="progress-label">{Math.round(lastReadBook.progress)}%</span>
              </div>
            </div>
            <button type="button" className="btn-primary continue-btn">
              <Play size={16} />
              <span>Читать</span>
            </button>
          </section>
        )}

        {books.length > 0 && (
          <section className="library-toolbar">
            <div className="toolbar-top">
              <div className="search-bar">
                <Search size={18} className="search-icon" />
                <input
                  type="search"
                  placeholder="Поиск по названию, автору или жанру..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <div className="toolbar-controls">
                {availableGenres.length > 0 && (
                  <select
                    className="toolbar-select"
                    value={genreFilter}
                    onChange={(e) => setGenreFilter(e.target.value)}
                    aria-label="Фильтр по жанру"
                  >
                    <option value="all">Все жанры</option>
                    {availableGenres.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                )}

                <label className="sort-select-wrap">
                  <ArrowUpDown size={15} className="sort-icon" />
                  <select
                    className="toolbar-select"
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as SortOption)}
                    aria-label="Сортировка"
                  >
                    <option value="recent">По последнему открытию</option>
                    <option value="added">Сначала новые</option>
                    <option value="title">По названию (А–Я)</option>
                    <option value="author">По автору (А–Я)</option>
                    <option value="genre">По жанру</option>
                    <option value="progress">По прогрессу</option>
                  </select>
                </label>

                <div className="view-toggle" role="group" aria-label="Вид библиотеки">
                  <button
                    type="button"
                    className={viewMode === 'grid' ? 'active' : ''}
                    onClick={() => setViewMode('grid')}
                    title="Сетка обложек"
                  >
                    <LayoutGrid size={17} />
                  </button>
                  <button
                    type="button"
                    className={viewMode === 'list' ? 'active' : ''}
                    onClick={() => setViewMode('list')}
                    title="Компактный список"
                  >
                    <ListIcon size={17} />
                  </button>
                </div>
              </div>
            </div>

            <div className="shelf-pills">
              {(
                [
                  ['all', `Все (${counts.all})`],
                  ['reading', `Читаю (${counts.reading})`],
                  ['favorites', `Избранное (${counts.favorites})`],
                  ['unread', `Новые (${counts.unread})`],
                  ['finished', `Прочитано (${counts.finished})`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`shelf-pill ${shelf === id ? 'active' : ''}`}
                  onClick={() => setShelf(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </section>
        )}

        {books.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon">
              <BookOpen size={44} />
            </div>
            <h2>Ваша библиотека пока пуста</h2>
            <p>
              Перетащите сюда файлы <strong>.epub</strong>, <strong>.fb2</strong> или{' '}
              <strong>.txt</strong> — они сохранятся прямо на устройстве и будут доступны
              даже без интернета.
            </p>
            <button
              type="button"
              className="btn-primary btn-lg"
              onClick={() => fileInputRef.current?.click()}
            >
              <Plus size={20} />
              <span>Выбрать книги</span>
            </button>
          </div>
        ) : filteredAndSortedBooks.length === 0 ? (
          <div className="empty-state">
            <h2>Ничего не найдено</h2>
            <p>Попробуйте сбросить фильтры или изменить поисковый запрос.</p>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setSearch('')
                setShelf('all')
                setGenreFilter('all')
              }}
            >
              Сбросить фильтры
            </button>
          </div>
        ) : viewMode === 'grid' ? (
          <div className="books-grid">
            {filteredAndSortedBooks.map((book) => (
              <article
                key={book.id}
                className="book-card"
                onClick={() => onOpenBook(book)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    onOpenBook(book)
                  }
                }}
              >
                <div
                  className="book-cover"
                  style={
                    book.coverUrl
                      ? undefined
                      : { background: getGradient(book.title) }
                  }
                >
                  {book.coverUrl ? (
                    <img src={book.coverUrl} alt={book.title} loading="lazy" />
                  ) : (
                    <div className="book-cover-fallback">
                      <span className="cover-title">{book.title}</span>
                      <span className="cover-author">{book.author}</span>
                    </div>
                  )}
                  <span className="format-badge">{book.format.toUpperCase()}</span>
                  <div className="cover-actions">
                    <button
                      type="button"
                      className={`cover-action-btn ${book.favorite ? 'fav-active' : ''}`}
                      title={book.favorite ? 'Убрать из избранного' : 'В избранное'}
                      onClick={(e) => void handleToggleFavorite(e, book)}
                    >
                      <Star size={14} fill={book.favorite ? 'currentColor' : 'none'} />
                    </button>
                    <button
                      type="button"
                      className="cover-action-btn"
                      title="Редактировать название, автора, жанр"
                      onClick={(e) => openEditModal(e, book)}
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      className="cover-action-btn danger"
                      title="Удалить книгу"
                      onClick={(e) => void handleDelete(e, book)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                <div className="book-meta">
                  <h3 title={book.title}>{book.title}</h3>
                  <p className="book-author" title={book.author}>
                    {book.author}
                  </p>
                  {book.genre && <span className="genre-tag">{book.genre}</span>}
                  <div className="progress-row">
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{
                          width: `${Math.min(100, Math.max(0, book.progress))}%`,
                        }}
                      />
                    </div>
                    <span className="progress-label">{Math.round(book.progress)}%</span>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="books-list">
            {filteredAndSortedBooks.map((book) => (
              <article
                key={book.id}
                className="book-list-item"
                onClick={() => onOpenBook(book)}
                role="button"
                tabIndex={0}
              >
                <div
                  className="list-thumb"
                  style={
                    book.coverUrl
                      ? undefined
                      : { background: getGradient(book.title) }
                  }
                >
                  {book.coverUrl ? (
                    <img src={book.coverUrl} alt={book.title} loading="lazy" />
                  ) : (
                    <span>{book.title.slice(0, 2).toUpperCase()}</span>
                  )}
                </div>

                <div className="list-info">
                  <div className="list-title-row">
                    <h3>{book.title}</h3>
                    <span className="list-format">{book.format.toUpperCase()}</span>
                    {book.genre && <span className="genre-tag">{book.genre}</span>}
                  </div>
                  <p className="book-author">
                    {book.author} • {formatFileSize(book.fileSize)}
                  </p>
                  <div className="progress-row">
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{
                          width: `${Math.min(100, Math.max(0, book.progress))}%`,
                        }}
                      />
                    </div>
                    <span className="progress-label">{Math.round(book.progress)}%</span>
                  </div>
                </div>

                <div className="list-actions">
                  <button
                    type="button"
                    className={`icon-btn ${book.favorite ? 'fav-btn-active' : ''}`}
                    title={book.favorite ? 'Убрать из избранного' : 'В избранное'}
                    onClick={(e) => void handleToggleFavorite(e, book)}
                  >
                    <Star size={17} fill={book.favorite ? 'currentColor' : 'none'} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Редактировать"
                    onClick={(e) => openEditModal(e, book)}
                  >
                    <Pencil size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn danger"
                    title="Удалить"
                    onClick={(e) => void handleDelete(e, book)}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </main>

      {editingBook && (
        <div className="modal-backdrop" onClick={() => setEditingBook(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Редактировать книгу</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setEditingBook(null)}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body">
              <label className="field-label">
                <span>Название</span>
                <input
                  type="text"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                />
              </label>
              <label className="field-label">
                <span>Автор</span>
                <input
                  type="text"
                  value={editAuthor}
                  onChange={(e) => setEditAuthor(e.target.value)}
                />
              </label>
              <label className="field-label">
                <span>Жанр / полка</span>
                <input
                  type="text"
                  placeholder="Например: Фантастика, Учёба, Детектив..."
                  value={editGenre}
                  onChange={(e) => setEditGenre(e.target.value)}
                />
              </label>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setEditingBook(null)}
              >
                Отмена
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleSaveEdit()}
              >
                Сохранить
              </button>
            </div>
          </div>
        </div>
      )}

      {showDriveModal && (
        <GoogleDriveModal
          onClose={() => setShowDriveModal(false)}
          onSynced={onRefresh}
        />
      )}

      {isDragging && (
        <div className="drop-overlay">
          <div className="drop-box">
            <Upload size={42} />
            <p>Отпустите файлы, чтобы добавить книги в библиотеку</p>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
