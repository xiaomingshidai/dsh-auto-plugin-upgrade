import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RETRY_DELAY_MS,
  STARTUP_DELAY_MS,
  buildFailureState,
  buildState,
  classifyChange,
  compareVersions,
  currentDshVersion,
  decideRun,
  isNewer,
  isTransientFailure,
  mapLimit,
  parseVersion,
  pickCandidate,
  selectUpdateTargets,
  summarizeResults,
  versionChanged,
} from '../lib/core.js'

test('constants are stable', () => {
  assert.equal(STARTUP_DELAY_MS, 8000)
  assert.equal(RETRY_DELAY_MS, 30 * 60_000)
})

test('SemVer precedence follows SemVer 2.0', () => {
  assert.ok(compareVersions('1.0.0', '1.0.1') < 0)
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0)
  assert.ok(compareVersions('v1.2.3', '1.2.3') === 0)
  assert.ok(compareVersions('2.0.0-rc.1', '2.0.0') < 0)
  assert.ok(compareVersions('2.0.0-rc.2', '2.0.0-rc.1') > 0)
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0)
  assert.ok(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta') < 0)
  assert.ok(compareVersions('1.0.0-beta.2', '1.0.0-beta.11') < 0)
  assert.ok(compareVersions('1.0.0-rc.1', '1.0.0-beta.11') > 0)
  assert.ok(compareVersions('1.0.0+20130313144700', '1.0.0+exp.sha.5114f85') === 0)
  assert.equal(compareVersions('1.0', '1.0.0'), null)
  assert.equal(compareVersions('garbage', '1.0.0'), null)
  assert.equal(compareVersions(null, '1.0.0'), null)
  assert.equal(parseVersion('not-a-version'), null)
  assert.equal(isNewer('1.0.1', '1.0.0'), true)
  assert.equal(isNewer('1.0.0', '1.0.0'), false)
  assert.equal(isNewer('0.9.9', '1.0.0'), false)
  assert.equal(isNewer('broken', '1.0.0'), false)
})

test('versionChanged treats missing or different versions as changed', () => {
  assert.equal(versionChanged(undefined, '1.0.0'), true)
  assert.equal(versionChanged('', '1.0.0'), true)
  assert.equal(versionChanged('1.0.0', '1.0.0'), false)
  assert.equal(versionChanged('0.9.0', '1.0.0'), true)
  assert.equal(versionChanged('1.0.0-rc.2', '1.0.0'), true)
})

test('currentDshVersion reads only official installation bundles', () => {
  assert.equal(currentDshVersion(null), null)
  assert.equal(currentDshVersion([]), null)
  assert.equal(currentDshVersion([
    { name: '@deepseek-ai/dsh-base', version: '9.9.9', availability: 'profile' },
    { name: '@deepseek-ai/dsh-web-app', version: '0.4.0', availability: 'installation' },
  ]), '0.4.0')
  assert.equal(currentDshVersion([
    { name: '@deepseek-ai/dsh-base', version: '0.4.0-rc.2', availability: 'installation' },
    { name: '@deepseek-ai/dsh-web-app', version: '0.4.0', availability: 'installation' },
  ]), '0.4.0-rc.2')
})

const bundle = (name, extra = {}) => ({
  name,
  version: '1.0.0',
  availability: 'profile',
  installed: true,
  enabled: true,
  official: false,
  removable: true,
  update: 'registry',
  ...extra,
})

test('selectUpdateTargets keeps only enabled third-party profile registry bundles', () => {
  const bundles = [
    null,
    bundle('zeta'),
    bundle('alpha'),
    bundle('@local/dsh-auto-plugin-upgrade'),
    bundle('official', { official: true }),
    bundle('disabled', { enabled: false }),
    bundle('link', { update: undefined }),
    bundle('readonly', { readOnlyReason: 'pinned' }),
    bundle('not-removable', { removable: false }),
    bundle('installation', { availability: 'installation' }),
    bundle('not-installed', { installed: false }),
    bundle('npm', { update: 'npm' }),
    bundle('noversion', { version: '' }),
  ]
  assert.deepEqual(selectUpdateTargets(bundles, '@local/dsh-auto-plugin-upgrade').map((b) => b.name), ['alpha', 'zeta'])
  assert.deepEqual(selectUpdateTargets('nope', 'x'), [])
})

const listed = (versions) => ({ status: 'listed', versions })

test('pickCandidate picks the highest eligible stable non-deprecated bundle release', () => {
  const list = listed([
    { version: '2.0.0-rc.1', bundle: true, prerelease: true },
    { version: '1.4.0', bundle: true, deprecated: true },
    { version: '1.3.0', bundle: false },
    { version: '1.2.0', bundle: true, incompatible: true },
    { version: '1.1.0', bundle: true },
    { version: '1.0.5', bundle: true },
    { version: '1.0.0', bundle: true },
    { version: '0.9.0', bundle: true },
  ])
  assert.equal(pickCandidate(list, '1.0.0').version, '1.1.0')
  assert.equal(pickCandidate(list, '1.1.0'), null)
  assert.equal(pickCandidate(listed([]), '1.0.0'), null)
  assert.equal(pickCandidate({ status: 'refused', problem: 'network' }, '1.0.0'), null)
  assert.equal(pickCandidate(null, '1.0.0'), null)
  assert.equal(pickCandidate(list, 'not-semver'), null)
  // prerelease flag on the version object alone is enough to skip it
  assert.equal(pickCandidate(listed([{ version: '1.1.0', bundle: true, prerelease: true }]), '1.0.0'), null)
  // tag-only metadata is ignored; selection is purely by SemVer ordering
  assert.equal(pickCandidate(listed([
    { version: '1.1.0', bundle: true, tags: ['next'] },
    { version: '1.2.0', bundle: true, tags: ['latest'] },
  ]), '1.0.0').version, '1.2.0')
})

