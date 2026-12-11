import { promptInput } from '../../commands/skill/invocation.js'
import type { TaskSession } from '../../features/task/session.js'
import type { ContentBlock } from '../../native/index.js'
import type { BackgroundTerminals } from '../app/background/background-terminals.js'
import { busySubmissionAction } from '../app/queue/busy-submission.js'
import type { createQueueEdit } from '../app/queue/queue-edit.js'
import type { ManualCompaction } from '../app/run/manual-compaction.js'
import type { PromptSuggestion } from '../app/suggestion/index.js'
import { formatLogPaths } from '../command-handlers.js'
import type { RendererTrace } from '../diagnostics/renderer-trace.js'
import type { ScreenLog } from '../diagnostics/screen-log.js'
import type { RunController } from './run.js'
import type { ComposerController } from './composer.js'
import { currentQueueTarget, type PendingQueue } from '../app/queue/pending-queue.js'
import { draftImageIds, type PendingImages } from '../app/composer/pending-images.js'
import { errorText } from '../../ui/format.js'
import type { ComposerSnapshot } from '../app/composer/snapshot.js'
import { formatImageRef, parsePasteRefs } from '../input/paste_refs.js'
import type { ScrollbackController } from './scrollback.js'
import type { SessionController } from './session.js'
import type { SessionTranscriptSync } from '../app/session/session-sync.js'
import type { PeerSessionSync } from '../app/session/peer-sync.js'
import type { RemoteImage } from '../../features/remote/protocol.js'
import type { SlashController } from './slash.js'
import type { ReplState } from './state.js'
import { getEditorText } from '../input/editor.js'
import type { RenderDiagnostics } from '../screen/render-diagnostics.js'
import type { TermRenderer } from '../screen/renderer.js'

/** What this controller needs from the host. Looked up lazily on every use. */
export interface SubmitDeps {
  readonly composer: ComposerController
  readonly pendingQueue: PendingQueue
  readonly pendingImages: PendingImages
  readonly backgroundTerminals: BackgroundTerminals
  readonly allocPasteId: () => number
  readonly buildImageContentBlocks: () => { blocks: ContentBlock[]; resolvedIds: Set<number>; } | null
  readonly clearAll: () => void
  readonly getDisplayText: () => string
  readonly getExpandedText: (resolvedImageIds?: Set<number> | undefined) => string
  readonly getHistoryText: () => string
  readonly manualCompaction: ManualCompaction
  readonly queueEdit: ReturnType<typeof createQueueEdit>
  readonly queueLifecycle: import('../app/queue/queue-lifecycle.js').QueueLifecycle
  readonly renderDiagnostics: RenderDiagnostics
  readonly renderer: TermRenderer
  readonly rendererTrace: RendererTrace
  readonly runCtl: RunController
  readonly saveInputHistory: (text: string) => void
  readonly screenLog: ScreenLog
  readonly scrollback: ScrollbackController
  readonly sessionCtl?: Pick<SessionController, 'handleSessionSearch'>
  readonly sessionSync?: Pick<SessionTranscriptSync, 'syncNow'>
  readonly peerSync?: Pick<PeerSessionSync, 'hasPeers' | 'forwardPrompt'>
  readonly slashCtl: SlashController
  readonly suggestions: PromptSuggestion
  readonly taskSession: TaskSession
}

export interface SubmitController {
  handleLoadingEnter(): void
  submitDraft(): void
  enqueueDraft(): void
  submitConversationText(text: string, mode: 'send' | 'steer' | 'queue', images?: readonly { mimeType: string; data: string }[], modelText?: string, phoneDraftId?: string): void
}

