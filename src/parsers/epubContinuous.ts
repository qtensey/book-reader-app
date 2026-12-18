import ePub, { type NavItem } from 'epubjs'
import type { TocItem } from '../components/ReaderShell'

export interface FootnoteRef {
  start: number
  end: number
  label: string
  numbers: string[]
  targetHref?: string
  targetAnchor?: string
}

export interface EpubBlock {
  type: 'heading' | 'paragraph' | 'quote' | 'image'
  text?: string
  level?: number
  src?: string
  alt?: string
  anchorIds?: string[]
  footnotes?: FootnoteRef[]
}

export interface EpubContinuousChapter {
  index: number
  href: string
  title: string
  blocks: EpubBlock[]
}

export interface ParsedContinuousEpub {
  chapters: EpubContinuousChapter[]
  toc: TocItem[]
  footnotes: Record<string, string>
  blobUrls: string[]
}

function normalizePath(path: string): string {
  try {
    return decodeURIComponent(path).replace(/^\/+/, '').split('#')[0]
  } catch {
    return path.replace(/^\/+/, '').split('#')[0]
  }
}

function resolveRelativeHref(baseHref: string, relative: string): string {
  try {
    const url = new URL(relative, `https://epub.local/${normalizePath(baseHref)}`)
    return decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  } catch {
    return relative.replace(/^\/+/, '')
  }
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

const XLINK_NS = 'http://www.w3.org/1999/xlink'

interface ZipFileEntry {
  name: string
  dir?: boolean
  async: (type: 'uint8array') => Promise<Uint8Array>
}

interface EpubArchiveLike {
  zip?: {
    files?: Record<string, ZipFileEntry>
    file?: (name: string) => ZipFileEntry | null
  }
}

function getImageSrc(el: Element): string {
  return (
    el.getAttribute('src') ||
    el.getAttributeNS(XLINK_NS, 'href') ||
    el.getAttribute('xlink:href') ||
    el.getAttribute('l:href') ||
    el.getAttribute('href') ||
    ''
  ).trim()
}

function findNestedImages(el: Element): Element[] {
  return Array.from(el.getElementsByTagName('*')).filter((node) => {
    const t = (node.localName || node.tagName).toLowerCase()
    return t === 'img' || t === 'image'
  })
}

function guessImageMime(path: string): string {
  const ext = path.split('?')[0].split('#')[0].split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'svg':
      return 'image/svg+xml'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    default:
      return 'image/jpeg'
  }
}

async function resolveImageUrl(
  book: ReturnType<typeof ePub>,
  baseHref: string,
  rawSrc: string,
  blobUrls: string[],
  imageCache: Map<string, string>
): Promise<string | null> {
  if (!rawSrc) return null
  if (rawSrc.startsWith('data:') || rawSrc.startsWith('http://') || rawSrc.startsWith('https://')) {
    return rawSrc
  }

  const cleanRaw = rawSrc.split('#')[0].split('?')[0].trim()
  if (!cleanRaw) return null

  const archive = (book as unknown as { archive?: EpubArchiveLike }).archive
  const zip = archive?.zip
  if (!zip) return null

  const resolvedFromBase = resolveRelativeHref(baseHref, cleanRaw)
  const bookWithPath = book as unknown as {
    canonical?: (path: string) => string
    path?: { resolve?: (path: string) => string }
  }

  const candidatePaths = new Set<string>()
  const addCandidate = (p?: string | null) => {
    if (!p) return
    const stripped = p.replace(/^\/+/, '')
    if (stripped) candidatePaths.add(stripped)
    try {
      const decoded = decodeURIComponent(stripped)
      if (decoded) candidatePaths.add(decoded)
    } catch {
      // ignore invalid URI encoding
    }
  }

  addCandidate(resolvedFromBase)
  addCandidate(cleanRaw)
  try {
    addCandidate(bookWithPath.canonical?.(resolvedFromBase))
  } catch {
    // ignore
  }
  try {
    addCandidate(bookWithPath.path?.resolve?.(resolvedFromBase))
  } catch {
    // ignore
  }
  try {
    addCandidate(bookWithPath.canonical?.(cleanRaw))
  } catch {
    // ignore
  }

  let entry: ZipFileEntry | null = null

  // 1. Direct lookup in JSZip
  for (const candidate of candidatePaths) {
    const found = zip.file?.(candidate)
    if (found && !found.dir) {
      entry = found
      break
    }
  }

  // 2. Case-insensitive path / suffix / basename fallback across all ZIP entries
  if (!entry && zip.files) {
    const allEntries = Object.values(zip.files).filter((f) => !f.dir)
    const lowerCandidates = Array.from(candidatePaths).map((c) => c.toLowerCase())

    entry =
      allEntries.find((f) => {
        const lowerName = f.name.replace(/^\/+/, '').toLowerCase()
        return lowerCandidates.some(
          (cand) => lowerName === cand || lowerName.endsWith(`/${cand}`)
        )
      }) ?? null

    if (!entry) {
      const targetBasename = resolvedFromBase.split('/').pop()?.toLowerCase()
      if (targetBasename) {
        entry =
          allEntries.find(
            (f) => f.name.split('/').pop()?.toLowerCase() === targetBasename
          ) ?? null
      }
    }
  }

  if (!entry) return null

  const cached = imageCache.get(entry.name)
  if (cached) return cached

  try {
    const bytes = await entry.async('uint8array')
    const blob = new Blob([bytes.slice()], { type: guessImageMime(entry.name) })
    const url = URL.createObjectURL(blob)
    imageCache.set(entry.name, url)
    blobUrls.push(url)
    return url
  } catch {
    return null
  }
}

