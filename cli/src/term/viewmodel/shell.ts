import { backgroundPanel, type OverlayState } from '../app/selector/overlay-state.js'
import { isCommandSelector } from '../../ui/selector-identity.js'
import type { SelectorState } from '../../ui/selector.js'
import type { RenderFrame } from '../screen/render-frame.js'
import type { PreviewViewport } from '../../ui/preview-scroll.js'
import { buildCommandSelectorRegion } from './command-selector.js'
import { buildAskRegionLines } from './ask.js'
import { buildBackgroundOutputRegionLines, buildSelectorRegionLines } from './selector.js'
import { buildHelpPage } from './help.js'
import { buildTranscriptScrollOverlay } from './transcript-scroll.js'
import { buildPromptBlocks, type PromptVMInput } from './prompt.js'
import { buildPromptFooterBlocks } from './prompt-footer.js'
import { blocksToLines, type ViewBlock } from './types.js'
import { finiteSize } from './width.js'

export type CommandPreview = { kind: 'help' } | { kind: 'selector'; state: SelectorState }

export interface ShellSnapshot {
  contentLines: string[]
  /** Leading rows of `contentLines` that are append-only by index. */
  committedRows?: number
  preEditorBlocks: ViewBlock[]
  prompt: PromptVMInput
  overlay: OverlayState
  commandFocused: boolean
  preview: CommandPreview | null
  expanded?: boolean
}

export interface ShellFrame extends RenderFrame {
  /** In-memory layout feedback, shared with the selector's keyboard controller. */
  previewViewport?: PreviewViewport
}

/** Pure layout composition. The host owns snapshots, scheduling and lifecycle;
 * the renderer owns physical scrollback. The composer stays pinned to the
 * bottom of the physical viewport while transient panels (selectors, tasks,
 * ask-user, completion menus) dock over the viewport bottom without pushing
 * history into scrollback. */
export function buildShellFrame(input: ShellSnapshot): ShellFrame {
  const { contentLines, prompt, overlay, preview } = input
  const preEditorLines = blocksToLines(input.preEditorBlocks)
  const committed = input.committedRows === undefined ? {} : { committedRows: input.committedRows }

  const commandFrame = (state: SelectorState, active: boolean): ShellFrame => {
    // The command window is already the completion surface. Measure the editor
    // first, without candidates, so a fixed selector slot cannot push status or
    // the caret into scrollback in a short tmux pane.
    const promptLines = blocksToLines(buildPromptBlocks({ ...prompt, completion: null }, {
      attachedAbove: true,
      reservedAboveRows: preEditorLines.length,
    }))
    // Keep a line of transcript context when present, including the sole row
    // of a fresh session: mounting a selector must not scroll that row away.
    const contextRows = contentLines.length > 0 ? 1 : 0
    const budget = Math.max(0, finiteSize(prompt.rows, 24) - preEditorLines.length - promptLines.length - contextRows)
    const selector = buildCommandSelectorRegion(state, prompt.columns, prompt.rows, active, budget)
    return {
      ...committed,
      bottomAnchor: false,
      pinToViewportBottom: false,
      lines: contentLines,
      transientRows: 0,
      overlay: {
        lines: preEditorLines.concat(selector.lines, promptLines),
        bottomDocked: true,
      },
      ...(selector.previewViewport ? { previewViewport: selector.previewViewport } : {}),
    }
  }
  if (overlay.kind === 'selector' && input.commandFocused && isCommandSelector(overlay.state)) {
    return commandFrame(overlay.state, true)
  }
  if (overlay.kind === 'none' && preview?.kind === 'selector') return commandFrame(preview.state, false)
  if (overlay.kind === 'selector' || overlay.kind === 'ask-user' || overlay.kind === 'background-output') {
    const surfaceLines = overlay.kind === 'selector'
      ? buildSelectorRegionLines(overlay.state, prompt.columns, prompt.rows)
      : overlay.kind === 'background-output'
        ? buildBackgroundOutputRegionLines(overlay.state, prompt.columns, prompt.rows)
        : buildAskRegionLines(overlay.state, prompt.columns)
    const footerPrompt = backgroundPanel(overlay)
      ? { ...prompt, activeItems: [], activeItemsNav: undefined }
      : { ...prompt, backgroundPanelDownAvailable: false, activeItemsNav: prompt.activeItemsNav ? { ...prompt.activeItemsNav, focused: false } : undefined }
    return {
      ...committed,
      bottomAnchor: false,
      pinToViewportBottom: false,
      lines: contentLines,
      transientRows: 0,
      overlay: {
        lines: preEditorLines.concat(surfaceLines, blocksToLines(buildPromptFooterBlocks(footerPrompt))),
        bottomDocked: true,
      },
    }
  }
  // Help opens on demand. Inserting its whole table while typing `/h` would
  // scroll the transcript before the viewport-relative modal even opens.
  const composer = overlay.kind === 'none' && preview?.kind === 'help'
    ? { ...prompt, completion: null, ghostHint: '  Enter or ↑↓ to open help' } : prompt
  const promptLines = blocksToLines(buildPromptBlocks(composer, {
    attachedAbove: preEditorLines.length > 0,
    reservedAboveRows: preEditorLines.length,
  }))
  if (overlay.kind === 'none' && composer.completion && composer.completion.items.length > 0) {
    return {
      ...committed,
      bottomAnchor: false,
      pinToViewportBottom: false,
      lines: contentLines,
      transientRows: 0,
      overlay: {
        lines: preEditorLines.concat(promptLines),
        bottomDocked: true,
      },
    }
  }
  return {
    ...committed,
    bottomAnchor: false,
    pinToViewportBottom: true,
    bottomAnchorStart: contentLines.length,
    lines: contentLines.concat(preEditorLines, promptLines),
    transientRows: 0,
    ...(overlay.kind === 'help'
      ? { overlay: { lines: buildHelpPage(prompt.columns, prompt.rows, overlay.page).lines } }
      : overlay.kind === 'transcript-scroll'
        ? {
            overlay: {
              lines: buildTranscriptScrollOverlay(overlay.pager?.lines ?? contentLines, overlay.top, prompt.columns,
                prompt.rows, Boolean(input.expanded), overlay.pager?.status).lines,
              fullScreen: true,
            },
          }
        : {}),
  }
}