test('classifyChange reports successful updates including version mismatch and restart need', () => {
  const applied = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: { application: 'applied', version: '1.1.0' },
  }, '1.1.0')
  assert.equal(applied.status, 'updated')
  assert.equal(applied.to, '1.1.0')
  assert.equal(applied.installedVersion, undefined)
  assert.equal(applied.restore, undefined)

  const downgradedByPolicy = classifyChange({
    from: '1.0.0', to: '1.2.0', step: 'install',
    result: { application: 'applied', version: '1.1.0' },
  }, '1.2.0')
  assert.equal(downgradedByPolicy.status, 'updated')
  assert.equal(downgradedByPolicy.installedVersion, '1.1.0')

  const restart = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: { application: 'restart-required', version: '1.1.0', restartReason: 'entry-point' },
  }, '1.1.0')
  assert.equal(restart.status, 'updated')
  assert.equal(restart.restartReason, 'entry-point')
})

test('classifyChange reports build approval, transient failures and rollbacks', () => {
  const build = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: {
      application: 'failed',
      error: { code: 'operation-error', diagnostic: 'build scripts pending' },
      pendingBuilds: ['esbuild', 'sharp', 42],
    },
  }, '1.1.0')
  assert.equal(build.status, 'build-approval-required')
  assert.deepEqual(build.pendingBuilds, ['esbuild', 'sharp'])
  assert.equal(build.transient, undefined)
  assert.equal(build.error, 'operation-error: build scripts pending')

  const network = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'registry unreachable' }, packageResult: { kind: 'network', exitCode: 1 } },
  }, '1.1.0')
  assert.equal(network.status, 'failed')
  assert.equal(network.transient, true)
  assert.equal(network.packageKind, 'network')

  const rolledBack = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: { application: 'failed', error: { code: 'operation-error', diagnostic: 'ENOTFOUND registry' } },
    restore: { application: 'applied', version: '1.0.0' },
  }, '1.1.0')
  assert.equal(rolledBack.status, 'rolled-back')
  assert.equal(rolledBack.transient, true)
  assert.equal(rolledBack.restore.application, 'applied')
  assert.equal(rolledBack.restore.version, '1.0.0')

  const rollbackFailed = classifyChange({
    from: '1.0.0', to: '1.1.0', step: 'install',
    result: { application: 'failed', error: 'ECONNRESET while installing' },
    restore: { application: 'failed', error: 'ETIMEDOUT while restoring' },
  }, '1.1.0')
  assert.equal(rollbackFailed.status, 'rollback-failed')
  assert.equal(rollbackFailed.restore.error, 'ETIMEDOUT while restoring')
  assert.equal(rollbackFailed.restore.transient, true)

  const cancelled = classifyChange({ application: 'cancelled' }, '1.1.0')
  assert.equal(cancelled.status, 'cancelled')

  const unknown = classifyChange(null, '1.1.0')
  assert.equal(unknown.status, 'unknown')
})

test('isTransientFailure recognises network and timeout signals', () => {
  assert.equal(isTransientFailure('getaddrinfo ENOTFOUND registry.npmjs.org'), true)
  assert.equal(isTransientFailure('request failed with status 504'), true)
  assert.equal(isTransientFailure('took too long', 'timeout'), true)
  assert.equal(isTransientFailure('socket hang up'), true)
  assert.equal(isTransientFailure('EACCES: permission denied'), false)
  assert.equal(isTransientFailure(undefined), false)
})

test('summarizeResults counts statuses and transient rows', () => {
  assert.deepEqual(summarizeResults([
    { status: 'current' },
    { status: 'updated' },
    { status: 'skipped', transient: true },
    { status: 'rolled-back', transient: true },
    { status: 'pending' },
    null,
  // `pending` rows are in-flight placeholders, not failures
  ]), { total: 5, current: 1, updated: 1, skipped: 1, failed: 1, transient: 2 })
  assert.deepEqual(summarizeResults(null), { total: 0, current: 0, updated: 0, skipped: 0, failed: 0, transient: 0 })
})