/** Enter on the composer: submits a draft when idle; steers, queues or blocks it while a turn runs. */
export function createSubmitController(st: ReplState, deps: SubmitDeps): SubmitController {
  /** Both composers use the same queue transaction. A phone prompt has its own
   * recoverable snapshot; it never borrows or clears the terminal draft. */
  function attachPrompt(input: Parameters<PendingQueue['accept']>[0], sequence?: number) {
    const entry = deps.pendingQueue.accept(input, sequence)
    try { if (st.streamRef) deps.pendingQueue.attach(st.streamRef) }
    catch (err) {
      if (!entry.native) deps.pendingQueue.remove(entry, entry.version)
      throw err
    }
  }

  // Commit the same queue handoff for both composers. Only a steer releases a foreground
  // shell or task_output wait; neither submission interrupts or starts a second turn.
  function finishQueuedPrompt(queue: 'steering' | 'follow_up') {
    deps.suggestions.cancel()
    deps.queueLifecycle.reconcile()
    deps.queueLifecycle.dispatchNext()
    if (queue === 'steering' && st.streamRef) deps.backgroundTerminals.reclaimTurnForMessage()
    deps.renderer.requestRender()
  }

  function extractPeerPayload(text: string, contentJson?: string): { text: string; images?: RemoteImage[] } {
    if (!contentJson) return { text }
    try {
      const blocks = JSON.parse(contentJson) as unknown
      if (!Array.isArray(blocks)) return { text }
      const texts: string[] = []
      const images: RemoteImage[] = []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
        else if (b.type === 'image' && typeof b.mimeType === 'string' && b.source && typeof b.source === 'object') {
          const src = b.source as Record<string, unknown>
          if (src.type === 'base64' && typeof src.data === 'string') {
            images.push({ mimeType: b.mimeType as RemoteImage['mimeType'], data: src.data })
          }
        }
      }
      return { text: texts.join('\n') || text, ...(images.length ? { images } : {}) }
    } catch {
      return { text }
    }
  }

  function runLocalTurn(display: string, text: string, contentJson?: string, photoId?: string) {
    deps.sessionSync?.syncNow()
    deps.scrollback.commitUserMessage(display, photoId)
    if (!contentJson && text.startsWith('/sessions ') && deps.sessionCtl) {
      void deps.sessionCtl.handleSessionSearch(text.slice('/sessions '.length), { openOverlay: false })
      return
    }
    const extension = deps.taskSession.followUpExtension(st.sessionId)
    void deps.runCtl.runQuery(text, contentJson, undefined, extension)
  }

  function startTurn(display: string, text: string, contentJson?: string, photoId?: string) {
    if (!contentJson && text.startsWith('/sessions ') && deps.sessionCtl) {
      runLocalTurn(display, text, contentJson, photoId)
      return
    }
    if (st.sessionId && deps.peerSync && (st.peerLive || deps.peerSync.hasPeers())) {
      const payload = extractPeerPayload(text, contentJson)
      void deps.peerSync.forwardPrompt('steer', payload.text, payload.images).then(result => {
        if (result === 'forwarded' || st.destroyed) return
        runLocalTurn(display, text, contentJson, photoId)
      })
      return
    }
    runLocalTurn(display, text, contentJson, photoId)
  }

  function submitConversationText(text: string, mode: 'send' | 'steer' | 'queue', images: readonly { mimeType: string; data: string }[] = [], modelText = text, phoneDraftId?: string) {
    // Photos from the phone become the same content blocks as an image pasted in the TUI.
    const label = images.length ? `[${images.length === 1 ? 'Image' : `${images.length} images`} from phone]` : ''
    const display = [text, label].filter(Boolean).join('\n')
    const contentJson = images.length ? JSON.stringify([
      ...(modelText ? [{ type: 'text', text: modelText }] : []),
      ...images.map(image => ({ type: 'image', mimeType: image.mimeType, source: { type: 'base64', data: image.data } })),
    ]) : undefined
    if (mode === 'send') {
      if (st.logMode) {
        void deps.slashCtl.runLogQuery(st.logMode, contentJson ? '' : (modelText || label), contentJson, display, images.length ? phoneDraftId : undefined)
        return
      }
      startTurn(display, modelText || label, contentJson, images.length ? phoneDraftId : undefined)
      return
    }
    // Esc on the TUI can pull back a phone prompt too. Keep real attachment refs in the
    // recoverable draft (not the display caption), without touching the terminal editor.
    const literals = new Set(parsePasteRefs(text).map(ref => ref.id))
    const savedImages: ComposerSnapshot['images'] = images.map(({mimeType, data}) => {
      let id = deps.allocPasteId()
      while (literals.has(id)) id = deps.allocPasteId()
      return [id, {id, mediaType:mimeType, base64:data}]
    })
    const savedText = [text, savedImages.map(([id]) => formatImageRef(id)).join(' ')].filter(Boolean).join('\n')
    const lines = savedText.split('\n'), queue = mode === 'queue' ? 'follow_up' : 'steering'
    attachPrompt({ target: currentQueueTarget(st), queue, phoneDraftId, text: display, expandedText: modelText || label, contentJson,
      snapshot: { text:savedText, cursorLine:lines.length - 1, cursorCol:lines.at(-1)?.length ?? 0, chunks:[], images:savedImages, undo:[], history:{index:0, savedInput:'', length:0} } })
    finishQueuedPrompt(queue)
  }

  function acceptDraft(queue: 'steering' | 'follow_up', sequence?: number): boolean {
    if (st.pendingQueue.blocked) {
      deps.scrollback.commitSystem('sys-queue-blocked', '  Queue ownership unresolved; Ctrl+G to reconcile before submitting.')
      deps.renderer.requestRender()
      return false
    }
    const imageResult = deps.buildImageContentBlocks()
    if (draftImageIds(getEditorText(st.editor)).some(id => !imageResult?.resolvedIds.has(id))) {
      deps.scrollback.commitSystem('sys-queue-image-error', '  Image content is unavailable; draft was not queued.')
      deps.renderer.requestRender()
      return false
    }
    const rawText = deps.getExpandedText(imageResult?.resolvedIds)
    const expandedText = promptInput(rawText, st.skillEntries)
    if (expandedText === null) {
      deps.scrollback.commitSystem('sys-queue-command', "  Commands don't queue. Complete the command or press Enter.")
      deps.renderer.requestRender()
      return false
    }
    if (!expandedText && !imageResult) return false
    if (imageResult && expandedText !== rawText) {
      for (const block of imageResult.blocks) if (block.type === 'text') block.text = promptInput(block.text, st.skillEntries) ?? block.text
    }
    // The transcript shows pasted text in full; image refs stay as markers.
    const history = deps.getHistoryText()
    try {
      attachPrompt({ target: currentQueueTarget(st), queue, text: history || '(image prompt)', expandedText,
        contentJson: imageResult ? JSON.stringify(imageResult.blocks) : undefined, snapshot: deps.composer.snapshot() }, sequence)
    } catch (err) {
      deps.scrollback.commitSystem('sys-queue-error', `  Queue failed: ${errorText(err)}`)
      deps.renderer.requestRender()
      return false
    }
    if (history) deps.saveInputHistory(history)
    deps.clearAll()
    finishQueuedPrompt(queue)
    return true
  }

  function enqueueDraft() {
    if (!st.isLoading && !deps.manualCompaction.active && st.peerLive && deps.peerSync && st.sessionId) {
      const raw = getEditorText(st.editor).trim()
      const historyText = deps.getHistoryText()
      const imageResult = deps.buildImageContentBlocks()
      const expanded = imageResult ? deps.getExpandedText(imageResult.resolvedIds) : deps.getExpandedText()
      const text = promptInput(expanded || raw, st.skillEntries)
      if (!text && !imageResult) return
      if (text === null) {
        deps.scrollback.commitSystem('sys-queue-command', "  Commands don't queue. Complete the command or press Enter.")
        deps.renderer.requestRender()
        return
      }
      if (historyText) deps.saveInputHistory(historyText)
      deps.clearAll()
      deps.renderer.requestRender()
      const contentJson = imageResult ? JSON.stringify(imageResult.blocks) : undefined
      const payload = extractPeerPayload(imageResult ? '' : text, contentJson)
      void deps.peerSync.forwardPrompt('queue', payload.text, payload.images).then(result => {
        if (result === 'forwarded' || st.destroyed) return
        runLocalTurn(historyText, imageResult ? '' : text, contentJson)
      })
      return
    }
    if ((!st.isLoading && !deps.manualCompaction.active) || st.pendingEnqueue || deps.queueEdit.editingEntry() || st.foregroundCommand) return
    const waits = deps.pendingImages.blocking(getEditorText(st.editor))
    if (!waits.length) { acceptDraft('follow_up'); return }
    const token = { epoch: st.draftEpoch, ...deps.pendingQueue.reserve(currentQueueTarget(st)) }
    st.pendingEnqueue = token
    deps.scrollback.commitSystem('sys-queue-image', '  Preparing queued images · editing or clearing cancels submission')
    deps.renderer.requestRender()
    void Promise.all(waits).then(() => {
      if (st.destroyed || st.pendingEnqueue !== token || token.epoch !== st.draftEpoch
        || token.chain !== st.pendingQueue.chain || currentQueueTarget(st) !== token.target) return
      st.pendingEnqueue = null
      deps.pendingQueue.release(token)
      if (!deps.buildImageContentBlocks()) {
        deps.scrollback.commitSystem('sys-queue-image-error', '  Image loading failed; draft was not queued.')
        deps.queueLifecycle.dispatchNext()
        deps.renderer.requestRender()
        return
      }
      if (!acceptDraft('follow_up', token.sequence)) deps.queueLifecycle.dispatchNext()
    }).catch(err => {
      if (st.pendingEnqueue !== token) return
      st.pendingEnqueue = null
      deps.pendingQueue.release(token)
      deps.scrollback.commitSystem('sys-queue-image-error', `  Image loading failed: ${errorText(err)}`)
      deps.queueLifecycle.dispatchNext()
      deps.renderer.requestRender()
    })
  }

  function handleLoadingEnter() {
    if (st.foregroundCommand === 'share') return // keep the draft while the share is in flight
    const displayText = deps.getDisplayText()
    const historyText = deps.getHistoryText()
    const imageResult = deps.buildImageContentBlocks()
    const imageBlocks = imageResult?.blocks ?? null
    const expandedText = imageResult
      ? deps.getExpandedText(imageResult.resolvedIds)
      : deps.getExpandedText()

    const modelText = promptInput(expandedText, st.skillEntries)
    const action = busySubmissionAction({
      displayText: modelText ?? displayText, expandedText: modelText ?? expandedText, hasImages: imageBlocks !== null,
      compacting: deps.manualCompaction.active, editingQueue: deps.queueEdit.editingEntry() !== null,
      hasRun: st.isLoading,
    })
    if (deps.manualCompaction.active) {
      if (action === 'blocked_compaction_command') {
        // Not silently swallowed: commands cannot run mid-compaction and are
        // not queueable prompts. Keep the draft in the editor for later.
        deps.scrollback.commitSystem('sys-compact-cmd', "  Commands don't run during compaction. Press Esc to cancel it, or wait for it to finish.")
        deps.renderer.requestRender()
        return
      }
      if (action === 'queue_compaction') {
        acceptDraft('follow_up')
      }
      return
    }
    if (action === 'edit_queue') {
      deps.queueEdit.saveQueueEdit(expandedText)
      return
    }
    if (action === 'show_log') {
      deps.clearAll()
      const logPath = deps.screenLog.filePath
      if (logPath) {
        const text = formatLogPaths(logPath, deps.rendererTrace.filePath, deps.renderDiagnostics.summary())
        deps.scrollback.commitSystem('sys-log', text ?? `  Log: ${logPath}`)
      }
      else deps.scrollback.commitSystem('sys-log', '  No active screen log.')
      deps.renderer.requestRender()
      return
    }

    if (action === 'run_local_command') {
      if (historyText) deps.saveInputHistory(historyText)
      deps.clearAll()
      void deps.slashCtl.handleSlashInput(expandedText)
      return
    }

    // Slash commands are not model input: queueing one as follow-up text
    // would send "/compact" to the LLM as conversation. Keep the draft in the
    // editor and tell the user instead.
    if (action === 'blocked_run_command') {
      deps.scrollback.commitSystem('sys-cmd-busy', "  Commands don't queue while a response is running. Press Esc to interrupt, or wait for the turn to finish.")
      deps.renderer.requestRender()
      return
    }

    if (action === 'steer') acceptDraft('steering')
  }

  function submitDraft() {
    if (st.pendingQueue.blocked) {
      deps.scrollback.commitSystem('sys-queue-blocked', '  Queue ownership unresolved; Ctrl+G to reconcile before submitting.')
      deps.renderer.requestRender()
      return
    }
    // Re-read: keys keep dispatching while a pending image load parks the
    // submit, so text captured before the wait can already be stale.
    const submitRaw = getEditorText(st.editor).trim()
    // The transcript shows pasted text in full; image refs stay as markers.
    const historyText = deps.getHistoryText()
    const imageResult = deps.buildImageContentBlocks()
    const imageBlocks = imageResult?.blocks ?? null
    // expandedText: only strip image refs that have resolved data.
    // Unresolved ones (e.g. from history) stay as [Image #N] text markers.
    const expandedText = imageResult
      ? deps.getExpandedText(imageResult.resolvedIds)
      : deps.getExpandedText()
    // Allow image-only or text-only submissions
    if (!expandedText && !imageBlocks) return
    const input = expandedText || submitRaw
    const modelText = promptInput(input, st.skillEntries)
    if (historyText) deps.saveInputHistory(historyText)
    deps.clearAll()
    deps.renderer.requestRender()
    if (imageBlocks && modelText !== null && modelText !== expandedText) {
      for (const block of imageBlocks) if (block.type === 'text') block.text = promptInput(block.text, st.skillEntries) ?? block.text
    }
    if (modelText === null) {
      deps.slashCtl.handleSlashInput(input)
    } else if (!st.logMode && !imageBlocks && input.startsWith('!') && input.slice(1).trim().length > 0) {
      // User-initiated `!command` runs locally in the background without burning
      // an LLM turn, appearing in the inline active items tray & `/tasks` as `Type: User`.
      const cmd = input.slice(1).trim()
      deps.scrollback.commitSystem('sys-user-shell', `  ! ${cmd}`)
      void deps.backgroundTerminals.startUserCommand(cmd).then(started => {
        if (!started && !st.destroyed) {
          deps.scrollback.commitSystem('sys-user-shell-err', '  Start a session first to run ! background commands.')
          deps.renderer.requestRender()
        }
      }).catch(err => {
        if (!st.destroyed) {
          deps.scrollback.commitSystem('sys-user-shell-err', `  ! command failed: ${errorText(err)}`)
          deps.renderer.requestRender()
        }
      })
    } else if (st.logMode) {
      // Preserve structured content on the initial fork query as on follow-ups.
      deps.slashCtl.runLogQuery(st.logMode, imageBlocks ? '' : modelText, imageBlocks ? JSON.stringify(imageBlocks) : undefined)
    } else {
      startTurn(historyText, imageBlocks ? '' : modelText, imageBlocks ? JSON.stringify(imageBlocks) : undefined)
    }
  }

  return { handleLoadingEnter, submitDraft, enqueueDraft, submitConversationText }
}
