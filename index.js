import { promises as fs, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { AsyncResource } from 'node:async_hooks'
import { join } from 'node:path'
import {
  LIST_CONCURRENCY,
  LIST_TIMEOUT_MS,
  LOG_PREFIX,
  RETRY_DELAY_MS,
  STARTUP_DELAY_MS,
  buildFailureState,
  buildState,
  classifyChange,
  currentDshVersion,
  decideRun,
  isTransientFailure,
  mapLimit,
  pickCandidate,
  selectUpdateTargets,
} from './lib/core.js'

export const inject = ['pluginManager']

function readOwnName() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof pkg.name === 'string' ? pkg.name : ''
  } catch {
    return ''
  }
}

const OWN_NAME = readOwnName()
// The environment override exists for tests and for users who relocate the DSH
// home; production always resolves to %USERPROFILE%\.dsh\auto-plugin-upgrade.
const STATE_DIR = process.env.DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR || join(homedir(), '.dsh', 'auto-plugin-upgrade')
const STATE_PATH = join(STATE_DIR, 'state.json')

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

async function readState() {
  try {
    const parsed = JSON.parse(await fs.readFile(STATE_PATH, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function writeState(state) {
  await fs.mkdir(STATE_DIR, { recursive: true })
  const data = `${JSON.stringify(state, null, 2)}\n`
  const temp = `${STATE_PATH}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await fs.writeFile(temp, data, 'utf8')
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.rename(temp, STATE_PATH)
        return
      } catch (error) {
        const code = error?.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
        if (attempt === 4) {
          // Windows can refuse to replace a file another process holds open
          // (editors, antivirus scanners). Rewrite it in place; a concurrent
          // reader then sees at worst a partial file, which readState treats
          // as "no state" and re-checks.
          await fs.writeFile(STATE_PATH, data, 'utf8')
          await fs.rm(temp, { force: true }).catch(() => {})
          return
        }
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function writeStateSafe(state) {
  try {
    await writeState(state)
  } catch (error) {
    console.warn(`${LOG_PREFIX} cannot write state: ${messageOf(error)}`)
  }
}

function row(name, from, extra) {
  return { name, from, ...extra }
}

/**
 * Check every updatable bundle, then apply the eligible updates one at a time.
 *
 * Version listings are read concurrently with a small bounded pool and each
 * lookup carries both the stop signal and a timeout, so one unresponsive
 * registry cannot stall the whole run. Updates themselves stay serial because
 * each one takes the profile lock, and `approvedBuilds` is never passed.
 */
async function runCheck(pluginManager, bundles, { previousState, dshVersion, trigger, isStopped, stopSignal }) {
  const startedAt = new Date().toISOString()
  const targets = selectUpdateTargets(bundles, OWN_NAME)

  const planned = await mapLimit(targets, LIST_CONCURRENCY, async (bundle) => {
    if (isStopped()) return { name: bundle.name, from: bundle.version, kind: 'stopped' }
    try {
      const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(LIST_TIMEOUT_MS)])
      const list = await pluginManager.listVersions(bundle.name, undefined, signal)
      if (isStopped()) return { name: bundle.name, from: bundle.version, kind: 'stopped' }
      if (!list || list.status !== 'listed') {
        const problem = typeof list?.problem === 'string' ? list.problem : 'unknown'
        const reason = typeof list?.reason === 'string' && list.reason.length > 0 ? list.reason : 'No version list was returned'
        const transient = problem === 'network' || problem === 'unknown'
        return {
          name: bundle.name,
          from: bundle.version,
          kind: 'done',
          result: row(bundle.name, bundle.version, {
            status: 'skipped',
            reason: `${problem}: ${reason}`,
            ...(transient ? { transient: true } : {}),
          }),
        }
      }
      const candidate = pickCandidate(list, bundle.version)
      if (!candidate) {
        return { name: bundle.name, from: bundle.version, kind: 'done', result: row(bundle.name, bundle.version, { status: 'current' }) }
      }
      return { name: bundle.name, from: bundle.version, kind: 'update', candidate }
    } catch (error) {
      if (isStopped()) return { name: bundle.name, from: bundle.version, kind: 'stopped' }
      const text = messageOf(error)
      const transient = isTransientFailure(text)
      return {
        name: bundle.name,
        from: bundle.version,
        kind: 'done',
        result: row(bundle.name, bundle.version, {
          status: 'error',
          error: text,
          ...(transient ? { transient: true } : {}),
        }),
      }
    }
  })

  if (isStopped() || planned.some((item) => item.kind === 'stopped')) return { stopped: true }

  const results = []
  for (const item of planned) {
    if (item.kind !== 'update') {
      results.push(item.result)
      continue
    }
    if (isStopped()) return { stopped: true }
    const candidate = item.candidate
    try {
      // No approvedBuilds: a candidate that needs install-script approval is
      // reported, never approved silently. updateBundle re-checks DSH
      // compatibility and rolls back to the previous version on failure.
      const outcome = await pluginManager.updateBundle(item.name, candidate.version)
      const entry = row(item.name, item.from, classifyChange(outcome, candidate.version))
      results.push(entry)
      if (entry.status === 'updated') {
        const installed = entry.installedVersion ?? entry.to
        console.info(`${LOG_PREFIX} ${item.name}: ${item.from} -> ${installed}${entry.application === 'restart-required' ? ' (restart required)' : ''}`)
      } else {
        const restoreNote = entry.restore
          ? ` [restore: ${entry.restore.application}${entry.restore.error ? `: ${entry.restore.error}` : ''}]`
          : ''
        console.warn(`${LOG_PREFIX} ${item.name}: ${entry.status}${entry.error ? ` (${entry.error})` : ''}${restoreNote}`)
      }
    } catch (error) {
      const text = messageOf(error)
      const transient = isTransientFailure(text)
      results.push(row(item.name, item.from, { status: 'error', error: text, ...(transient ? { transient: true } : {}) }))
      console.warn(`${LOG_PREFIX} ${item.name}: ${text}`)
    }
  }

  if (isStopped()) return { stopped: true }

  // Verify applied updates against the live bundle listing instead of trusting
  // the reported version alone (pnpm's minimumReleaseAge can install an older
  // manifest version than the one requested).
  if (results.some((entry) => entry.status === 'updated')) {
    try {
      const after = await pluginManager.listBundles()
      const listed = new Map((Array.isArray(after) ? after : [])
        .filter((bundle) => bundle && typeof bundle.name === 'string')
        .map((bundle) => [bundle.name, bundle]))
      for (const entry of results) {
        if (entry.status !== 'updated') continue
        const bundle = listed.get(entry.name)
        const observed = bundle && typeof bundle.version === 'string' ? bundle.version : null
        const expected = entry.installedVersion ?? entry.to
        if (observed === expected) {
          entry.verified = true
        } else {
          entry.verified = false
          entry.observedVersion = observed
          console.warn(`${LOG_PREFIX} ${entry.name}: expected ${expected} after update but the profile lists ${observed ?? 'nothing'}`)
        }
      }
    } catch (error) {
      for (const entry of results) {
        if (entry.status === 'updated') entry.verified = null
      }
      console.warn(`${LOG_PREFIX} could not re-read bundles to verify updates: ${messageOf(error)}`)
    }
  }

  const transient = results.some((entry) => entry.transient === true)
  const finished = new Date()
  const retryAt = transient ? new Date(finished.getTime() + RETRY_DELAY_MS).toISOString() : null
  const next = buildState(previousState, {
    dshVersion,
    trigger,
    results,
    transient,
    startedAt,
    finishedAt: finished.toISOString(),
    retryAt,
  })
  await writeStateSafe(next)
  return { stopped: false, retryDelayMs: transient ? RETRY_DELAY_MS : null }
}

export function apply(ctx, config) {
  const pluginManager = ctx.pluginManager
  // Internal knob for tests; the shipped patch layer passes an empty config,
  // so production always waits STARTUP_DELAY_MS after DSH has settled.
  const startupDelayMs = Number.isFinite(config?.startupDelayMs) && config.startupDelayMs >= 0
    ? config.startupDelayMs
    : STARTUP_DELAY_MS
  const stopController = new AbortController()
  let stopped = false
  let running = false
  let timer = null

  const schedule = (delay) => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = null
    // The plugin can load inside an HMR transaction. A timer created there would
    // inherit its AsyncLocalStorage store, and updateBundle() would refuse the
    // nested transaction. Give this timer a fresh async-context frame that
    // drops the transaction store while preserving other AsyncLocalStorage state,
    // so the check runs outside the transaction.
    const detached = new AsyncResource('auto-plugin-upgrade:timer', { triggerAsyncId: 0 })
    const frameSymbol = Object.getOwnPropertySymbols(detached)
      .find((symbol) => detached[symbol]?.constructor?.name === 'AsyncContextFrame')
    const frame = frameSymbol && detached[frameSymbol]
    if (frame && typeof frame.entries === 'function' && typeof frame.delete === 'function') {
      // HMR marks its active transaction with an AsyncLocalStorage store of `true`.
      // Copy the frame, remove only those boolean transaction markers, and leave
      // every other AsyncLocalStorage value intact in the outer scope.
      const clone = new frame.constructor()
      for (const [key, value] of frame.entries()) {
        clone.set(key, value === true ? undefined : value)
      }
      detached[frameSymbol] = clone
    }
    timer = detached.runInAsyncScope(() => setTimeout(() => { void tick() }, delay))
    detached.emitDestroy()
    timer.unref?.()
  }

  const tick = async () => {
    if (stopped || running) return
    running = true
    let trigger = 'startup'
    let state = {}
    try {
      state = await readState()
      const bundles = await pluginManager.listBundles()
      const dshVersion = currentDshVersion(bundles)
      if (!dshVersion) {
        await writeStateSafe(buildFailureState(state, {
          trigger,
          error: 'Cannot determine the running DSH version from the official installation bundles.',
          finishedAt: new Date().toISOString(),
          retryAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString(),
        }))
        if (!stopped) schedule(RETRY_DELAY_MS)
        return
      }
      const plan = decideRun(state, dshVersion, Date.now())
      if (plan.action === 'idle') return
      if (plan.action === 'wait') {
        schedule(plan.delayMs)
        return
      }
      trigger = plan.trigger
      const outcome = await runCheck(pluginManager, bundles, {
        previousState: state,
        dshVersion,
        trigger,
        isStopped: () => stopped || stopController.signal.aborted,
        stopSignal: stopController.signal,
      })
      if (!outcome.stopped && !stopped && outcome.retryDelayMs !== null) schedule(outcome.retryDelayMs)
    } catch (error) {
      const text = messageOf(error)
      console.warn(`${LOG_PREFIX} check failed: ${text}`)
      if (stopped) return
      const latest = await readState().catch(() => state)
      await writeStateSafe(buildFailureState(latest, {
        trigger,
        error: text,
        finishedAt: new Date().toISOString(),
        retryAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString(),
      }))
      if (!stopped) schedule(RETRY_DELAY_MS)
    } finally {
      running = false
    }
  }

  ctx.effect(() => () => {
    stopped = true
    stopController.abort()
    if (timer) clearTimeout(timer)
    timer = null
  }, 'auto-plugin-upgrade: post-upgrade plugin updater')

  schedule(startupDelayMs)
}
