import Dexie, { type EntityTable } from 'dexie'

export type BookFormat = 'epub' | 'fb2' | 'txt'
export type ReaderTheme = 'light' | 'sepia' | 'dark'
export type ReaderFont = 'serif' | 'sans'
export type ReadingMode = 'scroll' | 'paginated'
export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink'

export interface BookRecord {
  id: string
  title: string
  author: string
  genre?: string
  favorite?: boolean
  format: BookFormat
  fileData: ArrayBuffer
  fileSize: number
  coverUrl?: string
  addedAt: number
  lastOpenedAt?: number
  progress: number
  lastLocation?: string
}

export interface BookmarkRecord {
  id: string
  bookId: string
  location: string
  label: string
  note?: string
  createdAt: number
}

export interface HighlightRecord {
  id: string
  bookId: string
  location: string
  text: string
  note?: string
  color: HighlightColor
  createdAt: number
}

export interface ReaderSettings {
  theme: ReaderTheme
  fontSize: number
  fontFamily: ReaderFont
  readingMode: ReadingMode
}

class BookReaderDB extends Dexie {
  books!: EntityTable<BookRecord, 'id'>
  bookmarks!: EntityTable<BookmarkRecord, 'id'>
  highlights!: EntityTable<HighlightRecord, 'id'>

  constructor() {
    super('ListalkaReaderDB')
    this.version(1).stores({
      books: 'id, title, author, format, addedAt, lastOpenedAt',
      bookmarks: 'id, bookId, createdAt',
    })
    this.version(2).stores({
      books: 'id, title, author, format, addedAt, lastOpenedAt',
      bookmarks: 'id, bookId, createdAt',
      highlights: 'id, bookId, createdAt',
    })
  }
}

export const db = new BookReaderDB()

const SETTINGS_KEY = 'listalka_reader_settings'

export const DEFAULT_SETTINGS: ReaderSettings = {
  theme: 'light',
  fontSize: 18,
  fontFamily: 'serif',
  readingMode: 'scroll',
}

export function loadSettings(): ReaderSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return DEFAULT_SETTINGS
    const parsed = JSON.parse(raw) as Partial<ReaderSettings>
    return {
      theme: parsed.theme ?? DEFAULT_SETTINGS.theme,
      fontSize: typeof parsed.fontSize === 'number' ? parsed.fontSize : DEFAULT_SETTINGS.fontSize,
      fontFamily: parsed.fontFamily ?? DEFAULT_SETTINGS.fontFamily,
      readingMode: parsed.readingMode ?? DEFAULT_SETTINGS.readingMode,
    }
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function saveSettings(settings: ReaderSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
}

export interface SyncBackupPayload {
  version: 1 | 2
  exportedAt: number
  booksProgress: Array<{
    title: string
    author: string
    format: BookFormat
    progress: number
    lastLocation?: string
    lastOpenedAt?: number
  }>
  bookmarks: Array<{
    bookTitle: string
    location: string
    label: string
    note?: string
    createdAt: number
  }>
  highlights?: Array<{
    bookTitle: string
    location: string
    text: string
    note?: string
    color: HighlightColor
    createdAt: number
  }>
}

export async function exportProgressBackup(): Promise<SyncBackupPayload> {
  const books = await db.books.toArray()
  const bookmarks = await db.bookmarks.toArray()
  const highlights = await db.highlights.toArray()
  const titleById = new Map(books.map((b) => [b.id, b.title]))

  return {
    version: 2,
    exportedAt: Date.now(),
    booksProgress: books.map((b) => ({
      title: b.title,
      author: b.author,
      format: b.format,
      progress: b.progress,
      lastLocation: b.lastLocation,
      lastOpenedAt: b.lastOpenedAt,
    })),
    bookmarks: bookmarks
      .filter((bm) => titleById.has(bm.bookId))
      .map((bm) => ({
        bookTitle: titleById.get(bm.bookId)!,
        location: bm.location,
        label: bm.label,
        note: bm.note,
        createdAt: bm.createdAt,
      })),
    highlights: highlights
      .filter((hl) => titleById.has(hl.bookId))
      .map((hl) => ({
        bookTitle: titleById.get(hl.bookId)!,
        location: hl.location,
        text: hl.text,
        note: hl.note,
        color: hl.color,
        createdAt: hl.createdAt,
      })),
  }
}

export async function importProgressBackup(payload: SyncBackupPayload): Promise<{
  updatedBooks: number
  addedBookmarks: number
  addedHighlights: number
}> {
  const books = await db.books.toArray()
  const bookByTitle = new Map(books.map((b) => [b.title.toLowerCase(), b]))
  let updatedBooks = 0
  let addedBookmarks = 0
  let addedHighlights = 0

  for (const bp of payload.booksProgress ?? []) {
    const match = bookByTitle.get(bp.title.toLowerCase())
    if (match) {
      await db.books.update(match.id, {
        progress: bp.progress,
        lastLocation: bp.lastLocation,
        lastOpenedAt: bp.lastOpenedAt ?? Date.now(),
      })
      updatedBooks++
    }
  }

  for (const bm of payload.bookmarks ?? []) {
    const match = bookByTitle.get(bm.bookTitle.toLowerCase())
    if (!match) continue
    const existing = await db.bookmarks
      .where('bookId')
      .equals(match.id)
      .filter((item) => item.location === bm.location)
      .first()
    if (!existing) {
      await db.bookmarks.add({
        id: crypto.randomUUID(),
        bookId: match.id,
        location: bm.location,
        label: bm.label,
        note: bm.note,
        createdAt: bm.createdAt,
      })
      addedBookmarks++
    }
  }

  for (const hl of payload.highlights ?? []) {
    const match = bookByTitle.get(hl.bookTitle.toLowerCase())
    if (!match) continue
    const existing = await db.highlights
      .where('bookId')
      .equals(match.id)
      .filter((item) => item.location === hl.location)
      .first()
    if (!existing) {
      await db.highlights.add({
        id: crypto.randomUUID(),
        bookId: match.id,
        location: hl.location,
        text: hl.text,
        note: hl.note,
        color: hl.color ?? 'yellow',
        createdAt: hl.createdAt,
      })
      addedHighlights++
    }
  }

  return { updatedBooks, addedBookmarks, addedHighlights }
}
