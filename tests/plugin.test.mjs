import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const realSetTimeout = globalThis.setTimeout
const pkg = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'))
const SELF = pkg.name
const DSH = '0.4.0-rc.2'
const baseBundle = { name: '@deepseek-ai/dsh-base', version: DSH, availability: 'installation', official: true, installed: true, enabled: true }
const selfBundle = { name: SELF, version: '1.0.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' }

let importCounter = 0
async function loadPlugin() {
  process.env.DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR = await fs.mkdtemp(join(tmpdir(), 'apu-state-'))
  importCounter += 1
  const mod = await import(`../index.js?case=${importCounter}`)
  return { ...mod, stateDir: process.env.DSH_AUTO_PLUGIN_UPGRADE_STATE_DIR }
}

/** Give real I/O (state file writes, temp dirs) time to settle while fetches of fake timers stay pending. */
async function flush(ms = 30) {
  await new Promise((resolve) => realSetTimeout(resolve, ms))
}

async function readState(stateDir) {
  return JSON.parse(await fs.readFile(join(stateDir, 'state.json'), 'utf8'))
}

/** Poll for a freshly written state file that satisfies `predicate`. */
async function waitForState(stateDir, predicate = () => true, attempts = 200) {
  let last = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      const state = await readState(stateDir)
      if (predicate(state)) return state
      last = state
    } catch (error) {
      last = error
    }
    await flush(5)
  }
  throw new Error(`state.json did not reach the expected shape: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}

test('first run after an upgrade updates eligible plugins and verifies the installed version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { apply, stateDir } = await loadPlugin()
  let alpha = '1.0.0'
  const calls = { listVersions: [], update: [], listBundles: 0 }
  const manager = {
    async listBundles() {
      calls.listBundles += 1
      return [
        baseBundle,
        selfBundle,
        { name: 'alpha', version: alpha, availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' },
        { name: 'beta', version: '1.0.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' },
        { name: 'linked', version: '0.1.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true },
      ]
    },
    async listVersions(name, _options, signal) {
      calls.listVersions.push({ name, hasSignal: signal instanceof AbortSignal })
      if (name === 'alpha') {
        return { status: 'listed', versions: [
          { version: '2.0.0', bundle: true, incompatible: true },
          { version: '1.2.0-beta.1', bundle: true, prerelease: true },
          { version: '1.1.0', bundle: true },
        ] }
      }
      return { status: 'listed', versions: [] }
    },
    async updateBundle(name, version) {
      calls.update.push([name, version])
      alpha = version
      return { from: '1.0.0', to: version, step: 'install', result: { application: 'applied', version } }
    },
  }
  let dispose = null
  const ctx = { pluginManager: manager, effect(setup) { dispose = setup() } }
  apply(ctx)
  assert.equal(typeof dispose, 'function')

  await t.mock.timers.tick(7_999)
  await flush()
  assert.equal(calls.listBundles, 0, 'must wait for the startup delay')

  await t.mock.timers.tick(1)
  const state = await waitForState(stateDir, (s) => s.lastSummary.total === 2)
  assert.deepEqual(calls.listVersions.map((c) => c.name), ['alpha', 'beta'])
  assert.ok(calls.listVersions.every((c) => c.hasSignal))
  assert.deepEqual(calls.update, [['alpha', '1.1.0']])
  assert.equal(calls.listBundles, 2)

  assert.equal(state.version, 2)
  assert.equal(state.dshVersion, DSH)
  assert.equal(state.pendingVersion, null)
  assert.equal(state.retryAt, null)
  assert.equal(state.lastTrigger, 'upgrade')
  assert.deepEqual(state.lastSummary, { total: 2, current: 1, updated: 1, skipped: 0, failed: 0, transient: 0 })
  const [alphaRow, betaRow] = state.lastResults
  assert.equal(alphaRow.name, 'alpha')
  assert.equal(alphaRow.status, 'updated')
  assert.equal(alphaRow.from, '1.0.0')
  assert.equal(alphaRow.to, '1.1.0')
  assert.equal(alphaRow.verified, true)
  assert.deepEqual(betaRow, { name: 'beta', from: '1.0.0', status: 'current' })

  // Nothing left to retry: later timer ticks are no-ops until DSH changes.
  dispose()
  await t.mock.timers.tick(60 * 60_000)
  await flush()
  assert.equal(calls.update.length, 1)
  assert.equal(calls.listVersions.length, 2)
})

test('a transient failure is recorded and retried 30 minutes later on the same DSH version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { apply, stateDir } = await loadPlugin()
  let alpha = '1.0.0'
  let fail = true
  const calls = { listVersions: [], update: [] }
  const manager = {
    async listBundles() {
      return [baseBundle, { name: 'alpha', version: alpha, availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' }]
    },
    async listVersions(name) {
      calls.listVersions.push(name)
      return { status: 'listed', versions: [{ version: '1.1.0', bundle: true }] }
    },
    async updateBundle(name, version) {
      calls.update.push([name, version])
      if (fail) {
        return {
          from: '1.0.0', to: version, step: 'install',
          result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ECONNRESET while fetching' }, packageResult: { kind: 'network' } },
          restore: { application: 'applied', version: '1.0.0' },
        }
      }
      alpha = version
      return { from: '1.0.0', to: version, step: 'install', result: { application: 'restart-required', version, restartReason: 'host' } }
    },
  }
  let dispose = null
  apply({ pluginManager: manager, effect(setup) { dispose = setup() } })

  await t.mock.timers.tick(8_000)
  const failed = await waitForState(stateDir, (s) => s.lastSummary.total === 1 && s.lastTrigger === 'upgrade')
  assert.equal(failed.dshVersion, null)
  assert.equal(failed.pendingVersion, DSH)
  assert.equal(Date.parse(failed.retryAt) - Date.now(), 30 * 60_000)
  assert.equal(failed.lastResults[0].status, 'rolled-back')
  assert.equal(failed.lastResults[0].transient, true)
  assert.equal(failed.lastResults[0].restore.application, 'applied')
  assert.match(failed.lastError, /ECONNRESET/)
  assert.deepEqual(failed.lastSummary, { total: 1, current: 0, updated: 0, skipped: 0, failed: 1, transient: 1 })

  // 29 minutes: still waiting.
  await t.mock.timers.tick(29 * 60_000)
  await flush()
  assert.equal(calls.update.length, 1)

  // The remaining minute elapses: one retry runs.
  fail = false
  await t.mock.timers.tick(1 * 60_000)
  const recovered = await waitForState(stateDir, (s) => s.lastTrigger === 'retry' && s.pendingVersion === null)
  assert.equal(calls.listVersions.length, 2)
  assert.equal(calls.update.length, 2)
  assert.equal(recovered.dshVersion, DSH)
  assert.equal(recovered.retryAt, null)
  assert.equal(recovered.lastError, null)
  assert.equal(recovered.lastResults[0].status, 'updated')
  assert.equal(recovered.lastResults[0].restartReason, 'host')
  dispose()
})

test('unlisting failures and a missing DSH version are recorded as retryable failures', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { apply, stateDir } = await loadPlugin()
  let bundles = []
  let listError = null
  const manager = {
    async listBundles() {
      if (listError) throw new Error(listError)
      return bundles
    },
    async listVersions() { return { status: 'refused', problem: 'network', reason: 'registry is unreachable' } },
    async updateBundle() { throw new Error('unexpected update') },
  }
  apply({ pluginManager: manager, effect() {} })

  await t.mock.timers.tick(8_000)
  const unknownVersion = await waitForState(stateDir)
  assert.match(unknownVersion.lastError, /Cannot determine the running DSH version/)
  assert.ok(unknownVersion.retryAt)
  assert.equal(unknownVersion.lastResults.length, 0)

  // Retry after 30 minutes; listing itself fails this time.
  bundles = [baseBundle, { name: 'alpha', version: '1.0.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' }]
  listError = 'EACCES: profile is locked'
  await t.mock.timers.tick(30 * 60_000)
  const listingFailed = await waitForState(stateDir, (s) => s.lastError === 'EACCES: profile is locked')
  assert.equal(listingFailed.lastSummary.total, 0)

  // Next retry: listing works, the registry is refused with a transient problem.
  listError = null
  await t.mock.timers.tick(30 * 60_000)
  const refused = await waitForState(stateDir, (s) => s.lastSummary.skipped === 1)
  assert.equal(refused.lastError, 'network: registry is unreachable')
  assert.equal(refused.pendingVersion, DSH)
  assert.ok(refused.retryAt)
  assert.deepEqual(refused.lastSummary, { total: 1, current: 0, updated: 0, skipped: 1, failed: 0, transient: 1 })
  assert.equal(refused.lastResults[0].status, 'skipped')
})

test('disposing the plugin cancels a pending startup check and stops retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { apply, stateDir } = await loadPlugin()
  let dispose = null
  let calls = 0
  apply({
    pluginManager: {
      async listBundles() { calls += 1; return [baseBundle] },
      async listVersions() { calls += 1; return { status: 'listed', versions: [] } },
      async updateBundle() { calls += 1 },
    },
    effect(setup) { dispose = setup() },
  })
  dispose()
  await t.mock.timers.tick(24 * 60 * 60_000)
  await flush()
  assert.equal(calls, 0)
  await assert.rejects(fs.access(join(stateDir, 'state.json')))
})

test('unexpected update errors are captured per plugin without aborting the rest', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { apply, stateDir } = await loadPlugin()
  const updated = []
  const manager = {
    async listBundles() {
      return [
        baseBundle,
        { name: 'a-throws', version: '1.0.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' },
        { name: 'b-current', version: '1.0.0', availability: 'profile', installed: true, enabled: true, official: false, removable: true, update: 'registry' },
      ]
    },
    async listVersions(name) {
      return { status: 'listed', versions: name === 'a-throws' ? [{ version: '1.1.0', bundle: true }] : [{ version: '1.0.0', bundle: true }] }
    },
    async updateBundle(name, version) {
      updated.push([name, version])
      throw new Error('profile lock timed out')
    },
  }
  apply({ pluginManager: manager, effect() {} })
  await t.mock.timers.tick(8_000)
  const state = await waitForState(stateDir, (s) => s.lastSummary.total === 2)
  assert.deepEqual(updated, [['a-throws', '1.1.0']])
  assert.equal(state.lastResults[0].status, 'error')
  assert.equal(state.lastResults[0].transient, true)
  assert.equal(state.lastResults[0].error, 'profile lock timed out')
  assert.equal(state.lastResults[1].status, 'current')
  assert.equal(state.pendingVersion, DSH)
  assert.ok(state.retryAt)
})

test('a timer created inside an HMR-style async transaction does not inherit the transaction store', async (t) => {
  const { apply, stateDir } = await loadPlugin()
  const transaction = new AsyncLocalStorage()
  const other = new AsyncLocalStorage()
  const observed = {}
  const manager = {
    async listBundles() {
      observed.transaction = transaction.getStore()
      observed.other = other.getStore()
      return [baseBundle]
    },
    async listVersions() { return { status: 'listed', versions: [] } },
    async updateBundle() { throw new Error('unexpected update') },
  }
  transaction.run(true, () => {
    other.run('keep', () => {
      apply({ pluginManager: manager, effect() {} }, { startupDelayMs: 15 })
    })
  })
  const state = await waitForState(stateDir)
  assert.equal(observed.transaction, undefined, 'HMR transaction marker must not leak into the timer callback')
  assert.equal(observed.other, 'keep', 'unrelated AsyncLocalStorage state must be preserved')
  assert.equal(state.dshVersion, DSH)
  assert.equal(state.lastSummary.total, 0)
  t.diagnostic('detached timer dropped the transaction marker and kept unrelated async context')
})
