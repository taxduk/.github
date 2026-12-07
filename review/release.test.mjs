// The release gate: when a promotion PR may be approved by the Taxd Reviewer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { assessRelease, renderRelease } from './release.mjs'

const pr = (over = {}) => ({ number: 1, title: 't', author: 'a', approvedByClaude: true, approvedByPerson: false, highRisk: false, hardStop: false, ...over })

test('dev → qa is approved when every PR in the batch was approved', () => {
  assert.equal(assessRelease({ prs: [pr(), pr({ number: 2, approvedByClaude: false, approvedByPerson: true })], toProduction: false }).approveNow, true)
})

test('a release to production is never approved here', () => {
  assert.equal(assessRelease({ prs: [pr({ approvedByPerson: true })], toProduction: true }).approveNow, false)
})

test('a PR merged without approval, or a commit pushed directly, holds the batch', () => {
  assert.equal(assessRelease({ prs: [pr({ approvedByClaude: false })], toProduction: false }).approveNow, false)
  assert.equal(assessRelease({ prs: [pr()], toProduction: false, unlinkedCommits: 1 }).approveNow, false)
  assert.equal(assessRelease({ prs: [], toProduction: false }).approveNow, false)
})

test('high-risk PRs Claude approved alone are listed for the release approver', () => {
  const r = assessRelease({ prs: [pr({ highRisk: true }), pr({ number: 2, highRisk: true, approvedByPerson: true })], toProduction: true })
  assert.deepEqual(r.highRiskClaudeOnly.map((p) => p.number), [1])
})

test('the release briefing says why each Claude-only high-risk PR was flagged', () => {
  const prs = [{ number: 7, title: 'fix SA105', author: 'dev', approvedByClaude: true, approvedByPerson: false, highRisk: true, hardStop: false, reasons: ['tax calculation'] }]
  const result = assessRelease({ prs, toProduction: true })
  const body = renderRelease({ base: 'master', head: 'qa', prs, result, toProduction: true, unlinkedCommits: 0 })
  assert.match(body, /- #7 fix SA105 \(dev\): tax calculation/)
})
