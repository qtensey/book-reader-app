import ePub from 'epubjs'
import type { BookFormat, BookRecord } from '../db'

export interface ParsedChapter {
  id: string
  title: string
  paragraphs: string[]
}

export interface ParsedTextBook {
  title: string
  author: string
  genre?: string
  coverUrl?: string
  chapters: ParsedChapter[]
  notes?: Record<string, string>
}

const FB2_GENRE_LABELS: Record<string, string> = {
  sf: 'Фантастика',
  sf_fantasy: 'Фэнтези',
  sf_action: 'Боевая фантастика',
  sf_space: 'Космоопера',
  sf_cyberpunk: 'Киберпанк',
  detective: 'Детектив',
  det_classic: 'Классический детектив',
  thriller: 'Триллер',
  prose_classic: 'Классика',
  prose_contemporary: 'Современная проза',
  prose_rus_classic: 'Русская классика',
  love: 'Романтика',
  adventure: 'Приключения',
  nonf_biography: 'Биография',
  sci_psychology: 'Психология',
  sci_history: 'История',
  sci_business: 'Бизнес',
  computers: 'IT и программирование',
  humor: 'Юмор',
  poetry: 'Поэзия',
}

export function detectFormat(fileName: string): BookFormat | null {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.epub')) return 'epub'
  if (lower.endsWith('.fb2')) return 'fb2'
  if (lower.endsWith('.txt')) return 'txt'
  return null
}

function stripExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '').trim() || 'Без названия'
}

function decodeTextBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const utf8Text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)

  // Check XML encoding declaration for FB2 (often windows-1251)
  const xmlEncMatch = utf8Text.slice(0, 250).match(/encoding=["']([^"']+)["']/i)
  if (xmlEncMatch) {
    const enc = xmlEncMatch[1].toLowerCase()
    if (enc !== 'utf-8' && enc !== 'utf8') {
      try {
        return new TextDecoder(enc).decode(bytes)
      } catch {
        // Fallback to utf8Text
      }
    }
  }

  // Heuristic: if UTF-8 produced many replacement characters, try windows-1251
  const replacementCount = (utf8Text.match(/\uFFFD/g) ?? []).length
  if (replacementCount > 10) {
    try {
      return new TextDecoder('windows-1251').decode(bytes)
    } catch {
      return utf8Text
    }
  }

  return utf8Text
}

async function blobUrlToDataUrl(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url)
    const blob = await res.blob()
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onloadend = () => resolve(String(reader.result))
      reader.onerror = () => reject(new Error('Failed to read cover'))
      reader.readAsDataURL(blob)
    })
  } catch {
    return undefined
  }
}

