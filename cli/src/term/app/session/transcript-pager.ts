import stripAnsi from 'strip-ansi'
import type { OutputLine } from '../../../render/output.js'
import type { KeyEvent } from '../../../ui/keys.js'

interface Request { row: number; index: number; request: OutputLine }
export interface PageLayout {
  lines: readonly string[]
  requests: readonly Request[]
  banner: number
  columns: number
  expanded: boolean
  review(start: number, end: number | undefined): string[]
}

/** Pager-local navigation. No query, match, or review text enters the composer,
 * transcript or shared session. Keep the logical row even near the last page. */
export class TranscriptPager {
  private layout?: PageLayout
  private query = ''
  private editing = false
  private matches: number[] = []
  private origin = 0
  private review?: { lines: string[]; turn: number; returnTo: number }
  constructor(public top: number) {}

  get reviewing() { return Boolean(this.review) }
  get lines() { return this.review?.lines ?? this.layout?.lines ?? [] }
  get status() {
    if (this.review) return `Review ${this.review.turn + 1} · Esc back`
    if (this.editing) return `/${this.query}▏ · Enter search · Esc cancel`
    if (this.query) return `/${this.query} · ${this.matches.indexOf(this.top) + 1}/${this.matches.length} · n/N · Esc clear`
    return undefined
  }
  private turnAt(row: number) {
    const page = this.layout!
    return page.requests.findLastIndex(req => req.row + page.banner <= row)
  }
  private reviewAt(turn: number, returnTo: number) {
    const page = this.layout!
    const req = page.requests[turn]
    if (!req) return
    this.review = { lines: page.review(req.index, page.requests[turn + 1]?.index), turn, returnTo }
    this.top = 0
  }
  sync(page: PageLayout) {
    const old = this.layout
    this.layout = page
    if (!old || (old.requests === page.requests && old.banner === page.banner && old.columns === page.columns && old.expanded === page.expanded)) return
    const restore = (row: number) => {
      const previous = old.requests.findLast(r => r.row + old.banner <= row)
      if (!previous) return row
      let index = page.requests.findIndex(r => r.request === previous.request)
      if (index < 0) index = page.requests.findIndex(r => r.request.timestamp === previous.request.timestamp && r.request.text === previous.request.text)
      const req = page.requests[index]
      if (!req) return 0
      const offset = row - old.banner - previous.row
      const next = page.requests[index + 1]
      return Math.min(page.banner + req.row + offset, next ? page.banner + next.row - 1 : page.lines.length - 1)
    }
    this.origin = restore(this.origin)
    const review = this.review
    const scroll = this.top
    this.review = undefined
    this.top = restore(review?.returnTo ?? scroll)
    if (this.query && !this.editing) this.search()
    if (review) {
      this.reviewAt(this.turnAt(this.top), this.top)
      if (this.review) this.top = Math.min(scroll, Math.max(0, this.lines.length - 1))
    }
  }
  private search() {
    this.matches = []
    if (!this.query) return
    const needle = this.query.toLowerCase()
    this.layout!.lines.forEach((line, row) => {
      if (stripAnsi(line).toLowerCase().includes(needle)) this.matches.push(row)
    })
    this.top = this.matches.find(row => row >= this.top) ?? this.matches[0] ?? this.top
  }
  handle(event: KeyEvent): boolean {
    if (!this.layout) return false
    const key = event.type === 'char' ? event.char : event.type === 'shift-char' ? event.char.toUpperCase() : ''
    if (this.review) {
      if (event.type === 'escape' || key === 'q' || key === 'r') {
        this.top = this.review.returnTo
        this.review = undefined
        return true
      }
      return event.type === 'ctrl' && event.key === 'o'
    }
    if (this.editing) {
      if (event.type === 'escape') { this.editing = false; this.query = ''; this.top = this.origin }
      else if (event.type === 'enter') { this.editing = false; this.search() }
      else if (event.type === 'backspace') this.query = [...this.query].slice(0, -1).join('')
      else if (event.type === 'ctrl' && event.key === 'c') return false
      else this.query = (this.query + (event.type === 'paste' ? event.text : key)).replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 200)
      return true
    }
    if (key === '/') {
      this.origin = this.top
      this.editing = true
      this.query = ''
      this.matches = []
    } else if (this.query && event.type === 'escape') {
      this.top = this.origin
      this.query = ''
      this.matches = []
    } else if ((key === 'n' || key === 'N') && this.matches.length) {
      this.top = key === 'n' ? this.matches.find(row => row > this.top) ?? this.matches[0]!
        : this.matches.findLast(row => row < this.top) ?? this.matches.at(-1)!
    } else if (key === '[' || key === ']') {
      const { requests, banner } = this.layout
      const next = key === '[' ? requests.findLast(r => r.row + banner < this.top) ?? requests[0]
        : requests.find(r => r.row + banner > this.top)
      if (next) this.top = next.row + banner
    } else if (key === 'r') this.reviewAt(Math.max(0, this.turnAt(this.top)), this.top)
    else return false
    return true
  }
}
