const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const SRC = f => path.join(ROOT, 'src/app/server', f)

// Legacy /dbclient and /common/s share the verifier injected by dispatch-center.
// Keeping the dependency inverted prevents the former require cycle.
describe('dbclient-ws verify injection contract', () => {
  const dbc = fs.readFileSync(SRC('db-client-ws.js'), 'utf8')
  const dc = fs.readFileSync(SRC('dispatch-center.js'), 'utf8')

  test('db-client-ws does not import its caller', () => {
    assert.doesNotMatch(dbc, /require\(\s*['"]\.\/(dispatch-center|ws-verify)['"]\s*\)/)
  })

  test('dispatch-center injects its verifier into the legacy endpoint', () => {
    assert.match(dbc, /function\s+registerDbClientWs\s*\(\s*app,\s*verify\s*\)/)
    assert.match(dbc, /verify\(req\)/)
    assert.match(dc, /registerDbClientWs\(app,\s*verify\)/)
    assert.match(dc, /process\.env\.desktopDocumentAuth\s*!==\s*'1'/)
  })

  test('dispatch-center retains token and legacy authentication checks', () => {
    assert.match(dc, /to\s*!==\s*tokenElecterm/)
    assert.match(dc, /requireAuth\s*===\s*'yes'/)
    assert.match(dc, /globalState\.authed/)
    assert.match(dc, /tokenElecterm\s*}\s*=\s*process\.env/)
    assert.ok(dc.includes('exports.verifyWs = verify'))
  })

  test('document-auth mode uses the authorized common action instead', () => {
    assert.match(dc, /'db-client':\s*dispatchDbClient/)
    assert.match(dc, /'tunnel-op':\s*tunnelOp/)
  })
})
