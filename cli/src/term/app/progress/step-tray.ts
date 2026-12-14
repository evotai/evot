/**
 * Barrel re-export for the live multi-step checklist progress subsystem.
 *
 * Implementation lives in focused single-responsibility modules:
 * - `types.ts`: domain types, title normalization, counts, and visibility rules
 * - `checklist.ts`: transcript / summary / tool-call checklist extraction
 * - `tracker.ts`: rollback-safe committed vs. speculative streaming state
 */

export {
  MAX_STEPS,
  countSteps,
  formatStepProgressLabel,
  isProgressMetaToolName,
  isStepTrayOpen,
  isUpdateFocusToolName,
  isUpdateStepsToolName,
  normalizeStatus,
  normalizeStepTitle,
  parseStepsArray,
  stepTrayWindowRange,
  type StepCounts,
  type StepItem,
  type StepStatus,
  type StepTrayWindow,
} from './types.js'

export {
  extractStepsFromToolCall,
  foldMessagesIntoChecklist,
  latestChecklistFromMessages,
  parseActiveStepsFromSummary,
} from './checklist.js'

export {
  advanceLiveProgress,
  deriveLiveSteps,
  liveProgressFrom,
  type LiveProgressTracker,
} from './tracker.js'