function collectAnchorIds(el: Element): string[] {
  const ids = new Set<string>()
  const ownId = el.getAttribute('id') || el.getAttribute('name')
  if (ownId) ids.add(ownId)
  for (const child of Array.from(el.querySelectorAll('[id], [name]'))) {
    const cid = child.getAttribute('id') || child.getAttribute('name')
    if (cid) ids.add(cid)
  }
  return Array.from(ids)
}

const MAJOR_CLASS_RE =
  /(?:^|[\s_-])(title\d*|heading\d*|chapter|part|header|book-title|section-title)(?:$|[\s_-])/i
const SUB_CLASS_RE = /(?:^|[\s_-])(subtitle\d*|subhead|subheading)(?:$|[\s_-])/i
const CHAPTER_TEXT_RE =
  /^(часть|глава|раздел|розділ|книга|введение|вступ|предисловие|передмова|эпилог|епілог|пролог|послесловие|післямова|приложение|додаток|заключение|висновок|примечания|примітки|сноски|chapter|part|prologue|epilogue|introduction|preface|notes)(\s+[\dIVXLCDMivxlcdm]+)?(\b|[.:—–-]|$)/i

const FOOTNOTE_LINK_TEXT_RE = /^\[?\s*\d{1,3}(?:\s*[,;–-]\s*\d{1,3})*\s*\]?$|^[*†‡]+$/
const INLINE_BRACKET_FOOTNOTE_RE = /\[\s*(\d{1,3}(?:\s*[,;–-]\s*\d{1,3})*)\s*\]/g

function normalizeHeadingText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

function getHeadingLevelByClass(el: Element): number | null {
  const cls = el.getAttribute('class') || ''
  if (!cls) return null
  if (SUB_CLASS_RE.test(cls)) return 3
  if (MAJOR_CLASS_RE.test(cls)) return 1
  return null
}

function isLikelyHeadingText(text: string, tocTitles: Set<string>): boolean {
  if (!text || text.length > 140) return false
  const norm = normalizeHeadingText(text)
  if (tocTitles.has(norm)) return true
  if (text.length <= 90 && CHAPTER_TEXT_RE.test(text) && !/[;]$/.test(text)) {
    return true
  }
  return false
}

function extractNumbers(label: string): string[] {
  const matches = label.match(/\d{1,3}/g)
  return matches ? Array.from(new Set(matches)) : []
}

function isFootnoteAnchor(aEl: Element, text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 18) return false
  const epubType = aEl.getAttribute('epub:type') || aEl.getAttribute('type') || ''
  const role = aEl.getAttribute('role') || ''
  const cls = aEl.getAttribute('class') || ''
  if (
    /noteref|footnote|endnote/i.test(epubType) ||
    /doc-noteref/i.test(role) ||
    /note|footnote|endnote|fnref/i.test(cls)
  ) {
    return true
  }
  if (aEl.closest('sup') && FOOTNOTE_LINK_TEXT_RE.test(trimmed)) {
    return true
  }
  return FOOTNOTE_LINK_TEXT_RE.test(trimmed)
}