test('decideRun schedules the right action', () => {
  const now = Date.parse('2026-12-31T10:00:00Z')
  assert.deepEqual(decideRun({}, '0.4.0', now), { action: 'run', trigger: 'upgrade' })
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: null, retryAt: null }, '0.4.0', now), { action: 'idle' })
  assert.deepEqual(decideRun({ dshVersion: '0.3.0', pendingVersion: null }, '0.4.0', now), { action: 'run', trigger: 'upgrade' })

  const future = new Date(now + 10 * 60_000).toISOString()
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: '0.4.0', retryAt: future }, '0.4.0', now), { action: 'wait', delayMs: 10 * 60_000, trigger: 'retry' })
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: '0.4.0', retryAt: new Date(now - 1).toISOString() }, '0.4.0', now), { action: 'run', trigger: 'retry' })
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: '0.4.0', retryAt: null }, '0.4.0', now), { action: 'run', trigger: 'retry' })
  // legacy state from version 1: pendingVersion equals dshVersion and no retryAt
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: '0.4.0' }, '0.4.0', now), { action: 'run', trigger: 'retry' })
  // a retry left behind for a different pending version does not block a DSH upgrade
  assert.deepEqual(decideRun({ dshVersion: '0.3.0', pendingVersion: '0.3.0', retryAt: future }, '0.4.0', now), { action: 'run', trigger: 'upgrade' })
  assert.deepEqual(decideRun({ dshVersion: '0.4.0', pendingVersion: null, retryAt: future }, '0.4.0', now), { action: 'wait', delayMs: 10 * 60_000, trigger: 'retry' })
  assert.equal(decideRun({ dshVersion: '0.4.0', pendingVersion: '0.4.0', retryAt: 'garbage' }, '0.4.0', now).action, 'run')
})

test('buildState records a completed run and a pending retry', () => {
  const done = buildState({ dshVersion: '0.3.0', pendingVersion: null }, {
    dshVersion: '0.4.0', trigger: 'upgrade', results: [{ name: 'a', status: 'updated' }, { name: 'b', status: 'current' }],
    transient: false, startedAt: '2026-12-31T10:00:00.000Z', finishedAt: '2026-12-31T10:00:05.000Z', retryAt: null,
  })
  assert.equal(done.version, 2)
  assert.equal(done.dshVersion, '0.4.0')
  assert.equal(done.pendingVersion, null)
  assert.equal(done.retryAt, null)
  assert.equal(done.lastTrigger, 'upgrade')
  assert.deepEqual(done.lastSummary, { total: 2, current: 1, updated: 1, skipped: 0, failed: 0, transient: 0 })
  assert.equal(done.lastError, null)

  const retryAt = '2026-12-31T10:30:00.000Z'
  const pending = buildState({ dshVersion: '0.3.0' }, {
    dshVersion: '0.4.0', trigger: 'upgrade', results: [{ name: 'a', status: 'failed', error: 'ECONNRESET', transient: true }],
    transient: true, startedAt: '2026-12-31T10:00:00.000Z', finishedAt: '2026-12-31T10:00:05.000Z', retryAt,
  })
  assert.equal(pending.dshVersion, '0.3.0')
  assert.equal(pending.pendingVersion, '0.4.0')
  assert.equal(pending.retryAt, retryAt)
  assert.equal(pending.lastError, 'ECONNRESET')
  assert.equal(pending.lastSummary.failed, 1)
  assert.equal(pending.lastSummary.transient, 1)

  const firstFailure = buildState({}, {
    dshVersion: '0.4.0', trigger: 'upgrade', results: [{ name: 'a', status: 'skipped', reason: 'network: down', transient: true }],
    transient: true, finishedAt: 'x', retryAt,
  })
  assert.equal(firstFailure.dshVersion, null)
  assert.equal(firstFailure.pendingVersion, '0.4.0')
  assert.equal(firstFailure.lastError, 'network: down')
})

test('buildFailureState keeps the previous results and schedules a retry', () => {
  const prev = { version: 2, dshVersion: '0.3.0', pendingVersion: null, lastResults: [{ name: 'a' }], lastSummary: { total: 1 } }
  const next = buildFailureState(prev, { trigger: 'upgrade', error: 'boom', finishedAt: '2026-12-31T10:00:00.000Z', retryAt: '2026-12-31T10:30:00.000Z' })
  assert.equal(next.pendingVersion, '0.3.0')
  assert.equal(next.retryAt, '2026-12-31T10:30:00.000Z')
  assert.equal(next.lastError, 'boom')
  assert.equal(next.lastAttemptAt, '2026-12-31T10:00:00.000Z')
  assert.deepEqual(next.lastResults, [{ name: 'a' }])
  assert.deepEqual(next.lastSummary, { total: 1 })
  assert.notEqual(next, prev)
})

test('mapLimit preserves order and bounds concurrency', async () => {
  let active = 0
  let peak = 0
  const items = Array.from({ length: 10 }, (_, i) => i)
  const result = await mapLimit(items, 3, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, (10 - item) * 2))
    active -= 1
    return item * 2
  })
  assert.deepEqual(result, items.map((item) => item * 2))
  assert.ok(peak <= 3, `peak concurrency ${peak}`)
  assert.ok(peak >= 2, `peak concurrency ${peak}`)
  assert.deepEqual(await mapLimit([], 3, async () => 1), [])
  assert.deepEqual(await mapLimit([1, 2], 0, async (item) => item + 1), [2, 3])
})
