import type { ConfigInfo, ModelOption } from '../../native/contracts/config-info.js'
import type { SelectorEffort, SelectorItem } from '../../ui/selector.js'

/** An empty cloud catalog alone says nothing about locally configured models. */
export function hasNoModels(config: ConfigInfo | undefined): boolean {
  return config?.availableModels?.length === 0 && !config.hasApiKey
}

export function noModelsNotice(dashboardAddress?: string): string {
  const destination = dashboardAddress ? `at ${new URL('/models', dashboardAddress).href}` : 'on the Models page of the dashboard.'
  return `No models available. Add your own provider ${destination}`
}

/** Return configured provider/model pairs, preserving duplicate model ids. */
export function modelOptions(configInfo: ConfigInfo | undefined, fallbackModel: string): ModelOption[] {
  const configured = configInfo?.availableModels ?? []
  if (configured.length > 0) return configured
  const provider = configInfo?.provider ?? ''
  return [{
    provider,
    protocol: configInfo?.protocol,
    model: fallbackModel,
    spec: provider ? `${provider}:${fallbackModel}` : fallbackModel,
  }]
}

/** True when the server pushed this model as part of a cloud group. */
export function isCloudModel(option: ModelOption): boolean {
  return option.group_label !== undefined
}

/** True when the catalog carries a `special` (granted per account) cloud model. */
export function hasPremiumModel(configInfo: ConfigInfo | undefined): boolean {
  return (configInfo?.availableModels ?? []).some(
    option => isCloudModel(option) && option.free?.tier === 'special',
  )
}

/** Human name for a wire protocol, or '' when unknown. */
function protocolLabel(protocol: ModelOption['protocol']): string {
  return protocol === 'anthropic'
    ? 'Anthropic Messages'
    : protocol === 'openai'
      ? 'OpenAI Chat Completions'
      : protocol === 'openai_responses'
        ? 'OpenAI Responses'
        : protocol === 'google_interactions'
          ? 'Google Interactions'
          : protocol ?? ''
}

/** Heading for a model's group. Cloud groups use the label the server pushed;
 *  BYOK providers are grouped by provider and wire protocol. */
export function modelGroupLabel(option: ModelOption): string {
  if (isCloudModel(option)) return option.group_label?.trim() || option.provider
  if (option.provider === 'google-ai-ultra') return 'Google AI Ultra'
  return [option.provider, protocolLabel(option.protocol)].filter(Boolean).join(' · ')
}

/** Short status for a model the server reports temporarily unavailable, or
 *  '' when it is usable. The server clears the report once the model recovers,
 *  so the status disappears on the next catalog refresh. */
export function modelAvailabilityLabel(option: ModelOption | undefined): string {
  const state = option?.availability?.state
  if (state === undefined) return ''
  return state === 'quota' ? 'quota used up' : 'unavailable'
}

/** The full reason, for places with room to explain: the server's own message
 *  when it sent one (e.g. which cap is exhausted). */
export function modelAvailabilityReason(option: ModelOption | undefined): string {
  if (!option?.availability) return ''
  const message = option.availability.message?.trim()
  if (message) return message
  return option.availability.state === 'upstream' ? 'temporarily unavailable' : modelAvailabilityLabel(option)
}

/** Which models are reported unavailable, and why, as one comparable value.
 *  A catalog refresh that changes only this must still redraw the footer. */
export function modelAvailabilityKey(configInfo: ConfigInfo | undefined): string {
  return (configInfo?.availableModels ?? [])
    .filter(option => option.availability !== undefined)
    .map(option => `${option.spec}=${option.availability!.state}`)
    .join('\n')
}

/** Per-row extra after the name: tagline as `(tag)`, then NEW if the server marked it. */
export function formatModelOptionDetail(option: ModelOption): string {
  const tag = option.free?.tagline?.trim()
  const parts = [
    tag ? `(${tag})` : '',
    isCloudModel(option) && option.free?.is_new ? 'NEW' : '',
  ].filter(Boolean)
  return parts.join(' ')
}

/** Suffix for the `Model → …` switch line: why the chosen model may fail
 *  right now. The switch itself is never refused. */
