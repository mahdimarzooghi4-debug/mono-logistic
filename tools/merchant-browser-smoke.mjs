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
    "INSERT INTO customer_api_keys (key_id, customer_id, secret_hash, scopes, expires_at) VALUES ('" + keyId + "', '" + customerId + "', '" + hash + "', ARRAY['branches.read', 'delivery-requests.read'], now() + interval '10 minutes');",
    'COMMIT;',
  ].join('\n'))
  step = 'launch isolated browser'
  browser = await chromium.launch({ headless: true })
  async function checkShell(shell, expectedStatus) {
    step = shell.path + ' connect and check scoped response ' + expectedStatus
    const context = await browser.newContext({ viewport: shell.viewport, serviceWorkers: 'block' })
    try {
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        return url.origin === origin && route.request().method() === 'GET' ? route.continue() : route.abort()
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
} catch {
  // Do not print browser API errors, page traces, raw request headers or database output.
  console.error('Merchant browser smoke failed at: ' + step)
  process.exitCode = 1
} finally {
  await browser?.close()
}
