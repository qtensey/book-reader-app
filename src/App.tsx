import { useCallback, useEffect, useState } from 'react'
import {
  db,
  loadSettings,
  saveSettings,
  type BookRecord,
  type ReaderSettings,
} from './db'
import { EpubReader } from './components/EpubReader'
import { Library } from './components/Library'
import { TextReader } from './components/TextReader'
import {
  getSavedClientId,
  isGoogleConnected,
  syncWithGoogleDrive,
} from './sync/googleDrive'

export function App() {
  const [books, setBooks] = useState<BookRecord[]>([])
  const [activeBookId, setActiveBookId] = useState<string | null>(null)
  const [settings, setSettings] = useState<ReaderSettings>(() => loadSettings())

  const refreshBooks = useCallback(async () => {
    const all = await db.books.toArray()
    all.sort((a, b) => (b.lastOpenedAt ?? b.addedAt) - (a.lastOpenedAt ?? a.addedAt))
    setBooks(all)
  }, [])

  useEffect(() => {
    void refreshBooks()
  }, [refreshBooks])

  const handleSettingsChange = (next: ReaderSettings) => {
    setSettings(next)
    saveSettings(next)
  }

  const handleOpenBook = async (book: BookRecord) => {
    await db.books.update(book.id, { lastOpenedAt: Date.now() })
    await refreshBooks()
    setActiveBookId(book.id)
  }

  const handleBackToLibrary = async () => {
    setActiveBookId(null)
    await refreshBooks()
    const clientId = getSavedClientId()
    if (clientId && isGoogleConnected()) {
      void syncWithGoogleDrive(clientId)
        .then(() => refreshBooks())
        .catch(() => {
          // ignore background sync errors when offline
        })
    }
  }

  const activeBook = activeBookId
    ? books.find((b) => b.id === activeBookId) ?? null
    : null

  useEffect(() => {
    const themeColor = activeBook
      ? settings.theme === 'dark'
        ? '#1e293b'
        : settings.theme === 'sepia'
          ? '#ede1c6'
          : '#f8fafc'
      : '#ffffff'

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
    if (meta) meta.content = themeColor
    document.documentElement.style.backgroundColor = themeColor
    document.body.style.backgroundColor = activeBook ? themeColor : '#f8fafc'
  }, [activeBook, settings.theme])

  if (activeBook) {
    if (activeBook.format === 'epub') {
      return (
        <EpubReader
          book={activeBook}
          settings={settings}
          onSettingsChange={handleSettingsChange}
          onBack={() => void handleBackToLibrary()}
        />
      )
    }

    return (
      <TextReader
        book={activeBook}
        settings={settings}
        onSettingsChange={handleSettingsChange}
        onBack={() => void handleBackToLibrary()}
      />
    )
  }

  return (
    <Library
      books={books}
      onOpenBook={(b) => void handleOpenBook(b)}
      onRefresh={refreshBooks}
    />
  )
}

export default App
