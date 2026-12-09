/**
 * Markdown rendering facade for terminal output.
 *
 * Pipeline:
 *   raw markdown
 *   → minimal fence-boundary repair (glued opens / stray closes / unclosed)
 *   → escape `|` inside inline code on table rows (GFM cell pipes)
 *   → marked lexer (partial closing fences trimmed for streaming stability)
 *   → ANSI token renderer
 *
 * Fence repair is intentionally narrow: only cases where an unpaired or glued
 * fence would otherwise swallow subsequent headings/tables/prose as a single
 * code block. Broader glue-normalization (tables/headings/hr) stays off so
 * well-formed model output still renders as-is (pi-aligned).
 */

import type { Token } from 'marked'
import { prepareMarkdownFences } from '../markdown/normalize/fences/index.js'
import { escapePipesInTableInlineCode } from '../markdown/normalize/tables.js'
import { lexMarkdownTokens } from '../markdown/parse/marked.js'
import { formatTokens } from '../markdown/render/ansi.js'

/**
 * Render markdown text to terminal-friendly ANSI output.
 */
export interface MarkdownRenderOptions {
  blockSpacing?: 'normal' | 'compact'
  streaming?: boolean
  columns?: number
}

// ---------------------------------------------------------------------------
// Incremental prefix-lex cache (streaming hot path)
//
// While an assistant reply streams in, `renderMarkdown` is called on every
// paint with a growing prefix of the same document. Lexing the entire 0..N
// string on every frame is O(N²). When a document extends a previously lexed
// safe prefix (closed top-level blocks ending at `\n\n`, balanced code fences
// and math blocks, and no link-reference definitions or list/blockquote
// continuations in the tail), we reuse the cached prefix tokens and lex only
// the growing tail slice — cutting streaming lex work from O(N²) to O(N).
// ---------------------------------------------------------------------------
interface PrefixLexCache {
  rawPrefix: string
  tokens: Token[]
}

let prefixLexCache: PrefixLexCache | null = null

const LINK_REF_DEF_RE = /^ {0,3}\[[^\]\n]+\]:/m
const CONTINUATION_START_RE = /^(?:[ \t]+|[-*+][ \t]|\d+[.)][ \t]|>)/

function hasBalancedBlocks(prefix: string): boolean {
  const lines = prefix.split('\n')
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let inMath: '$$' | '\\[' | null = null

  for (const line of lines) {
    if (fenceChar === null) {
      if (inMath !== null) {
        const closeRe = inMath === '$$' ? /^ {0,3}\$\$[ \t]*$/ : /^ {0,3}\\\][ \t]*$/
        if (closeRe.test(line)) inMath = null
        continue
      }
      const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (fence) {
        const run = fence[1]!
        const info = fence[2]!
        if (run[0] === '~' || !info.includes('`')) {
          fenceChar = run[0] as '`' | '~'
          fenceLen = run.length
          continue
        }
      }
      const mathOpen = /^ {0,3}(\$\$|\\\[)[ \t]*(.*)$/.exec(line)
      if (mathOpen) {
        const delim = mathOpen[1] as '$$' | '\\['
        const rest = mathOpen[2]!
        const closeDelim = delim === '$$' ? '$$' : '\\]'
        if (!rest.includes(closeDelim)) inMath = delim
      }
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
    }
  }
  return fenceChar === null && inMath === null
}

function isSafePrefixToken(token: Token): boolean {
  return token.type !== 'def' && token.type !== 'list' && token.type !== 'blockquote'
}

/**
 * Find the longest safe prefix of `source` (ending at `\n\n`) whose top-level
 * tokens are guaranteed independent of later appended text.
 */
function findSafePrefixSplit(source: string, tokens: Token[]): PrefixLexCache | null {
  if (tokens.length < 2) return null
  // Keep at least the final non-space token in the tail so the actively
  // growing block is never frozen into the cached prefix.
  let lastContent = tokens.length - 1
  while (lastContent > 0 && tokens[lastContent]?.type === 'space') lastContent--
  if (lastContent <= 0) return null

  let offset = 0
  let bestCount = 0
  let bestOffset = 0
  for (let i = 0; i < lastContent; i++) {
    const token = tokens[i]!
    const raw = (token as { raw?: string }).raw
    if (typeof raw !== 'string') return null
    if (!source.startsWith(raw, offset)) return null
    offset += raw.length
    if (!isSafePrefixToken(token)) continue
    if (offset >= 2 && source[offset - 1] === '\n' && source[offset - 2] === '\n') {
      bestCount = i + 1
      bestOffset = offset
    }
  }
  if (bestCount === 0 || bestOffset === 0) return null
  const rawPrefix = source.slice(0, bestOffset)
  if (!hasBalancedBlocks(rawPrefix) || LINK_REF_DEF_RE.test(rawPrefix)) return null
  return { rawPrefix, tokens: tokens.slice(0, bestCount) }
}

function lexSegment(normalized: string): Token[] {
  const lexText = escapePipesInTableInlineCode(prepareMarkdownFences(normalized))
  return lexMarkdownTokens(lexText, normalized)
}

function lexWithPrefixCache(normalized: string): Token[] {
  if (
    prefixLexCache &&
    normalized.length > prefixLexCache.rawPrefix.length &&
    normalized.startsWith(prefixLexCache.rawPrefix)
  ) {
    const tail = normalized.slice(prefixLexCache.rawPrefix.length)
    if (!LINK_REF_DEF_RE.test(tail) && !CONTINUATION_START_RE.test(tail)) {
      const tailTokens = lexSegment(tail)
      const combined = [...prefixLexCache.tokens, ...tailTokens]
      // Advance the cached prefix whenever the tail itself accumulates closed blocks.
      const tailSplit = findSafePrefixSplit(tail, tailTokens)
      if (tailSplit) {
        prefixLexCache = {
          rawPrefix: prefixLexCache.rawPrefix + tailSplit.rawPrefix,
          tokens: [...prefixLexCache.tokens, ...tailSplit.tokens],
        }
      }
      return combined
    }
  }

  const tokens = lexSegment(normalized)
  prefixLexCache = findSafePrefixSplit(normalized, tokens)
  return tokens
}

export function renderMarkdown(text: string, options: MarkdownRenderOptions = {}): string {
  if (!text || text.trim().length === 0) return text

  try {
    // Tabs → spaces (matches pi), then repair fence boundaries and table cell
    // pipes inside inline code before lex.
    const normalized = text.includes('\t') ? text.replace(/\t/g, '   ') : text
    const tokens = lexWithPrefixCache(normalized)
    return formatTokens(tokens, {
      blockSpacing: options.blockSpacing,
      columns: options.columns,
    })
  } catch {
    return text
  }
}

export function renderThinkingMarkdown(
  text: string,
  options: { streaming?: boolean } = {},
): string {
  return renderMarkdown(text, { blockSpacing: 'compact', streaming: options.streaming })
}
