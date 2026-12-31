/**
 * Pure decision logic for the post-upgrade plugin updater.
 *
 * This module performs no I/O and imports nothing from Cordis, so every rule
 * (version ordering, candidate selection, result classification, state
 * transitions) can be unit-tested without a running DeepSeek Harness.
 */

export const STARTUP_DELAY_MS = 8_000
export const RETRY_DELAY_MS = 30 * 60_000
export const LIST_TIMEOUT_MS = 60_000
export const LIST_CONCURRENCY = 3
export const BASE_BUNDLE = '@deepseek-ai/dsh-base'
export const WEB_BUNDLE = '@deepseek-ai/dsh-web-app'
export const STATE_VERSION = 2
export const LOG_PREFIX = '[auto-plugin-upgrade]'

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
const TRANSIENT_INSTALL_KINDS = new Set(['network', 'timeout'])
const TRANSIENT_TEXT = /network|timed? ?out|timeout|econn[a-z]*|enotfound|eai_again|etimedout|socket hang up|fetch failed|\b(?:502|503|504)\b/i
const SUCCESSFUL_APPLICATIONS = new Set(['applied', 'restart-required'])

/**
 * Parse a SemVer 2.0 version, tolerating a leading `v` and build metadata.
 * @returns {{major:number,minor:number,patch:number,prerelease:(string|number)[]}|null}
 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = SEMVER.exec(value.trim())
  if (!match) return null
  const prerelease = match[4] === undefined
    ? []
    : match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}

/**
 * SemVer 2.0 precedence.
 * @returns negative when a < b, positive when a > b, 0 when equal, null when either version is invalid.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  const lp = left.prerelease
  const rp = right.prerelease
  if (lp.length === 0 && rp.length === 0) return 0
  if (lp.length === 0) return 1
  if (rp.length === 0) return -1
  const length = Math.min(lp.length, rp.length)
  for (let index = 0; index < length; index += 1) {
    if (lp[index] === rp[index]) continue
    const leftNumeric = typeof lp[index] === 'number'
    const rightNumeric = typeof rp[index] === 'number'
    if (leftNumeric && rightNumeric) return lp[index] < rp[index] ? -1 : 1
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return lp[index] < rp[index] ? -1 : 1
  }
  if (lp.length === rp.length) return 0
  return lp.length < rp.length ? -1 : 1
}

/** True only when both versions are valid and candidate is strictly newer. */
export function isNewer(candidate, installed) {
  const order = compareVersions(candidate, installed)
  return order !== null && order > 0
}

/** A stale-state guard for the installed version, which may carry a prerelease suffix. */
export function versionChanged(previous, current) {
  return typeof previous !== 'string' || previous.length === 0 || previous !== current
}

/** The running DSH version, read from the official installation bundles only. */
export function currentDshVersion(bundles) {
  if (!Array.isArray(bundles)) return null
  for (const name of [BASE_BUNDLE, WEB_BUNDLE]) {
    const found = bundles.find((bundle) =>
      bundle &&
      bundle.name === name &&
      bundle.availability === 'installation' &&
      typeof bundle.version === 'string' &&
      bundle.version.length > 0)
    if (found) return found.version
  }
  return null
}

/**
 * Enabled third-party registry bundles that live in the profile and that the
 * Plugin Manager itself reports as updatable from the registry.
 */
