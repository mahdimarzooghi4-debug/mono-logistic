import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const origin = 'http://127.0.0.1:10000'
const db = 'mono_container_stage_test'
const hex = size => randomBytes(size).toString('hex')
const customerId = 'cus_' + hex(16)
const foreignId = 'cus_' + hex(16)
const branchId = 'br_' + hex(16)
const foreignBranchId = 'br_' + hex(16)
const keySuffix = hex(8)
const keyId = 'key_' + keySuffix
const key = 'mono_live_' + keySuffix + '_' + hex(32)
const hash = createHash('sha256').update(key).digest('hex')
const readerSuffix = hex(8)
const readerId = 'key_' + readerSuffix
const readerKey = 'mono_live_' + readerSuffix + '_' + hex(32)
const readerHash = createHash('sha256').update(readerKey).digest('hex')
const syntheticReference = 'synthetic-browser-' + hex(8)
const deniedBranchReference = 'synthetic-foreign-' + hex(8)
const deniedScopeReference = 'synthetic-read-only-' + hex(8)
const deliveryPath = '/v1/delivery-requests'
const ownName = 'Synthetic smoke own branch'
const foreignName = 'Synthetic smoke foreign branch'

function postgres(sql) {
  const result = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', '5432',
    '-U', 'mono', '-d', db], { input: sql, stdio: ['pipe', 'ignore', 'ignore'], timeout: 10000 })
  assert.equal(result.status, 0, 'disposable DB smoke operation failed')
}
function scalarStorageEmpty(page) {
  return page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0 && !document.cookie)
}