export function modelAvailabilityNotice(option: ModelOption | undefined): string {
  const reason = modelAvailabilityReason(option)
  return reason ? ` · ⚠ ${reason}` : ''
}

/** Share the selection layout, not a provider's free-form outage details. */
export function modelChangeNotice(model: string, provider: string, effort?: string, option?: ModelOption) {
  const status = `  Model → ${formatModelLabel(model, provider, option?.group_label)}${effort ? ` · thinking ${effort}` : ''}`
  const warning = modelAvailabilityLabel(option)
  return {
    text: status + modelAvailabilityNotice(option),
    remoteStatusText: status + (warning ? ` · ⚠ ${warning}` : ''),
  }
}

/** Rank a provider: server-ordered cloud groups first, then BYOK providers. */
function cloudRank(option: ModelOption): number {
  return isCloudModel(option) ? (option.group_order ?? 0) : Number.MAX_SAFE_INTEGER
}

export function sortModelOptionsForSelector(options: ModelOption[], activeSpec: string): ModelOption[] {
  // The active-provider boost only applies to BYOK providers; cloud groups
  // must stay contiguous even when the active model sits in a provider that
  // routing split away from the rest of its tier.
  const activeProvider = options.find(option => option.spec === activeSpec && !isCloudModel(option))?.provider
  return options
    .map((option, index) => ({ option, index }))
    .sort((left, right) => {
      const leftGroup = left.option.provider === activeProvider ? 0 : 1
      const rightGroup = right.option.provider === activeProvider ? 0 : 1
      if (leftGroup !== rightGroup) return leftGroup - rightGroup

      // Cloud groups sit above BYOK providers, in the order the server sent.
      // Same heading (Evot Free / Evot Premium) stays contiguous even when
      // routing split the tier into one provider per protocol.
      const cloudOrder = cloudRank(left.option) - cloudRank(right.option)
      if (cloudOrder !== 0) return cloudOrder

      const leftHeading = modelGroupLabel(left.option)
      const rightHeading = modelGroupLabel(right.option)
      const headingOrder = leftHeading.localeCompare(rightHeading)
      if (headingOrder !== 0) return headingOrder

      // Same tier: catalog rank cuts across protocol providers.
      const rankDiff = (right.option.sort_order ?? 0) - (left.option.sort_order ?? 0)
      if (rankDiff !== 0) return rankDiff

      const providerOrder = left.option.provider.localeCompare(right.option.provider)
      if (providerOrder !== 0) return providerOrder

      const leftActive = left.option.spec === activeSpec ? 0 : 1
      const rightActive = right.option.spec === activeSpec ? 0 : 1
      return leftActive - rightActive || left.index - right.index
    })
    .map(entry => entry.option)
}

export function nextModelOption(configInfo: ConfigInfo | undefined, model: string): ModelOption | undefined {
  const models = modelOptions(configInfo, model)
  if (models.length <= 1) return undefined
  const active = models.findIndex(option => option.spec === currentModelSpec(configInfo, model))
  return models[(active + 1) % models.length]
}

export function currentModelSpec(configInfo: ConfigInfo | undefined, model: string): string {
  return configInfo?.provider ? `${configInfo.provider}:${model}` : model
}

/** What the picker shows for a model: the server's display name when it has one. */
export function formatModelOptionLabel(option: ModelOption): string {
  const shown = option.free?.display_name?.trim()
  return shown || option.model
}

/** Display name for a recorded (model, provider) pair, falling back to the raw id. */
export function resolveModelLabel(
  options: readonly ModelOption[] | undefined,
  model: string | undefined,
  provider?: string,
): string {
  const trimmedModel = model?.trim() ?? ''
  if (!trimmedModel) return provider?.trim() ?? ''
  if (options?.length) {
    const trimmedProvider = provider?.trim() ?? ''
    const matched = (trimmedProvider
      ? options.find(option => option.provider === trimmedProvider && option.model === trimmedModel)
      : undefined)
      ?? options.find(option => option.model === trimmedModel)
    if (matched) return formatModelOptionLabel(matched)
  }
  return trimmedModel
}

export function formatModelLabel(model: string, provider: string, groupLabel?: string): string {
  const shown = groupLabel?.trim() || provider
  return shown ? `${model}@${shown}` : model
}