export function selectUpdateTargets(bundles, ownName) {
  if (!Array.isArray(bundles)) return []
  return bundles
    .filter((bundle) =>
      bundle &&
      typeof bundle.name === 'string' &&
      bundle.name.length > 0 &&
      bundle.name !== ownName &&
      bundle.availability === 'profile' &&
      bundle.installed === true &&
      bundle.enabled === true &&
      bundle.official !== true &&
      bundle.removable !== false &&
      bundle.update === 'registry' &&
      typeof bundle.version === 'string' &&
      bundle.version.length > 0 &&
      !bundle.readOnlyReason)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * Choose the newest published version eligible for automatic installation:
 * a stable, non-deprecated bundle release that is strictly newer than the
 * installed version and accepted by the running DSH (not marked incompatible).
 */
export function pickCandidate(list, installedVersion) {
  if (!list || list.status !== 'listed' || !Array.isArray(list.versions)) return null
  if (!parseVersion(installedVersion)) return null
  const eligible = list.versions.filter((item) => {
    if (!item || typeof item.version !== 'string') return false
    const parsed = parseVersion(item.version)
    if (!parsed || parsed.prerelease.length > 0 || item.prerelease === true) return false
    if (item.bundle !== true || item.incompatible === true || item.deprecated) return false
    return isNewer(item.version, installedVersion)
  })
  eligible.sort((a, b) => compareVersions(b.version, a.version) ?? 0)
  return eligible[0] ?? null
}

/** Whether an install failure looks like a temporary network/timeout problem worth retrying. */
export function isTransientFailure(text, packageKind) {
  if (typeof packageKind === 'string' && TRANSIENT_INSTALL_KINDS.has(packageKind)) return true
  return TRANSIENT_TEXT.test(String(text ?? ''))
}

function textOfError(error) {
  if (typeof error === 'string') return error.trim()
  if (!error || typeof error !== 'object') return ''
  const diagnostic = typeof error.diagnostic === 'string' ? error.diagnostic.trim() : ''
  const code = typeof error.code === 'string' ? error.code.trim() : ''
  return [code, diagnostic].filter(Boolean).join(': ')
}

/**
 * Turn a `PluginUpdateResult` (or a bare `ChangeResult`) into the flat result
 * row persisted in the state file.
 *
 * The Plugin Manager restores the removed version when the target installation
 * fails or is cancelled; that restoration is reported separately so a rollback
 * is never mistaken for an upgrade.
 */
export function classifyChange(outcome, requestedVersion) {
  const hasResult = Boolean(outcome && typeof outcome === 'object' && outcome.result && typeof outcome.result === 'object')
  const change = hasResult ? outcome.result : (outcome && typeof outcome === 'object' ? outcome : {})
  const restore = hasResult && outcome.restore && typeof outcome.restore === 'object' ? outcome.restore : null

  const application = typeof change.application === 'string' ? change.application : 'unknown'
  const pendingBuilds = Array.isArray(change.pendingBuilds)
    ? change.pendingBuilds.filter((item) => typeof item === 'string')
    : []
  const errorText = textOfError(change.error)
  const diagnostic = change.error && typeof change.error === 'object' && typeof change.error.diagnostic === 'string'
    ? change.error.diagnostic.trim()
    : ''
  const packageKind = change.packageResult && typeof change.packageResult.kind === 'string' ? change.packageResult.kind : ''
  const timedOut = change.packageResult && change.packageResult.timedOut === true
  const succeeded = SUCCESSFUL_APPLICATIONS.has(application)
  const transient = !succeeded && pendingBuilds.length === 0 &&
    isTransientFailure([errorText, packageKind, timedOut ? 'timeout' : ''].join(' '), packageKind)

  const restoreApplication = restore && typeof restore.application === 'string' ? restore.application : null
  const restoreFailed = restore !== null && !SUCCESSFUL_APPLICATIONS.has(restoreApplication)
  const restoreText = restore ? textOfError(restore.error) : ''

  let status
  if (pendingBuilds.length > 0) status = 'build-approval-required'
  else if (application === 'applied' || application === 'restart-required') status = 'updated'
  else if (restore !== null) status = restoreFailed ? 'rollback-failed' : 'rolled-back'
  else status = application

  const result = {
    status,
    application,
    to: requestedVersion,
    ...(typeof change.version === 'string' && change.version.length > 0 && change.version !== requestedVersion
      ? { installedVersion: change.version }
      : {}),
    ...(transient ? { transient: true } : {}),
    ...(pendingBuilds.length > 0 ? { pendingBuilds } : {}),
    ...(!succeeded && errorText ? { error: errorText } : {}),
    ...(!succeeded && diagnostic ? { diagnostic } : {}),
    ...(!succeeded && packageKind ? { packageKind } : {}),
    ...(application === 'restart-required' && typeof change.restartReason === 'string' ? { restartReason: change.restartReason } : {}),
    ...(restore !== null
      ? {
          restore: {
            application: restoreApplication ?? 'unknown',
            ...(typeof restore.version === 'string' ? { version: restore.version } : {}),
            ...(restoreFailed && restoreText ? { error: restoreText } : {}),
            ...(restoreFailed ? { transient } : {}),
          },
        }
      : {}),
  }
  return result
}

/** Count result statuses for the human-readable state summary. */
export function summarizeResults(results) {
  const summary = { total: 0, current: 0, updated: 0, skipped: 0, failed: 0, transient: 0 }
  if (!Array.isArray(results)) return summary
  for (const item of results) {
    if (!item || typeof item !== 'object') continue
    summary.total += 1
    if (item.status === 'current') summary.current += 1
    else if (item.status === 'updated') summary.updated += 1
    else if (item.status === 'skipped') summary.skipped += 1
    else if (item.status !== 'pending') summary.failed += 1
    if (item.transient === true) summary.transient += 1
  }
  return summary
}

function parseTime(value) {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Decide what to do when the startup/retry timer fires for the running DSH.
 *
 * - A new DSH version (or no previous check) always triggers a check.
 * - A pending retry for the same DSH version waits until `retryAt` when that
 *   moment is still in the future, and runs now otherwise.
 * - Otherwise there is nothing to do.
 */
export function decideRun(state, dshVersion, now) {
  const previous = state && typeof state === 'object' ? state : {}
  const retryAt = parseTime(previous.retryAt)
  const pending = previous.pendingVersion === dshVersion
  const hasRetry = retryAt !== null
  const changed = previous.dshVersion !== dshVersion

  if (pending || (!changed && hasRetry)) {
    if (hasRetry && retryAt > now) return { action: 'wait', delayMs: Math.max(1000, retryAt - now), trigger: 'retry' }
    return { action: 'run', trigger: 'retry' }
  }
  if (changed) return { action: 'run', trigger: 'upgrade' }
  return { action: 'idle' }
}

/**
 * Build the persisted state after a completed check.
 * On transient failure the previous `dshVersion` is kept so the same DSH
 * version is checked again; `retryAt` tells the timer (and a restarted app)
 * when.
 */
export function buildState(previous, run) {
  const prev = previous && typeof previous === 'object' ? previous : {}
  const {
    dshVersion,
    trigger,
    results = [],
    transient = false,
    error = null,
    startedAt = null,
    finishedAt,
    retryAt = null,
  } = run
  const firstError = error
    ?? results.find((item) => item && typeof item.error === 'string')?.error
    ?? results.find((item) => item && item.transient === true && typeof item.reason === 'string')?.reason
    ?? null
  return {
    version: STATE_VERSION,
    dshVersion: transient ? (typeof prev.dshVersion === 'string' ? prev.dshVersion : null) : dshVersion,
    pendingVersion: transient ? dshVersion : null,
    retryAt: transient ? retryAt : null,
    lastStartedAt: startedAt,
    lastCheckedAt: finishedAt,
    lastTrigger: trigger,
    lastResults: results,
    lastSummary: summarizeResults(results),
    lastError: transient ? firstError : (error ?? firstError),
  }
}

/**
 * Build the persisted state when the check could not even run (listing the
 * installed bundles failed, or the DSH version could not be determined).
 */
export function buildFailureState(previous, { trigger, error, finishedAt, retryAt }) {
  const prev = previous && typeof previous === 'object' ? previous : {}
  return {
    ...prev,
    version: STATE_VERSION,
    pendingVersion: prev.pendingVersion ?? (typeof prev.dshVersion === 'string' ? prev.dshVersion : null),
    retryAt,
    lastAttemptAt: finishedAt,
    lastTrigger: trigger,
    lastResults: Array.isArray(prev.lastResults) ? prev.lastResults : [],
    lastSummary: prev.lastSummary ?? summarizeResults(prev.lastResults),
    lastError: error,
  }
}

/** Run `worker` over `items` with at most `limit` concurrent calls, preserving order. */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const width = Math.max(1, Math.min(limit, items.length))
  const runners = Array.from({ length: width }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}
