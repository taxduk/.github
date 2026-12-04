// node --test review/*.test.mjs  — the approval gate. Only this decides whether Claude approves, so every way
// out of "approve" is pinned here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, flagReasons, parseVerdict, redactSecrets, branchList } from './decide.mjs'

const low = { tier: 'claude', hardStop: false }
const high = { tier: 'james', hardStop: false }
const stop = { tier: 'james', hardStop: true }
const clean = { verdict: 'approve', confidence: 'high', findings: [{ severity: 'nit', file: 'a.js', line: 1 }] }
const prod = ['main', 'master']
const run = (over = {}) =>
  decide({ tier: low, verdict: clean, mode: 'on', baseRef: 'dev', prodBranches: prod, reviewSucceeded: true, headMoved: false, ...over })

test('approves a clean PR into dev, qa, integration or a feature branch', () => {
  for (const baseRef of ['dev', 'qa', 'integration', 'feature/tax-1-thing']) {
    const d = run({ baseRef })
    assert.equal(d.outcome, 'approve', baseRef)
    assert.equal(d.approveNow, true, baseRef)
  }
})

test('never approves a PR into a production branch, however clean', () => {
  for (const baseRef of prod) {
    const d = run({ baseRef })
    assert.equal(d.outcome, 'person')
    assert.equal(d.approveNow, false)
  }
})

test('approves a high-risk PR into dev, and flags it for the release approver', () => {
  const d = run({ tier: high })
  assert.equal(d.approveNow, true)
  assert.equal(d.highRisk, true)
})

test('a hard stop always needs a person, on every branch', () => {
  for (const baseRef of ['dev', 'qa', 'main']) assert.equal(run({ tier: stop, baseRef }).approveNow, false)
})

test('any blocking or should-fix finding stops approval', () => {
  for (const severity of ['blocking', 'should-fix']) {
    const d = run({ verdict: { ...clean, findings: [{ severity }] } })
    assert.equal(d.outcome, 'changes')
    assert.equal(d.approveNow, false)
  }
})

test('a comment verdict, low confidence, a failed review or a moved head all go to a person', () => {
  assert.equal(run({ verdict: { ...clean, verdict: 'comment' } }).approveNow, false)
  assert.equal(run({ verdict: { ...clean, confidence: 'low' } }).approveNow, false)
  assert.equal(run({ reviewSucceeded: false }).approveNow, false)
  assert.equal(run({ verdict: null }).approveNow, false)
  assert.equal(run({ headMoved: true }).approveNow, false)
})

test('the off switch and a missing app token stop every approval', () => {
  assert.equal(run({ mode: 'off' }).approveNow, false)
  assert.equal(run({ canApprove: false }).approveNow, false)
})

test('branch lists are trimmed', () => {
  assert.deepEqual(branchList(' main, master ,,production'), ['main', 'master', 'production'])
})

test('a malformed verdict is rejected', () => {
  assert.equal(parseVerdict('').verdict, null)
  assert.equal(parseVerdict('{not json').verdict, null)
  assert.equal(parseVerdict('{"verdict":"merge","findings":[]}').verdict, null)
  assert.equal(parseVerdict('{"verdict":"approve","findings":[{"severity":"minor"}]}').verdict, null)
  assert.equal(parseVerdict('{"verdict":"approve","confidence":"sure","findings":[]}').verdict, null)
  assert.ok(parseVerdict(JSON.stringify(clean)).verdict)
})

test('credentials are redacted from model output', () => {
  assert.equal(redactSecrets('key AKIAABCDEFGHIJKLMNOP and ghp_' + 'a'.repeat(30)), 'key [redacted] and [redacted]')
})

test('a high-risk approval says why it is flagged, without file lists', async () => {
  const { assessPr } = await import('./risk-tier.mjs')
  const config = { alwaysJames: [{ pattern: 'calc/**', why: 'tax calculation: a person confirms the figures' }], hardStops: [], testPaths: [], generated: [], sizeNoteLines: 300, maxClaudeLines: 400 }
  const tier = assessPr({
    pr: { number: 1, title: 'fix TAX-1', author: 'dev', headRef: 'x', baseRef: 'dev' },
    files: [{ filename: 'calc/sa100.js', status: 'modified', additions: 3, deletions: 1 }],
    labels: [], config,
    history: { authorIsNew: false, areasNewToAuthor: ['calc'], areaLookupsCapped: false },
  })
  assert.deepEqual(flagReasons(tier), ['tax calculation', 'author new to calc/'])
  const d = decide({ tier, verdict: { verdict: 'approve', confidence: 'high', findings: [] }, mode: 'on', baseRef: 'dev', prodBranches: ['master'], reviewSucceeded: true, headMoved: false })
  assert.equal(d.outcome, 'approve')
  assert.match(d.label, /QA can test it; flagged high risk \(tax calculation; author new to calc\/\)/)
})
