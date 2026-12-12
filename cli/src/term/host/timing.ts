import { SPINNER_INTERVAL_MS } from '../../ui/activity-frames.js'

/** Spinner ticks between terminal-title frames (~960ms). */
export const TITLE_INTERVAL_FRAMES = Math.round(960 / SPINNER_INTERVAL_MS)
