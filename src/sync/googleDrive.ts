import {
  db,
  type BookFormat,
  type BookmarkRecord,
  type BookRecord,
  type HighlightRecord,
} from '../db'
import { parseUploadedBook } from '../parsers/bookParser'

const CLIENT_ID_KEY = 'listalka_gdrive_client_id'
const LAST_SYNC_KEY = 'listalka_gdrive_last_sync'
const FOLDER_NAME = 'Листалка — Книги'
const STATE_FILE_NAME = 'library-state.json'
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

interface TokenResponse {
  access_token?: string
  expires_in?: number
  error?: string
}

interface GoogleTokenClient {
  requestAccessToken: (opts?: { prompt?: string }) => void
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string
            scope: string
            callback: (resp: TokenResponse) => void
          }) => GoogleTokenClient
        }
      }
    }
  }
}

interface RemoteBookMeta {
  id: string
  title: string
  author: string
  genre?: string
  favorite?: boolean
  format: BookFormat
  fileSize: number
  addedAt: number
  lastOpenedAt?: number
  progress: number
  lastLocation?: string
  driveFileId: string
  fileName: string
}

interface RemoteLibraryState {
  version: 1
  updatedAt: number
  books: RemoteBookMeta[]
  bookmarks: BookmarkRecord[]
  highlights: HighlightRecord[]
}

export interface SyncResult {
  uploadedBooks: number
  downloadedBooks: number
  syncedBookmarks: number
  syncedHighlights: number
  syncedAt: number
}

let cachedToken: string | null = null
let tokenExpiresAt = 0

export function getSavedClientId(): string {
  return (
    localStorage.getItem(CLIENT_ID_KEY) ||
    (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ||
    ''
  )
}

export function saveClientId(clientId: string): void {
  const trimmed = clientId.trim()
  if (trimmed) {
    localStorage.setItem(CLIENT_ID_KEY, trimmed)
  } else {
    localStorage.removeItem(CLIENT_ID_KEY)
  }
}

export function getLastSyncTime(): number | null {
  const raw = localStorage.getItem(LAST_SYNC_KEY)
  if (!raw) return null
  const num = Number.parseInt(raw, 10)
  return Number.isFinite(num) ? num : null
}

export function isGoogleConnected(): boolean {
  return Boolean(cachedToken && Date.now() < tokenExpiresAt - 30_000)
}

export function disconnectGoogle(): void {
  cachedToken = null
  tokenExpiresAt = 0
}

export async function requestGoogleAccessToken(
  clientId: string,
  interactive = true
): Promise<string> {
  if (cachedToken && Date.now() < tokenExpiresAt - 30_000) {
    return cachedToken
  }

  const oauth2 = window.google?.accounts?.oauth2
  if (!oauth2) {
    throw new Error(
      'Скрипт Google ще не завантажився. Перевірте підключення до інтернету і спробуйте ще раз.'
    )
  }

  return await new Promise<string>((resolve, reject) => {
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error || 'Не вдалося отримати доступ до Google Диску'))
          return
        }
        cachedToken = resp.access_token
        tokenExpiresAt = Date.now() + (resp.expires_in ?? 3600) * 1000
        resolve(resp.access_token)
      },
    })
    client.requestAccessToken({ prompt: interactive ? '' : 'none' })
  })
}

async function driveFetch(
  token: string,
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(url, { ...init, headers })
  if (res.status === 401) {
    disconnectGoogle()
    throw new Error('Сесія Google Диску завершилась. Натисніть «Синхронізувати» ще раз.')
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Помилка Google Drive API (${res.status}): ${text.slice(0, 140)}`)
  }
  return res
}

async function findOrCreateFolder(token: string): Promise<string> {
  const q = encodeURIComponent(
    `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  )
  const listRes = await driveFetch(
    token,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&spaces=drive`
  )
  const listData = (await listRes.json()) as { files?: Array<{ id: string }> }
  if (listData.files && listData.files.length > 0) {
    return listData.files[0].id
  }

  const createRes = await driveFetch(
    token,
    'https://www.googleapis.com/drive/v3/files?fields=id',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    }
  )
  const created = (await createRes.json()) as { id: string }
  return created.id
}

async function findFileInFolder(
  token: string,
  folderId: string,
  fileName: string
): Promise<string | null> {
  const safeName = fileName.replace(/'/g, "\\'")
  const q = encodeURIComponent(
    `name='${safeName}' and '${folderId}' in parents and trashed=false`
  )
  const res = await driveFetch(
    token,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)`
  )
  const data = (await res.json()) as { files?: Array<{ id: string }> }
  return data.files?.[0]?.id ?? null
}