/** Display name for a provider: the server heading when it has one. */
export function providerDisplayName(option: ModelOption | undefined, fallback = ''): string {
  return option?.group_label?.trim() || option?.provider || fallback
}

export function selectModelOption(configInfo: ConfigInfo | undefined, spec: string): ModelOption | undefined {
  return configInfo?.availableModels.find(option => option.spec === spec)
}

/**
 * The effort ladder for one model row, or undefined when it has none.
 *
 * The ladder is whatever the addon published for that model, so a model whose
 * metadata stops at `high` can never be pushed to `max` from the picker. The
 * starting tier is the model's own resolved level, except on the active row
 * where the live session level wins: that is the one the user may have just
 * moved with shift+tab, and the picker must not appear to contradict it.
 */
export function modelEffort(option: ModelOption, liveLevel?: string): SelectorEffort | undefined {
  const levels = option.thinking_levels
  if (!levels || levels.length === 0) return undefined
  const preferred = liveLevel ?? option.thinking_level
  const found = preferred === undefined ? -1 : levels.indexOf(preferred)
  // An unknown or absent tier is not invented: fall back to the model's own
  // resolved level, then to the bottom of the ladder.
  const fallback = option.thinking_level === undefined ? -1 : levels.indexOf(option.thinking_level)
  return { levels, index: found >= 0 ? found : fallback >= 0 ? fallback : 0 }
}

/** Rows for the /model overlay: one heading per group, then each model. */
export function modelSelectorItems(
  options: ModelOption[],
  activeSpec: string,
  activeLevel?: string,
  defaultModel?: string,
): SelectorItem[] {
  const items: SelectorItem[] = []
  let lastGroup: string | undefined
  let lastHeader: SelectorItem | undefined
  for (const option of sortModelOptionsForSelector(options, activeSpec)) {
    const group = modelGroupLabel(option)
    const account = option.account?.trim()
    if (group !== lastGroup) {
      lastHeader = {
        label: group,
        ...(account ? { detail: account } : {}),
        header: true,
        focusable: false,
        group,
      }
      items.push(lastHeader)
      lastGroup = group
    } else if (account && lastHeader && !lastHeader.detail) {
      lastHeader.detail = account
    }
    const detail = formatModelOptionDetail(option)
    const label = formatModelOptionLabel(option)
    const active = option.spec === activeSpec
    const effort = modelEffort(option, active ? activeLevel || undefined : undefined)
    // The account pin is a cloud wire id; a BYOK model with the same id is a
    // different thing and never inherits the star.
    const pinned = defaultModel !== undefined && isCloudModel(option) && option.model === defaultModel
    const warning = modelAvailabilityLabel(option)
    items.push({
      label,
      ...(detail ? { detail } : {}),
      id: option.spec,
      // Survives a provider regroup, where the spec (and so `id`) changes.
      identity: option.model,
      group,
      selected: active,
      ...(pinned ? { pinned } : {}),
      ...(warning ? { warning } : {}),
      ...(effort ? { effort } : {}),
      searchText: `${label} ${option.model} ${option.free?.tagline ?? ''} ${detail} ${option.protocol ?? ''}`,
    })
  }
  return items
}

/**
 * Carry already-adjusted tiers onto a freshly built row set.
 *
 * The catalog refreshes on a timer while the picker is open. Rebuilding rows
 * from the addon would silently reset a tier the user just moved, so an
 * adjusted row keeps its choice — but only when the incoming ladder is
 * identical. A changed ladder means the model's own capabilities moved, and the
 * server's ordering then wins over a stale index.
 */
export function carryModelEfforts(previous: SelectorItem[], next: SelectorItem[]): SelectorItem[] {
  const adjusted = new Map<string, SelectorEffort>()
  for (const item of previous) {
    if (item.effort && item.id !== undefined) adjusted.set(item.id, item.effort)
  }
  if (adjusted.size === 0) return next
  return next.map(item => {
    const carried = item.id === undefined ? undefined : adjusted.get(item.id)
    if (!carried || !item.effort) return item
    const sameLadder = carried.levels.length === item.effort.levels.length
      && carried.levels.every((level, at) => level === item.effort!.levels[at])
    return sameLadder ? { ...item, effort: carried } : item
  })
}
