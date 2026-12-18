import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const origin = 'http://127.0.0.1:10000'
const issuer = 'https://127.0.0.1:10001'
const audience = 'mono-ops-disposable-smoke'
const db = 'mono_container_stage_test'
const hex = size => randomBytes(size).toString('hex')
const customerId = 'cus_' + hex(16)
const branchId = 'br_' + hex(16)
const requestId = 'drq_' + hex(16)
const missionId = 'mis_' + hex(16)
const quoteId = 'qte_' + hex(16)
const promiseId = 'prm_' + hex(16)
const queuePath = '/operations/v1/dispatch/queue'
const detailPath = '/operations/v1/missions/' + missionId

function postgres(sql) {
  const result = spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', '5432',
    '-U', 'mono', '-d', db], { input: sql, stdio: ['pipe', 'ignore', 'ignore'], timeout: 10000 })
  assert.equal(result.status, 0)
}
function seed() {
  const decision = 'test-decision-' + hex(8)
  const h = hex(32)
  postgres([
    'BEGIN;',
    "INSERT INTO customers (customer_id,legal_name,status,created_at) VALUES ('" + customerId + "','Synthetic operations merchant','ACTIVE',now());",
    "INSERT INTO branches (branch_id,customer_id,name,status) VALUES ('" + branchId + "','" + customerId + "','Synthetic branch','ACTIVE');",
    "INSERT INTO delivery_requests (delivery_request_id,customer_id,branch_id,external_reference,idempotency_key,request_hash,request_payload,status) VALUES ('" + requestId + "','" + customerId + "','" + branchId + "','synthetic-ops','" + hex(8) + "','" + h + "','{}','RECEIVED');",
    "INSERT INTO delivery_quote_versions (customer_id,delivery_request_id,quote_id,version,issued_at,expires_at,snapshot_hash,snapshot,created_at) VALUES ('" + customerId + "','" + requestId + "','" + quoteId + "',1,now(),now()+interval '20 minutes','" + h + "','{}',now());",
    "INSERT INTO promises (promise_id,customer_id,delivery_request_id,current_version,latest_decision_id,committed_delivery_at,outcome,safety_buffer_ticks,safety_buffer_policy_version,policy_versions,reason_codes,updated_at) VALUES ('" + promiseId + "','" + customerId + "','" + requestId + "',1,'" + decision + "',now()+interval '30 minutes','ACCEPTED',0,'smoke','{}','[]',now());",
    "INSERT INTO promise_versions (promise_id,customer_id,version,decision_id,proposal_hash,proposal,event_id,created_at) VALUES ('" + promiseId + "','" + customerId + "',1,'" + decision + "','" + h + "','{}','evt_" + hex(16) + "',now());",
    "INSERT INTO missions (mission_id,customer_id,delivery_request_id,quote_id,quote_version,promise_id,promise_version,status,committed_delivery_at,created_at) VALUES ('" + missionId + "','" + customerId + "','" + requestId + "','" + quoteId + "',1,'" + promiseId + "',1,'SEARCHING_COURIER',now()+interval '30 minutes',now());",
    "INSERT INTO outbox_events (event_id,event_type,event_version,occurred_at,producer,correlation_id,customer_id,aggregate_type,aggregate_id,sequence,data,created_at,published_at) VALUES ('evt_" + hex(16) + "','mission.created',1,now()-interval '1 minute','smoke','synthetic-ops','" + customerId + "','mission','" + missionId + "',1,'{}',now(),now()), ('evt_" + hex(16) + "','mission.searching_courier',1,now(),'smoke','synthetic-ops','" + customerId + "','mission','" + missionId + "',2,'{}',now(),now());",
    'COMMIT;',
  ].join('\n'))
}

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
let browser, jwksFixture
let step = 'verify isolated CI environment'
try {
  assert(process.env.GITHUB_ACTIONS === 'true' && process.env.MONO_CONTAINER_BROWSER_SMOKE === 'true')
  assert(process.env.MONO_BROWSER_TOOLS_DIR && process.env.MONO_OPS_FIXTURE_TLS_DIR)
  const require = createRequire(resolve(process.env.MONO_BROWSER_TOOLS_DIR, 'package.json'))
  const { chromium } = require('playwright')
  step = 'seed temporary operations queue'
  seed()
  step = 'start disposable TLS metadata and public JWKS fixture'
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = 'ci-fixture-' + hex(8)
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }
  const fixtureDirectory = process.env.MONO_OPS_FIXTURE_TLS_DIR
  jwksFixture = createServer({
    cert: readFileSync(resolve(fixtureDirectory, 'ca.pem')),
    key: readFileSync(resolve(fixtureDirectory, 'server.key')),
  }, (req, res) => {
    const body = req.method !== 'GET' ? null : req.url === '/.well-known/openid-configuration'
      ? { issuer, jwks_uri: issuer + '/jwks' }
      : req.url === '/jwks' ? { keys: [jwk] } : null
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise((ok, fail) => jwksFixture.once('error', fail).listen(10001, '127.0.0.1', ok))

  function fixtureJwt(role, mfa) {
    const now = Math.floor(Date.now() / 1000)
    const claims = { sub: 'synthetic-ops-browser', iss: issuer, aud: audience,
      nbf: now - 60, iat: now, exp: now + 300, 'mono/role': role }
    if (mfa) claims['mono/mfa'] = 'true'
    const part = b64({ alg: 'RS256', typ: 'JWT', kid }) + '.' + b64(claims)
    return part + '.' + sign('RSA-SHA256', Buffer.from(part), privateKey).toString('base64url')
  }
  step = 'launch isolated browser'
  browser = await chromium.launch({ headless: true })
  async function check(token, status) {
    step = 'verify operations queue status ' + status
    const context = await browser.newContext({ serviceWorkers: 'block' })
    try {
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        return url.origin === origin && route.request().method() === 'GET' ? route.continue() : route.abort()
      })
      const page = await context.newPage()
      await page.goto(origin)
      if (!token) {
        const denied = await page.evaluate(async path => (await fetch(path, { cache: 'no-store' })).status, queuePath)
        assert.equal(denied, status)
        assert.equal(await page.getByText(missionId, { exact: true }).count(), 0)
        return
      }
      await page.getByRole('button', { name: 'اتصال API', exact: true }).first().click()
      await page.getByLabel('توکن Bearer', { exact: true }).fill(token)
      const pendingQueue = page.waitForResponse(response => new URL(response.url()).pathname === queuePath)
      await page.getByRole('button', { name: 'اتصال و دریافت داده', exact: true }).click()
      const queue = await pendingQueue
      assert.equal(queue.status(), status)
      assert((await queue.request().allHeaders()).authorization === 'Bearer ' + token)
      if (status !== 200) {
        assert.equal(await page.getByText(missionId, { exact: true }).count(), 0)
        return
      }
      const result = await queue.json()
      assert.deepEqual(result.items.map(item => [item.mission_id, item.delivery_request_id, item.active_offer]), [[missionId, requestId, null]])
      step = 'verify queued mission is rendered without assigned courier'
      await page.getByRole('button', { name: 'مأموریت‌ها', exact: true }).click()
      const row = page.getByRole('row').filter({ hasText: missionId })
      await row.getByText('در صف تخصیص', { exact: true }).waitFor()
      await row.getByText('بدون پیک', { exact: true }).waitFor()
      step = 'verify exact mission detail and rendered timeline'
      const pendingDetail = page.waitForResponse(response => new URL(response.url()).pathname === detailPath)
      const pendingTimeline = page.waitForResponse(response => new URL(response.url()).pathname === detailPath + '/timeline')
      await row.getByRole('button', { name: 'جزئیات مأموریت ' + missionId }).click()
      const [detail, timeline] = await Promise.all([pendingDetail, pendingTimeline])
      assert.equal(detail.status(), 200)
      assert.equal(timeline.status(), 200)
      const mission = await detail.json()
      assert.equal(mission.mission_id, missionId)
      assert.equal(mission.status, 'SEARCHING_COURIER')
      const history = await timeline.json()
      assert.equal(history.mission_id, missionId)
      assert.deepEqual(history.events.map(event => event.event_type), ['mission.created', 'mission.searching_courier'])
      await page.getByText('جست‌وجوی پیک آغاز شد', { exact: true }).waitFor({ state: 'visible' })
      assert(await page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0 && !document.cookie))
    } finally {
      await context.close()
    }
  }
  await check(null, 401)
  await check(fixtureJwt('MONO_OPERATOR', true), 403)
  await check(fixtureJwt('MONO_ADMIN', false), 401)
  await check(fixtureJwt('MONO_ADMIN', true), 200)
  console.log('PASS: packaged operations browser authorized queue and same-mission timeline; anonymous, wrong role, and no MFA denied')
} catch {
  // Avoid printing test tokens, signing keys, traces or DB command/error output.
  console.error('Operations browser smoke failed at: ' + step)
  process.exitCode = 1
} finally {
  await browser?.close()
  await new Promise(done => jwksFixture ? jwksFixture.close(done) : done())
}