const shells = [
  { path: '/merchant/', label: 'کلید API', button: 'اتصال به پنل', viewport: { width: 1440, height: 900 } },
  { path: '/merchant/mobile/', label: 'توکن دسترسی', button: 'اتصال به حساب', viewport: { width: 390, height: 844 } },
]
let step = 'verify isolated CI environment'
let browser
let installedRequestId
try {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.MONO_CONTAINER_BROWSER_SMOKE === 'true')
  assert(process.env.MONO_BROWSER_TOOLS_DIR)
  const require = createRequire(resolve(process.env.MONO_BROWSER_TOOLS_DIR, 'package.json'))
  const { chromium } = require('playwright')
  step = 'seed temporary source and foreign tenants'
  // Only test-created public fixture attributes and the key HASH reach the disposable DB.
  postgres([
    'BEGIN;',
    "INSERT INTO customers (customer_id, legal_name, status, customer_type, default_channel, default_currency, created_at) VALUES ('" + customerId + "', 'Synthetic smoke merchant', 'ACTIVE', 'MERCHANT', 'B2B_API', 'IRT', now()), ('" + foreignId + "', 'Other synthetic merchant', 'ACTIVE', 'MERCHANT', 'B2B_API', 'IRT', now());",
    "INSERT INTO branches (branch_id, customer_id, name, status) VALUES ('" + branchId + "', '" + customerId + "', '" + ownName + "', 'ACTIVE'), ('" + foreignBranchId + "', '" + foreignId + "', '" + foreignName + "', 'ACTIVE');",
    "INSERT INTO customer_api_keys (key_id, customer_id, secret_hash, scopes, expires_at) VALUES ('" + keyId + "', '" + customerId + "', '" + hash + "', ARRAY['branches.read', 'delivery-requests.read', 'delivery-requests.write'], now() + interval '10 minutes'), ('" + readerId + "', '" + customerId + "', '" + readerHash + "', ARRAY['branches.read', 'delivery-requests.read'], now() + interval '10 minutes');",
    'COMMIT;',
  ].join('\n'))
  step = 'launch isolated browser'
  browser = await chromium.launch({ headless: true })
  async function checkShell(shell, expectedStatus) {
    step = shell.path + ' connect and check scoped response ' + expectedStatus
    const context = await browser.newContext({ viewport: shell.viewport, serviceWorkers: 'block' })
    try {
      const exerciseIntake = expectedStatus === 200 && shell.path === '/merchant/'
      await context.route('**/*', route => {
        const req = route.request()
        const url = new URL(req.url())
        const allowed = req.method() === 'GET' || (exerciseIntake && req.method() === 'POST'
          && url.pathname === deliveryPath && !url.search)
        return url.origin === origin && allowed ? route.continue() : route.abort()
      })
      const page = await context.newPage()
      await page.goto(origin + shell.path)
      const branchResponse = page.waitForResponse(response => response.url() === origin + '/v1/branches')
      await page.getByLabel(shell.label, { exact: true }).fill(key)
      await page.getByRole('button', { name: shell.button, exact: true }).click()
      const response = await branchResponse
      assert.equal(response.status(), expectedStatus)
      const headers = await response.request().allHeaders()
      assert(headers['x-mono-api-key'] === key && !headers.authorization, 'request must use only the correct credential header')
      if (expectedStatus === 200) {
        const result = await response.json()
        assert.deepEqual(result.branches.map(branch => branch.branchId), [branchId])
        await page.getByText(ownName, { exact: true }).first().waitFor({ state: 'visible' })
        assert.equal(await page.getByText(foreignName, { exact: true }).count(), 0)
        if (exerciseIntake) {
          step = 'desktop form submits an own-branch fictional address-only request'
          await page.getByRole('button', { name: 'ارسال جدید', exact: true }).click()
          const branchSelect = page.locator('select[name="branch_id"]')
          assert.equal(await branchSelect.locator('option[value="' + foreignBranchId + '"]').count(), 0)
          await branchSelect.selectOption(branchId)
          await page.locator('input[name="pickup_address"]').fill('Synthetic address only, origin fixture')
          await page.locator('input[name="dropoff_address"]').fill('Synthetic address only, destination fixture')
          await page.locator('input[name="external_reference"]').fill(syntheticReference)
          const creation = page.waitForResponse(item => item.url() === origin + deliveryPath && item.request().method() === 'POST')
          await page.getByRole('button', { name: 'ثبت درخواست برای بررسی', exact: true }).click()
          const createdResponse = await creation
          assert.equal(createdResponse.status(), 200)
          const created = await createdResponse.json()
          assert.equal(created.status, 'RECEIVED')
          assert.equal(created.route_location_coordinates_status, 'CoordinatesPending')
          const id = created.delivery_request_id
          assert(/^drq_[0-9a-f]{32}$/.test(id))
          installedRequestId = id
          await page.getByRole('status').filter({ hasText: id }).waitFor()
          const body = createdResponse.request().postDataJSON()
          const headers = await createdResponse.request().allHeaders()
          assert(headers['x-mono-api-key'] === key && !headers.authorization)
          assert(headers['idempotency-key'] && body.branch_id === branchId && !body.pickup.latitude && !body.dropoff.latitude)
          async function postSameOrigin(payload, credential, idem) {
            return page.evaluate(async ({ path, payload, credential, idem }) => {
              const res = await fetch(path, {
                method: 'POST', cache: 'no-store', redirect: 'error',
                headers: { 'Content-Type': 'application/json', 'X-Mono-API-Key': credential, 'Idempotency-Key': idem },
                body: JSON.stringify(payload),
              })
              return { status: res.status, body: await res.json().catch(() => null) }
            }, { path: deliveryPath, payload, credential, idem })
          }
          step = 'replay same request and verify scope and branch protection'
          const replay = await postSameOrigin(body, key, headers['idempotency-key'])
          assert.equal(replay.status, 200)
          assert.equal(replay.body.delivery_request_id, id)
          const deniedBranch = await postSameOrigin({ ...body, branch_id: foreignBranchId, external_reference: deniedBranchReference }, key, hex(16))
          assert.equal(deniedBranch.status, 404)
          assert.equal(deniedBranch.body.error.code, 'BRANCH_NOT_FOUND')
          const deniedScope = await postSameOrigin({ ...body, external_reference: deniedScopeReference }, readerKey, hex(16))
          assert.equal(deniedScope.status, 403)

          step = 'prove one intake and no quote, promise, mission or outbox side effects'
          // All interpolations here are validated synthetic IDs or internally generated fixture labels.
          postgres(
            "DO $smoke$ BEGIN " +
            "IF (SELECT count(*) FROM delivery_requests WHERE customer_id = '" + customerId +
            "' AND external_reference IN ('" + syntheticReference + "','" + deniedBranchReference + "','" + deniedScopeReference +
            "')) <> 1 OR NOT EXISTS (SELECT 1 FROM delivery_requests WHERE delivery_request_id='" + id +
            "' AND customer_id='" + customerId + "' AND branch_id='" + branchId + "' AND status='RECEIVED') " +
            "OR EXISTS (SELECT 1 FROM delivery_quote_versions WHERE delivery_request_id='" + id +
            "') OR EXISTS (SELECT 1 FROM promises WHERE delivery_request_id='" + id +
            "') OR EXISTS (SELECT 1 FROM missions WHERE delivery_request_id='" + id +
            "') OR EXISTS (SELECT 1 FROM outbox_events WHERE customer_id='" + customerId +
            "') THEN RAISE EXCEPTION 'synthetic intake state check failed'; END IF; END $smoke$;"
          )
          console.log('PASS: packaged merchant intake, same-key replay, denied foreign branch and read-only key, no quote/promise/mission')
        }
        // Reload forces re-entry; the credential must not persist to storage or URL.
        assert(await scalarStorageEmpty(page))
        assert.equal(page.url(), origin + shell.path)
        await page.reload()
        await page.getByLabel(shell.label, { exact: true }).waitFor()
        assert.equal(await page.getByLabel(shell.label, { exact: true }).inputValue(), '')
      } else {
        await page.getByRole('alert').waitFor({ state: 'visible' })
        assert.equal(await page.getByText(ownName, { exact: true }).count(), 0)
      }
    } finally {
      await context.close()
    }
  }
  for (const shell of shells) await checkShell(shell, 200)
  step = 'revoke synthetic key in disposable DB'
  postgres("UPDATE customer_api_keys SET revoked_at=now() WHERE key_id='" + keyId + "';")
  for (const shell of shells) await checkShell(shell, 401)
  console.log('PASS: packaged web/mobile merchant browser, own branch only, no credential persistence, revoked key denied')

  step = 'verify isolated database restore target'
  const pgContainer = process.env.MONO_SMOKE_PG_CONTAINER_ID
  assert(/^[0-9a-f]{12,64}$/.test(pgContainer ?? '') && installedRequestId)
  const restoredDb = 'mono_container_restore_test'
  const recoveryOrigin = 'http://127.0.0.1:10002'
  const dockerSync = (...args) => {
    const result = spawnSync('docker', args, { stdio: 'ignore', timeout: 30000 })
    assert.equal(result.status, 0)
  }
  step = 'stream synthetic source backup into a clean disposable database'
  dockerSync('exec', pgContainer, 'createdb', '-U', 'mono', restoredDb)
  const restore = spawnSync('bash', ['-euo', 'pipefail', '-c',
    'docker exec "$1" pg_dump -U mono -Fc "$2" | docker exec -i "$1" pg_restore -U mono --exit-on-error --no-owner --no-acl -d "$3"', 'mono-fixture-restore', pgContainer, db, restoredDb],
    { stdio: 'ignore', timeout: 60000 })
  assert.equal(restore.status, 0)

  step = 'stop source API and block connections to the source database'
  dockerSync('stop', 'mono-container-stage-smoke')
  dockerSync('exec', pgContainer, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'mono', '-d', 'postgres',
    '-c', 'ALTER DATABASE mono_container_stage_test WITH ALLOW_CONNECTIONS false;')
  const sourceConnection = spawnSync('docker', ['exec', pgContainer, 'psql', '-X', '-U', 'mono', '-d', db, '-c', 'select 1'],
    { stdio: 'ignore', timeout: 10000 })
  assert.equal(sourceConnection.status, 2, 'source database must deny connections')
  const sourceApi = await fetch(origin + '/health/live', { signal: AbortSignal.timeout(3000) }).then(() => true, () => false)
  assert.equal(sourceApi, false, 'source API must be stopped')

  step = 'install same image against restored data with the migrator disabled'
  dockerSync('run', '--detach', '--name', 'mono-container-restore-smoke', '--network', 'host',
    '--env', 'ASPNETCORE_ENVIRONMENT=Staging', '--env', 'PORT=10002', '--env', 'MONO_AUTO_MIGRATE=false',
    '--env', 'ConnectionStrings__Mono=Host=127.0.0.1;Port=5432;Username=mono;Password=mono;Database=' + restoredDb,
    'mono-api:ci')
  let ready = false
  for (let attempt = 0; attempt < 30 && !ready; attempt++) {
    ready = await fetch(recoveryOrigin + '/health/ready', { signal: AbortSignal.timeout(1000) })
      .then(response => response.status === 200, () => false)
    if (!ready) await new Promise(done => setTimeout(done, 1000))
  }
  assert(ready)
  const readRestored = (path, credential) => fetch(recoveryOrigin + path, {
    headers: { 'X-Mono-API-Key': credential }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  step = 'verify restored exact request, merchant isolation, and saved revocation'
  const branchResponse = await readRestored('/v1/branches', readerKey)
  assert.equal(branchResponse.status, 200)
  const branches = await branchResponse.json()
  assert.deepEqual(branches.branches.map(branch => branch.branchId), [branchId])
  const restoredResponse = await readRestored(deliveryPath + '/' + installedRequestId, readerKey)
  assert.equal(restoredResponse.status, 200)
  const restored = await restoredResponse.json()
  assert.equal(restored.delivery_request_id, installedRequestId)
  assert.equal(restored.external_reference, syntheticReference)
  assert.equal(restored.status, 'RECEIVED')
  assert.equal(restored.quote, null)
  assert.equal(restored.promise, null)
  assert.equal(restored.mission_id, null)
  assert.equal((await readRestored('/v1/branches', key)).status, 401)
  console.log('PASS: restored disposable database boots without source or migrations; exact merchant intake, isolation and key revocation survive')
} catch {
  // Do not print browser API errors, page traces, raw request headers or database output.
  console.error('Merchant browser smoke failed at: ' + step)
  process.exitCode = 1
} finally {
  await browser?.close()
}
