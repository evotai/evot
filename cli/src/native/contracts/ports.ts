import type { NativeRun } from '../query-stream.js'

/** Addon method ports. JSON stays a string until a contract reader validates
 * it; importing these types never loads the platform binary. */
export interface NativeSubmitOutcome {
  readonly kind: string
  readonly message: string | null
  takeRun(): NativeRun | null
}
export interface NativeCompaction {
  readonly phase: unknown
  readonly activity?: unknown
  result(): Promise<string>
  abort(): void
}
export interface SuggestionOutcome {
  candidates: string[]
  /** `unauthorized` is additive: older addons report rejected keys as `failed`. */
  status: 'ready' | 'empty' | 'failed' | 'unavailable' | 'timed_out' | 'unauthorized'
}
export interface NativeSuggestion {
  /** Legacy single-candidate API. */
  result(): Promise<string | null>
  /** Additive API; old addons can still provide a single candidate. */
  outcome?(): Promise<SuggestionOutcome>
  /** Next cumulative batch of complete candidates; null closes the stream. */
  nextCandidates?(): Promise<string[] | null>
  abort(): void
}
export interface NativeForkedAgent { query(prompt: string, contentJson?: string | null): Promise<NativeRun> }
export interface NativeAgent {
  model: string
  readonly cwd: string
  query(prompt: string, sessionId: string | null, mode: string | null, content: string | null, hostSpecs: string | null): Promise<NativeSubmitOutcome>
  createSession(): Promise<string>
  listSessions(limit: number | null): Promise<string>
  renameSession(id: string, title: string): Promise<string>
  forkSession(sourceId: string, title: string | null): Promise<string>
  sessionLineage(id: string): Promise<string>
  deleteSession(id: string): Promise<boolean>
  backgroundProcesses(id: string): string
  restoreSessionSchedules?(id: string): Promise<string>
  startUserBackgroundProcess?(id: string, command: string): Promise<string>
  sendBackgroundProcessInput?(id: string, task: string, input: string, closeStdin?: boolean | null): Promise<string>
  stopBackgroundProcess(id: string, task: string): Promise<string | null>
  triggerBackgroundSchedule?(id: string, task: string): string | null
  stopAllBackgroundProcesses(id: string): Promise<string>
  backgroundForegroundProcesses(id: string): number
  backgroundForegroundProcessesForMessage(id: string): number
  blockingTaskWaits(id: string): number
  releaseBlockingTaskWaits(id: string): number
  pendingProcessNotifications(id: string): number
  pendingProcessWakeNotifications(id: string): number
  waitForProcessWake?(id: string, coalesceMs?: number | null, timeoutMs?: number | null): Promise<boolean>
  killAllBackgroundProcessesNow(): number
  listSessionsWithText(limit: number | null): Promise<string>
  sessionWithText(id: string): Promise<string | null>
  shareSession(id: string): Promise<string>
  listShares(): Promise<string>
  cloudShareSession(id: string, visibility: string, onProgress?: (progress: string) => void): Promise<string>
  cloudPushSession(id: string, force: boolean, onProgress?: (progress: string) => void): Promise<string>
  cloudUnshareSession(id: string): Promise<void>
  cloudListSessions(): Promise<string>
  cloudPullSession(id: string): Promise<string>
  cloudForkRemoteSession(id: string): Promise<string>
  importSharedSession(link: string): Promise<string>
  deleteShare(id: string): Promise<void>
  recordShareNotices(id: string, json: string): Promise<void>
  loadTranscript(id: string): Promise<string>
  loadContextTranscript(id: string): Promise<string>
  loadResumeTranscript(id: string): Promise<string>
  findSession(id: string): Promise<string | null>
  fork(prompt: string): NativeForkedAgent
  listVariables(): string
  setVariable(key: string, value: string): Promise<void>
  deleteVariable(key: string): Promise<boolean>
  configInfo(): string
  availableModels(): string[]
  setProvider(provider: string): void
  reloadSelection(): boolean
  reloadSelectionOutcome(): string
  reloadProvider(provider: string): boolean
  cycleThinkingLevel(): string | null
  setThinkingLevel(level: string): string | null
  restoreThinkingLevel(level: string): void
  applyThinkingLevel(level: string): void
  pinDefaultModel(provider: string, model: string): Promise<string | null>
  setLimits(turns: number | null, tokens: number | null, duration: number | null): void
  appendSystemPrompt(extra: string): void
  addSkillsDirs(dirs: string[]): void
  setSkillNames(names: string[]): void
  skillsDirs(): string[]
  suggestNextPrompt(contextJson: string): NativeSuggestion
  compact(id: string, instructions: string | null): NativeCompaction
  steer(id: string, text: string, content: string | null): void
  followUp(id: string, text: string): void
  abortRun(id: string): void
}