function extractTextAndFootnotes(
  el: Element,
  baseHref: string
): { text: string; footnotes: FootnoteRef[] } {
  let raw = ''
  const rawRefs: FootnoteRef[] = []

  const appendText = (s: string) => {
    raw += s
  }

  const walkInline = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      appendText(node.textContent ?? '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const child = node as Element
    const tag = child.tagName.toLowerCase()
    if (tag === 'script' || tag === 'style') return
    if (tag === 'br') {
      appendText(' ')
      return
    }

    if (tag === 'a') {
      const linkText = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
      const href = child.getAttribute('href') || ''
      if (linkText && isFootnoteAnchor(child, linkText)) {
        const start = raw.length
        appendText(linkText)
        const end = raw.length

        let targetHref: string | undefined
        let targetAnchor: string | undefined
        if (href) {
          const [pathPart, hashPart] = href.split('#')
          targetAnchor = hashPart ? decodeURIComponent(hashPart) : undefined
          targetHref = pathPart ? resolveRelativeHref(baseHref, pathPart) : normalizePath(baseHref)
        }

        rawRefs.push({
          start,
          end,
          label: linkText.replace(/^\[|\]$/g, '').trim(),
          numbers: extractNumbers(linkText),
          targetHref,
          targetAnchor,
        })
        return
      }
    }

    if (tag === 'sup' && !child.querySelector('a')) {
      const supText = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (supText && FOOTNOTE_LINK_TEXT_RE.test(supText)) {
        const start = raw.length
        appendText(supText)
        const end = raw.length
        rawRefs.push({
          start,
          end,
          label: supText.replace(/^\[|\]$/g, '').trim(),
          numbers: extractNumbers(supText),
        })
        return
      }
    }

    for (const grand of Array.from(child.childNodes)) {
      walkInline(grand)
    }
  }

  for (const child of Array.from(el.childNodes)) {
    walkInline(child)
  }

  // Collapse whitespace cleanly while remapping footnote offsets
  let normalized = ''
  const indexMap = new Int32Array(raw.length + 1)
  let inSpace = false
  let started = false

  for (let i = 0; i < raw.length; i++) {
    indexMap[i] = normalized.length
    const ch = raw[i]
    if (/\s/.test(ch)) {
      if (started && !inSpace) {
        normalized += ' '
        inSpace = true
      }
    } else {
      normalized += ch
      inSpace = false
      started = true
    }
  }
  indexMap[raw.length] = normalized.length
  const text = normalized.trimEnd()

  const footnotes: FootnoteRef[] = []
  for (const ref of rawRefs) {
    const start = Math.min(text.length, indexMap[ref.start] ?? 0)
    const end = Math.min(text.length, indexMap[ref.end] ?? start)
    if (end > start) {
      footnotes.push({ ...ref, start, end })
    }
  }

  // Also detect plain inline bracketed footnotes like [4] or [4, 6] not already covered by <a>/<sup>
  INLINE_BRACKET_FOOTNOTE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_BRACKET_FOOTNOTE_RE.exec(text)) !== null) {
    const mStart = match.index
    const mEnd = mStart + match[0].length
    const overlaps = footnotes.some((f) => !(mEnd <= f.start || mStart >= f.end))
    if (overlaps) continue
    // Ignore if it's at the very start of a footnote definition like "[4] Текст сноски..."
    if (mStart === 0) continue
    footnotes.push({
      start: mStart,
      end: mEnd,
      label: match[1].trim(),
      numbers: extractNumbers(match[1]),
    })
  }

  footnotes.sort((a, b) => a.start - b.start)
  return { text, footnotes }
}

function findTocTitleForHref(
  cleanHref: string,
  tocEntries: Array<{ path: string; title: string }>
): string | undefined {
  for (const entry of tocEntries) {
    if (
      entry.path === cleanHref ||
      cleanHref.endsWith(`/${entry.path}`) ||
      entry.path.endsWith(`/${cleanHref}`)
    ) {
      return entry.title
    }
  }
  return undefined
}