async function uploadMultipartFile(
  token: string,
  metadata: Record<string, unknown>,
  content: Blob,
  existingFileId?: string | null
): Promise<string> {
  const form = new FormData()
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' })
  )
  form.append('file', content)

  const url = existingFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart&fields=id`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id'

  const res = await driveFetch(token, url, {
    method: existingFileId ? 'PATCH' : 'POST',
    body: form,
  })
  const data = (await res.json()) as { id: string }
  return data.id
}

function bookKey(title: string, format: BookFormat): string {
  return `${title.trim().toLowerCase()}::${format}`
}

export async function syncWithGoogleDrive(
  clientId: string,
  onStatus?: (message: string) => void
): Promise<SyncResult> {
  onStatus?.('Авторизація в Google Диску...')
  const token = await requestGoogleAccessToken(clientId, true)

  onStatus?.('Перевіряю папку «Листалка — Книги»...')
  const folderId = await findOrCreateFolder(token)

  const stateFileId = await findFileInFolder(token, folderId, STATE_FILE_NAME)
  let remoteState: RemoteLibraryState = {
    version: 1,
    updatedAt: 0,
    books: [],
    bookmarks: [],
    highlights: [],
  }

  if (stateFileId) {
    onStatus?.('Читаю стан бібліотеки з Google Диску...')
    const stateRes = await driveFetch(
      token,
      `https://www.googleapis.com/drive/v3/files/${stateFileId}?alt=media`
    )
    try {
      remoteState = (await stateRes.json()) as RemoteLibraryState
    } catch {
      // start fresh if corrupted
    }
  }

  const localBooks = await db.books.toArray()
  const localBookmarks = await db.bookmarks.toArray()
  const localHighlights = await db.highlights.toArray()

  const remoteByKey = new Map<string, RemoteBookMeta>()
  const remoteById = new Map<string, RemoteBookMeta>()
  for (const rb of remoteState.books ?? []) {
    remoteByKey.set(bookKey(rb.title, rb.format), rb)
    remoteById.set(rb.id, rb)
  }

  const localByKey = new Map<string, BookRecord>()
  const localById = new Map<string, BookRecord>()
  for (const lb of localBooks) {
    localByKey.set(bookKey(lb.title, lb.format), lb)
    localById.set(lb.id, lb)
  }

  let uploadedBooks = 0
  let downloadedBooks = 0
  const mergedBooksMeta: RemoteBookMeta[] = []
  const remoteIdToLocalId = new Map<string, string>()

  // 1. Process local books (upload missing ones, merge progress with remote)
  for (const lb of localBooks) {
    const remoteMatch = remoteById.get(lb.id) ?? remoteByKey.get(bookKey(lb.title, lb.format))
    let driveFileId = remoteMatch?.driveFileId
    const safeFileName = `${lb.title.replace(/[\\/:*?"<>|]/g, '_')}.${lb.format}`

    if (!driveFileId) {
      onStatus?.(`Завантажую на Диск: «${lb.title}»...`)
      driveFileId = await uploadMultipartFile(
        token,
        { name: safeFileName, parents: [folderId] },
        new Blob([lb.fileData], { type: 'application/octet-stream' })
      )
      uploadedBooks++
    }

    // Merge reading progress (keep most recently opened)
    let mergedProgress = lb.progress
    let mergedLocation = lb.lastLocation
    let mergedLastOpened = lb.lastOpenedAt
    let mergedFavorite = lb.favorite
    let mergedGenre = lb.genre

    if (remoteMatch) {
      remoteIdToLocalId.set(remoteMatch.id, lb.id)
      if ((remoteMatch.lastOpenedAt ?? 0) > (lb.lastOpenedAt ?? 0)) {
        mergedProgress = remoteMatch.progress
        mergedLocation = remoteMatch.lastLocation
        mergedLastOpened = remoteMatch.lastOpenedAt
        await db.books.update(lb.id, {
          progress: mergedProgress,
          lastLocation: mergedLocation,
          lastOpenedAt: mergedLastOpened,
        })
      }
      if (!mergedGenre && remoteMatch.genre) {
        mergedGenre = remoteMatch.genre
        await db.books.update(lb.id, { genre: mergedGenre })
      }
      if (mergedFavorite === undefined && remoteMatch.favorite !== undefined) {
        mergedFavorite = remoteMatch.favorite
        await db.books.update(lb.id, { favorite: mergedFavorite })
      }
    }

    mergedBooksMeta.push({
      id: lb.id,
      title: lb.title,
      author: lb.author,
      genre: mergedGenre,
      favorite: mergedFavorite,
      format: lb.format,
      fileSize: lb.fileSize,
      addedAt: lb.addedAt,
      lastOpenedAt: mergedLastOpened,
      progress: mergedProgress,
      lastLocation: mergedLocation,
      driveFileId,
      fileName: remoteMatch?.fileName || safeFileName,
    })
  }

  // 2. Download books present on Google Drive but missing locally
  for (const rb of remoteState.books ?? []) {
    const existsLocally =
      localById.has(rb.id) || localByKey.has(bookKey(rb.title, rb.format))
    if (existsLocally) continue

    onStatus?.(`Завантажую з Диску: «${rb.title}»...`)
    try {
      const fileRes = await driveFetch(
        token,
        `https://www.googleapis.com/drive/v3/files/${rb.driveFileId}?alt=media`
      )
      const arrayBuffer = await fileRes.arrayBuffer()
      const file = new File([arrayBuffer], rb.fileName || `${rb.title}.${rb.format}`)
      const parsed = await parseUploadedBook(file)

      const newRecord: BookRecord = {
        ...parsed,
        id: rb.id,
        title: rb.title,
        author: rb.author,
        genre: rb.genre ?? parsed.genre,
        favorite: rb.favorite ?? false,
        addedAt: rb.addedAt,
        lastOpenedAt: rb.lastOpenedAt,
        progress: rb.progress,
        lastLocation: rb.lastLocation,
      }
      await db.books.put(newRecord)
      remoteIdToLocalId.set(rb.id, rb.id)
      mergedBooksMeta.push(rb)
      downloadedBooks++
    } catch (err) {
      console.error(`Failed to download book ${rb.title}:`, err)
      mergedBooksMeta.push(rb)
    }
  }

  // 3. Merge bookmarks (union by id)
  const mergedBookmarksMap = new Map<string, BookmarkRecord>()
  for (const bm of localBookmarks) {
    mergedBookmarksMap.set(bm.id, bm)
  }
  for (const rbm of remoteState.bookmarks ?? []) {
    const mappedBookId = remoteIdToLocalId.get(rbm.bookId) ?? rbm.bookId
    if (!mergedBookmarksMap.has(rbm.id)) {
      const normalized = { ...rbm, bookId: mappedBookId }
      await db.bookmarks.put(normalized)
      mergedBookmarksMap.set(normalized.id, normalized)
    }
  }

  // 4. Merge highlights (union by id)
  const mergedHighlightsMap = new Map<string, HighlightRecord>()
  for (const hl of localHighlights) {
    mergedHighlightsMap.set(hl.id, hl)
  }
  for (const rhl of remoteState.highlights ?? []) {
    const mappedBookId = remoteIdToLocalId.get(rhl.bookId) ?? rhl.bookId
    if (!mergedHighlightsMap.has(rhl.id)) {
      const normalized = { ...rhl, bookId: mappedBookId }
      await db.highlights.put(normalized)
      mergedHighlightsMap.set(normalized.id, normalized)
    }
  }

  // 5. Save merged library-state.json back to Google Drive
  onStatus?.('Зберігаю синхронізований стан...')
  const nextState: RemoteLibraryState = {
    version: 1,
    updatedAt: Date.now(),
    books: mergedBooksMeta,
    bookmarks: Array.from(mergedBookmarksMap.values()),
    highlights: Array.from(mergedHighlightsMap.values()),
  }

  await uploadMultipartFile(
    token,
    stateFileId
      ? { name: STATE_FILE_NAME }
      : { name: STATE_FILE_NAME, parents: [folderId] },
    new Blob([JSON.stringify(nextState, null, 2)], { type: 'application/json' }),
    stateFileId
  )

  const syncedAt = Date.now()
  localStorage.setItem(LAST_SYNC_KEY, String(syncedAt))

  return {
    uploadedBooks,
    downloadedBooks,
    syncedBookmarks: mergedBookmarksMap.size,
    syncedHighlights: mergedHighlightsMap.size,
    syncedAt,
  }
}
