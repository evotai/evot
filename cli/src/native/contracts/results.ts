import { array, boolean, decode, integer, nullable, object, oneOf, optional, tagged, text, uint, type Infer, type Schema } from './schema.js'

/** Published addon results. Single source of truth: TS types are inferred
 * directly from the runtime schemas so fields can never drift out of sync. */
const record: Schema<Record<string, unknown>> = object({})

export const cloudSync = object({
  visibility: oneOf('private', 'public'), synced_seq: uint, synced_at: text,
  origin_host: optional(text), public_url: optional(nullable(text)),
  team: optional(boolean), team_url: optional(nullable(text)), team_name: optional(nullable(text)),
})
const sessionFields = {
  session_id: text, title: optional(nullable(text)), custom_title: optional(nullable(text)), schema_version: optional(uint), model: text, provider: optional(text),
  thinking_level: optional(nullable(text)), cwd: text, source: optional(text), turns: uint,
  parent_session_id: optional(nullable(text)), fork_seq: optional(nullable(uint)),
  cloud: optional(nullable(cloudSync)),
  created_at: text, updated_at: text,
}
export const sessionMeta = object(sessionFields)
export const sessions = array(sessionMeta)
export const sessionWithText = object({
  ...sessionFields, search_text: text, user_prompts: array(text),
  first_prompt: optional(text), changed_paths: optional(array(text)),
})
export const sessionsWithText = array(sessionWithText)
export const transcript: Schema<TranscriptItem[]> = array(record)
const variableInfo = object({ key: text, value: text, updated_at: optional(text) })
export const variables = array(variableInfo)
export const queuedPrompt = object({ id: text, version: uint, message: record })
export const queuedPrompts = array(queuedPrompt)
export const backgroundProcess = object({
  task_id: text, command: text, cwd: text, output_path: text,
  step_index: optional(uint),
  kind: optional(oneOf('shell', 'timer', 'cron')),
  origin: optional(oneOf('agent', 'user')),
  description: optional(nullable(text)), recent_output: optional(array(text)), quiet_for_ms: optional(uint),
  status: oneOf('running_foreground', 'running', 'completed', 'failed', 'killed'),
  exit_code: nullable(integer), started_at_ms: optional(uint), elapsed_ms: uint,
  timer_duration_ms: optional(nullable(uint)),
  timer_condition: optional(nullable(text)),
  timer_prompt: optional(nullable(text)),
  cron_expression: optional(nullable(text)),
  next_fire_at_ms: optional(nullable(uint)),
  cron_iterations: optional(nullable(uint)),
  cron_max_iterations: optional(nullable(uint)),
  cancelled_early: optional(boolean),
  output_file_truncated: boolean, stopped_by_user: boolean,
  is_daemon: optional(boolean),
  waiting_for_input: optional(nullable(text)),
  notification_timeout_secs: optional(nullable(uint)),
})
export const backgroundProcesses = array(backgroundProcess)
export const compactionPhase = oneOf('pruning', 'planning', 'remote', 'local_fallback', 'local', 'complete')
export const compactionActivity = oneOf('waiting', 'generating')
export const compactionOutcome = tagged('status', {
  compacted: object({
    status: oneOf('compacted'), summary: text, tokens_before: uint, tokens_after: uint,
    messages_before: uint, messages_after: uint, context_window: uint, messages_evicted: uint,
    current_run_reclaimed: uint, compaction_level: uint, used_fallback: boolean,
    method: optional(oneOf('remote', 'local', 'remote_failed_local')), remote_blob_bytes: optional(uint), fallback_reason: optional(text),
  }),
  nothing_to_compact: object({ status: oneOf('nothing_to_compact') }),
  cancelled: object({ status: oneOf('cancelled') }),
})
export const serverInfo = object({ port: uint, address: text, channels: array(text), channelCount: uint })
export const loginCode = object({ code: text, login_url: text, expires_at: integer, expires_in_ms: integer, interval_ms: integer })
export const cloudUser = object({ id: text, name: text, email: text })
export const authPoll = tagged('status', {
  pending: object({ status: oneOf('pending') }), expired: object({ status: oneOf('expired') }),
  denied: object({ status: oneOf('denied'), reason: optional(nullable(text)), reason_code: optional(nullable(text)) }),
  success: object({ status: oneOf('success'), state: object({ user: cloudUser }), sync_error: optional(text) }),
})
export const authRefresh = object({
  status: oneOf('recovered', 'login_required', 'unavailable'), user: nullable(cloudUser),
  error: optional(nullable(text)), cleanup_error: optional(nullable(text)),
})
const cloudNotice = object({ id: text, kind: text, priority: optional(integer), title: text, body_md: optional(text) })
export const cloudNotices = array(cloudNotice)
export const oauthStartInfo = object({
  session_id: text,
  provider: text,
  provider_name: text,
  auth_url: text,
  redirect_uri: text,
  notice: optional(nullable(text)),
  notice_url: optional(nullable(text)),
})
export const oauthLoginResult = object({
  provider: text,
  label: text,
  email: optional(nullable(text)),
})
export const oauthProviderStatus = object({
  provider: text,
  label: text,
  email: optional(nullable(text)),
  expires: integer,
})
export const oauthProviderStatuses = array(oauthProviderStatus)

export type CloudSync = Infer<typeof cloudSync>
export type CloudVisibility = CloudSync['visibility']
export type SessionMeta = Infer<typeof sessionMeta>
export type SessionWithText = Infer<typeof sessionWithText>
export interface TranscriptItem { [key: string]: unknown }
export type VariableInfo = Infer<typeof variableInfo>
export type QueuedPrompt = Infer<typeof queuedPrompt>
export type BackgroundProcess = Infer<typeof backgroundProcess>
export type ManualCompactionOutcome = Infer<typeof compactionOutcome>
export type CompactionPhase = Infer<typeof compactionPhase>
export type CompactionActivity = Infer<typeof compactionActivity>
export type ServerInfo = Infer<typeof serverInfo>
export type LoginCodeResponse = Infer<typeof loginCode>
export type CloudUser = Infer<typeof cloudUser>
export type AuthPollResult = Infer<typeof authPoll>
export type AuthRefreshResult = Infer<typeof authRefresh>
export type AuthRefreshStatus = AuthRefreshResult['status']
export type CloudNotice = Infer<typeof cloudNotice>
export type OAuthStartInfo = Infer<typeof oauthStartInfo>
export type OAuthLoginResult = Infer<typeof oauthLoginResult>
export type OAuthProviderStatus = Infer<typeof oauthProviderStatus>

/** Do not include JSON parser messages: they can quote private payload bytes. */
export function decodeResult<T>(raw: string, schema: Schema<T>): T {
  return decode(raw, schema, 'native result')
}