export async function parseEpubForContinuousScroll(
  buffer: ArrayBuffer
): Promise<ParsedContinuousEpub> {
  const book = ePub(buffer.slice(0))
  const blobUrls: string[] = []
  const imageCache = new Map<string, string>()
  const footnotes: Record<string, string> = {}

  try {
    await book.ready
    const nav = await book.loaded.navigation
    const toc = nav?.toc ? flattenToc(nav.toc) : []

    const tocEntries: Array<{ path: string; title: string }> = []
    const tocTitlesSet = new Set<string>()
    for (const item of toc) {
      const cleanLabel = item.label.replace(/^—\s*/g, '').trim()
      if (cleanLabel) tocTitlesSet.add(normalizeHeadingText(cleanLabel))
      const path = normalizePath(item.href)
      if (path && !tocEntries.some((e) => e.path === path)) {
        tocEntries.push({ path, title: cleanLabel })
      }
    }

    const spineItems =
      (
        book.spine as unknown as {
          spineItems?: Array<{
            href: string
            canonical?: string
            load: (loader: unknown) => Promise<Document | Element>
            unload?: () => void
          }>
        }
      ).spineItems ?? []

    const chapters: EpubContinuousChapter[] = []
    let lastKnownTitle = ''

    for (let i = 0; i < spineItems.length; i++) {
      const item = spineItems[i]
      if (!item) continue

      let loaded: Document | Element | null = null
      try {
        loaded = await item.load(book.load.bind(book))
      } catch {
        continue
      }

      const root =
        loaded && 'body' in loaded && loaded.body
          ? loaded.body
          : loaded instanceof Element
            ? loaded.querySelector('body') || loaded
            : null
      if (!root) continue

      const cleanHref = normalizePath(item.href)
      const imageBaseHref = normalizePath(item.canonical || item.href)
      const isNotesSection = /note|footnote|endnote|prim|snosk/i.test(cleanHref)

      // Pre-collect explicit footnote containers (<aside epub:type="footnote"> or elements with note-like ids)
      for (const noteEl of Array.from(root.querySelectorAll('[id]'))) {
        const id = noteEl.getAttribute('id')
        if (!id) continue
        const epubType = noteEl.getAttribute('epub:type') || ''
        const cls = noteEl.getAttribute('class') || ''
        const looksLikeNote =
          /footnote|endnote|note/i.test(epubType) ||
          /footnote|endnote|note/i.test(cls) ||
          /^(n|note|fn|footnote|endnote|p|prim)[_-]?\d+$/i.test(id) ||
          isNotesSection
        if (looksLikeNote) {
          const noteText = noteEl.textContent?.replace(/\s+/g, ' ').trim()
          if (noteText && noteText.length > 2 && noteText.length < 4000) {
            footnotes[id] = noteText
            const numMatch = id.match(/(\d+)$/)
            if (numMatch && !footnotes[`num:${numMatch[1]}`]) {
              footnotes[`num:${numMatch[1]}`] = noteText
            }
          }
        }
      }

      const blocks: EpubBlock[] = []

      const walk = async (
        el: Element,
        inheritedHeadingLevel: number | null = null
      ): Promise<void> => {
        const tag = (el.localName || el.tagName).toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'nav' || tag === 'head' || tag === 'title') return

        const ownHeadingLevel = getHeadingLevelByClass(el)
        const headingLevel = ownHeadingLevel ?? inheritedHeadingLevel

        if (tag === 'img' || tag === 'image') {
          const rawSrc = getImageSrc(el)
          const resolvedUrl = await resolveImageUrl(
            book,
            imageBaseHref,
            rawSrc,
            blobUrls,
            imageCache
          )
          if (resolvedUrl) {
            blocks.push({
              type: 'image',
              src: resolvedUrl,
              alt: el.getAttribute('alt') || '',
              anchorIds: collectAnchorIds(el),
            })
          }
          return
        }

        if (/^h[1-6]$/.test(tag)) {
          const imgs = findNestedImages(el)
          for (const img of imgs) {
            const resolvedUrl = await resolveImageUrl(
              book,
              imageBaseHref,
              getImageSrc(img),
              blobUrls,
              imageCache
            )
            if (resolvedUrl) {
              blocks.push({
                type: 'image',
                src: resolvedUrl,
                alt: img.getAttribute('alt') || '',
              })
            }
          }
          const text = el.textContent?.replace(/\s+/g, ' ').trim()
          if (text) {
            blocks.push({
              type: 'heading',
              level: Number.parseInt(tag[1], 10),
              text,
              anchorIds: collectAnchorIds(el),
            })
          }
          return
        }

        // Handle FB2-converted <div class="title"><p>...</p></div> as a single heading
        if (
          (tag === 'div' || tag === 'header') &&
          ownHeadingLevel !== null &&
          findNestedImages(el).length === 0
        ) {
          const text = el.textContent?.replace(/\s+/g, ' ').trim()
          if (text && text.length <= 220) {
            blocks.push({
              type: 'heading',
              level: ownHeadingLevel,
              text,
              anchorIds: collectAnchorIds(el),
            })
            return
          }
        }

        if (tag === 'blockquote') {
          const imgs = findNestedImages(el)
          for (const img of imgs) {
            const resolvedUrl = await resolveImageUrl(
              book,
              imageBaseHref,
              getImageSrc(img),
              blobUrls,
              imageCache
            )
            if (resolvedUrl) {
              blocks.push({
                type: 'image',
                src: resolvedUrl,
                alt: img.getAttribute('alt') || '',
              })
            }
          }
          const { text, footnotes: blockRefs } = extractTextAndFootnotes(el, item.href)
          if (text) {
            blocks.push({
              type: 'quote',
              text,
              anchorIds: collectAnchorIds(el),
              footnotes: blockRefs.length > 0 ? blockRefs : undefined,
            })
          }
          return
        }

        if (tag === 'p' || tag === 'li' || tag === 'pre') {
          const imgs = findNestedImages(el)
          for (const img of imgs) {
            const resolvedUrl = await resolveImageUrl(
              book,
              imageBaseHref,
              getImageSrc(img),
              blobUrls,
              imageCache
            )
            if (resolvedUrl) {
              blocks.push({
                type: 'image',
                src: resolvedUrl,
                alt: img.getAttribute('alt') || '',
              })
            }
          }

          const { text, footnotes: blockRefs } = extractTextAndFootnotes(el, item.href)
          const anchors = collectAnchorIds(el)

          if (text) {
            // Index footnote definitions by anchor ID and leading number if in notes section
            for (const aid of anchors) {
              if (!footnotes[aid] && text.length < 4000) {
                footnotes[aid] = text
              }
            }
            const leadingNum = text.match(/^\[?(\d{1,3})\]?[.)\s]+(.+)$/)
            if (leadingNum && (isNotesSection || anchors.length > 0)) {
              if (!footnotes[`num:${leadingNum[1]}`]) {
                footnotes[`num:${leadingNum[1]}`] = text
              }
            }

            if (headingLevel !== null && text.length <= 220) {
              blocks.push({
                type: 'heading',
                level: headingLevel,
                text,
                anchorIds: anchors,
              })
            } else if (tag === 'p' && isLikelyHeadingText(text, tocTitlesSet)) {
              blocks.push({
                type: 'heading',
                level: 1,
                text,
                anchorIds: anchors,
              })
            } else {
              blocks.push({
                type: 'paragraph',
                text,
                anchorIds: anchors,
                footnotes: blockRefs.length > 0 ? blockRefs : undefined,
              })
            }
          }
          return
        }

        const children = Array.from(el.children)
        if (children.length === 0) {
          const { text, footnotes: blockRefs } = extractTextAndFootnotes(el, item.href)
          if (text) {
            if (headingLevel !== null || isLikelyHeadingText(text, tocTitlesSet)) {
              blocks.push({
                type: 'heading',
                level: headingLevel ?? 1,
                text,
                anchorIds: collectAnchorIds(el),
              })
            } else {
              blocks.push({
                type: 'paragraph',
                text,
                anchorIds: collectAnchorIds(el),
                footnotes: blockRefs.length > 0 ? blockRefs : undefined,
              })
            }
          }
          return
        }

        for (const child of children) {
          await walk(child, headingLevel)
        }
      }

      await walk(root)

      if (blocks.length > 0) {
        const tocTitle = findTocTitleForHref(cleanHref, tocEntries)
        const firstHeading = blocks.find((b) => b.type === 'heading')?.text
        // Never invent fake "Глава N" from technical spine index:
        // prefer TOC title, then real heading, then inherit previous chapter title (for split chapters).
        const chapterTitle =
          tocTitle || firstHeading || lastKnownTitle || `Раздел ${chapters.length + 1}`

        if (tocTitle || firstHeading) {
          lastKnownTitle = tocTitle || firstHeading || lastKnownTitle
        }

        chapters.push({
          index: chapters.length,
          href: cleanHref,
          title: chapterTitle,
          blocks,
        })
      }

      item.unload?.()
    }

    return { chapters, toc, footnotes, blobUrls }
  } finally {
    book.destroy()
  }
}
