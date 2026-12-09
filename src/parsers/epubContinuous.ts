import ePub, { type NavItem } from 'epubjs'
import type { TocItem } from '../components/ReaderShell'

export interface EpubBlock {
  type: 'heading' | 'paragraph' | 'quote' | 'image'
  text?: string
  level?: number
  src?: string
  alt?: string
  anchorIds?: string[]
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
  blobUrls: string[]
}

function normalizePath(path: string): string {
  return path.replace(/^\/+/, '').split('#')[0]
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

async function resolveImageUrl(
  book: ReturnType<typeof ePub>,
  baseHref: string,
  rawSrc: string,
  blobUrls: string[]
): Promise<string | null> {
  if (!rawSrc) return null
  if (rawSrc.startsWith('data:') || rawSrc.startsWith('http')) return rawSrc

  const resolved = resolveRelativeHref(baseHref, rawSrc)
  const candidates = [
    `/${resolved}`,
    resolved,
    rawSrc.startsWith('/') ? rawSrc : `/${rawSrc}`,
  ]

  const archive = (book as unknown as {
    archive?: { createUrl?: (url: string, options?: { base64?: boolean }) => Promise<string> }
  }).archive

  if (!archive?.createUrl) return null

  for (const candidate of candidates) {
    try {
      const url = await archive.createUrl(candidate)
      if (url) {
        blobUrls.push(url)
        return url
      }
    } catch {
      // try next candidate
    }
  }
  return null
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

export async function parseEpubForContinuousScroll(
  buffer: ArrayBuffer
): Promise<ParsedContinuousEpub> {
  const book = ePub(buffer.slice(0))
  const blobUrls: string[] = []

  try {
    await book.ready
    const nav = await book.loaded.navigation
    const toc = nav?.toc ? flattenToc(nav.toc) : []

    const tocTitleByHref = new Map<string, string>()
    for (const item of toc) {
      const key = normalizePath(item.href)
      if (!tocTitleByHref.has(key)) {
        tocTitleByHref.set(key, item.label.replace(/^—\s*/g, '').trim())
      }
    }

    const spineItems =
      (
        book.spine as unknown as {
          spineItems?: Array<{
            href: string
            load: (loader: unknown) => Promise<Document | Element>
            unload?: () => void
          }>
        }
      ).spineItems ?? []

    const chapters: EpubContinuousChapter[] = []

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
            ? loaded
            : null
      if (!root) continue

      const blocks: EpubBlock[] = []

      const walk = async (el: Element): Promise<void> => {
        const tag = el.tagName.toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'nav') return

        if (tag === 'img' || tag === 'image') {
          const rawSrc =
            el.getAttribute('src') ||
            el.getAttribute('xlink:href') ||
            el.getAttribute('href') ||
            ''
          const resolvedUrl = await resolveImageUrl(book, item.href, rawSrc, blobUrls)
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

        if (tag === 'blockquote') {
          const text = el.textContent?.replace(/\s+/g, ' ').trim()
          if (text) {
            blocks.push({
              type: 'quote',
              text,
              anchorIds: collectAnchorIds(el),
            })
          }
          return
        }

        if (tag === 'p' || tag === 'li' || tag === 'pre') {
          // Check if paragraph wraps an image
          const imgs = Array.from(el.querySelectorAll('img, image'))
          for (const img of imgs) {
            const rawSrc =
              img.getAttribute('src') ||
              img.getAttribute('xlink:href') ||
              img.getAttribute('href') ||
              ''
            const resolvedUrl = await resolveImageUrl(book, item.href, rawSrc, blobUrls)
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
              type: 'paragraph',
              text,
              anchorIds: collectAnchorIds(el),
            })
          }
          return
        }

        const children = Array.from(el.children)
        if (children.length === 0) {
          const text = el.textContent?.replace(/\s+/g, ' ').trim()
          if (text) {
            blocks.push({
              type: 'paragraph',
              text,
              anchorIds: collectAnchorIds(el),
            })
          }
          return
        }

        for (const child of children) {
          await walk(child)
        }
      }

      await walk(root)

      if (blocks.length > 0) {
        const cleanHref = normalizePath(item.href)
        const firstHeading = blocks.find((b) => b.type === 'heading')?.text
        const chapterTitle =
          tocTitleByHref.get(cleanHref) || firstHeading || `Глава ${chapters.length + 1}`

        chapters.push({
          index: chapters.length,
          href: cleanHref,
          title: chapterTitle,
          blocks,
        })
      }

      item.unload?.()
    }

    return { chapters, toc, blobUrls }
  } finally {
    book.destroy()
  }
}