export function parseFb2(buffer: ArrayBuffer, fallbackTitle: string): ParsedTextBook {
  const xmlText = decodeTextBuffer(buffer)
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'application/xml')

  const titleEl = doc.querySelector('title-info > book-title')
  const title = titleEl?.textContent?.trim() || fallbackTitle

  const authorEl = doc.querySelector('title-info > author')
  const authorParts = [
    authorEl?.querySelector('first-name')?.textContent?.trim(),
    authorEl?.querySelector('middle-name')?.textContent?.trim(),
    authorEl?.querySelector('last-name')?.textContent?.trim(),
  ].filter(Boolean)
  const author = authorParts.join(' ') || 'Неизвестный автор'

  const rawGenre = doc.querySelector('title-info > genre')?.textContent?.trim()
  const genre = rawGenre ? FB2_GENRE_LABELS[rawGenre] ?? rawGenre : undefined

  // Index all <binary> assets in FB2 for cover & inline images
  const binaryMap = new Map<string, string>()
  for (const bin of Array.from(doc.querySelectorAll('binary'))) {
    const id = bin.getAttribute('id')
    if (id && bin.textContent) {
      const mime = bin.getAttribute('content-type') || 'image/jpeg'
      const cleanBase64 = bin.textContent.replace(/\s+/g, '')
      binaryMap.set(id, `data:${mime};base64,${cleanBase64}`)
    }
  }

  const resolveFb2Image = (imgEl: Element | null): string | undefined => {
    if (!imgEl) return undefined
    const href =
      imgEl.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      imgEl.getAttribute('l:href') ||
      imgEl.getAttribute('xlink:href') ||
      imgEl.getAttribute('href')
    if (!href) return undefined
    return binaryMap.get(href.replace(/^#/, ''))
  }

  // Extract cover image if present
  const coverUrl = resolveFb2Image(doc.querySelector('title-info > coverpage > image'))

  // Extract chapters from <body> -> <section>
  const body = doc.querySelector('body')
  const chapters: ParsedChapter[] = []

  const extractSection = (section: Element, index: number) => {
    const directChildren = Array.from(section.children)
    const nestedSections = directChildren.filter((el) => el.tagName.toLowerCase() === 'section')

    const titleNode = directChildren.find((el) => el.tagName.toLowerCase() === 'title')
    const chapterTitle =
      titleNode?.textContent?.replace(/\s+/g, ' ').trim() || `Глава ${index + 1}`

    const paragraphs: string[] = []
    for (const child of directChildren) {
      const tag = child.tagName.toLowerCase()
      if (tag === 'image') {
        const imgUrl = resolveFb2Image(child)
        if (imgUrl) paragraphs.push(imgUrl)
      } else if (tag === 'p' || tag === 'subtitle' || tag === 'cite' || tag === 'epigraph') {
        for (const inlineImg of Array.from(child.querySelectorAll('image'))) {
          const imgUrl = resolveFb2Image(inlineImg)
          if (imgUrl) paragraphs.push(imgUrl)
        }
        const text = child.textContent?.replace(/\s+/g, ' ').trim()
        if (text) paragraphs.push(text)
      } else if (tag === 'poem') {
        const lines = Array.from(child.querySelectorAll('v'))
          .map((v) => v.textContent?.trim())
          .filter(Boolean)
          .join('\n')
        if (lines) paragraphs.push(lines)
      }
    }

    if (paragraphs.length > 0) {
      chapters.push({
        id: `ch-${chapters.length}`,
        title: chapterTitle,
        paragraphs,
      })
    }

    nestedSections.forEach((sub, subIdx) => extractSection(sub, subIdx))
  }

  if (body) {
    const topSections = Array.from(body.children).filter(
      (el) => el.tagName.toLowerCase() === 'section'
    )
    if (topSections.length > 0) {
      topSections.forEach((sec, idx) => extractSection(sec, idx))
    } else {
      const allP = Array.from(body.querySelectorAll('p'))
        .map((p) => p.textContent?.replace(/\s+/g, ' ').trim() ?? '')
        .filter(Boolean)
      if (allP.length > 0) {
        chapters.push({ id: 'ch-0', title, paragraphs: allP })
      }
    }
  }

  if (chapters.length === 0) {
    const fallbackText = doc.body?.textContent?.trim() || 'Не удалось прочитать содержимое FB2.'
    chapters.push({ id: 'ch-0', title, paragraphs: [fallbackText] })
  }

  // Extract FB2 footnotes from <body name="notes">
  const notes: Record<string, string> = {}
  const notesBody = doc.querySelector('body[name="notes"]')
  if (notesBody) {
    for (const sec of Array.from(notesBody.querySelectorAll('section'))) {
      const id = sec.getAttribute('id')
      const titleText = sec.querySelector('title')?.textContent?.replace(/\s+/g, ' ').trim()
      const bodyText = Array.from(sec.querySelectorAll('p'))
        .map((p) => p.textContent?.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ')
      const fullText = bodyText || titleText
      if (!fullText) continue
      if (id) notes[id] = fullText
      const numMatch = (titleText || id || '').match(/(\d{1,3})/)
      if (numMatch && !notes[`num:${numMatch[1]}`]) {
        notes[`num:${numMatch[1]}`] = fullText
      }
    }
  }

  return { title, author, genre, coverUrl, chapters, notes }
}

export function parseTxt(buffer: ArrayBuffer, fallbackTitle: string): ParsedTextBook {
  const raw = decodeTextBuffer(buffer).replace(/\r\n/g, '\n')
  const allParagraphs = raw
    .split(/\n{2,}/)
    .map((p) => p.replace(/\n/g, ' ').trim())
    .filter(Boolean)

  // Split large TXT files into comfortable chunks (~80 paragraphs per chapter)
  const chunkSize = 80
  const chapters: ParsedChapter[] = []
  if (allParagraphs.length <= chunkSize) {
    chapters.push({
      id: 'ch-0',
      title: 'Текст книги',
      paragraphs: allParagraphs.length > 0 ? allParagraphs : ['Пустой файл'],
    })
  } else {
    for (let i = 0; i < allParagraphs.length; i += chunkSize) {
      const idx = Math.floor(i / chunkSize)
      chapters.push({
        id: `ch-${idx}`,
        title: `Часть ${idx + 1}`,
        paragraphs: allParagraphs.slice(i, i + chunkSize),
      })
    }
  }

  return {
    title: fallbackTitle,
    author: 'Текстовый документ',
    chapters,
  }
}

export async function parseUploadedBook(file: File): Promise<BookRecord> {
  const format = detectFormat(file.name)
  if (!format) {
    throw new Error('Поддерживаются форматы EPUB, FB2 и TXT')
  }

  const buffer = await file.arrayBuffer()
  const fallbackTitle = stripExtension(file.name)
  let title = fallbackTitle
  let author = 'Неизвестный автор'
  let genre: string | undefined
  let coverUrl: string | undefined

  if (format === 'epub') {
    const book = ePub(buffer.slice(0))
    try {
      await book.ready
      const meta = await book.loaded.metadata
      if (meta.title?.trim()) title = meta.title.trim()
      if (meta.creator?.trim()) author = meta.creator.trim()
      const rawCover = await book.coverUrl()
      if (rawCover) {
        coverUrl = await blobUrlToDataUrl(rawCover)
      }
    } finally {
      book.destroy()
    }
  } else if (format === 'fb2') {
    const parsed = parseFb2(buffer, fallbackTitle)
    title = parsed.title
    author = parsed.author
    genre = parsed.genre
    coverUrl = parsed.coverUrl
  } else {
    const parsed = parseTxt(buffer, fallbackTitle)
    title = parsed.title
    author = parsed.author
  }

  return {
    id: crypto.randomUUID(),
    title,
    author,
    genre,
    favorite: false,
    format,
    fileData: buffer,
    fileSize: file.size,
    coverUrl,
    addedAt: Date.now(),
    progress: 0,
  }
}
