import type { AskState } from '../../../ui/ask.js'
import type { SelectorState } from '../../../ui/selector.js'
import type { BackgroundOutputState } from '../background/background-panel.js'
import { isBackgroundSelector } from '../../../ui/selector-identity.js'

/** Application-owned transient surface state. Views consume this union but
 * commands and input routing never need to import the renderer to change it. */
export type OverlayState =
  | { kind: 'none' }
  | { kind: 'help'; page?: number }
  | { kind: 'selector'; state: SelectorState }
  | { kind: 'ask-user'; state: AskState }
  /** Full-width live output of one background task. */
  | { kind: 'background-output'; state: BackgroundOutputState }
  /** Full-viewport in-app transcript scrollback (for Mosh or PageUp/Ctrl+P). */
  | { kind: 'transcript-scroll'; top: number; pager?: import('../session/transcript-pager.js').TranscriptPager }

/** The background panel overlay: the task list, or one task's live output. */
export type BackgroundPanel = Extract<OverlayState, { kind: 'selector' | 'background-output' }>

/** The background panel when it owns the overlay, else null. */
export function backgroundPanel(overlay: OverlayState): BackgroundPanel | null {
  if (overlay.kind === 'background-output') return overlay
  return overlay.kind === 'selector' && isBackgroundSelector(overlay.state) ? overlay : null
}
