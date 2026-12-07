#!/usr/bin/env node
/**
 * How often people overruled the Taxd Reviewer. Run it weekly per repo; an overruled approval
 * (Claude approved, a person then asked for changes) means REVIEW.md or the tiers need tightening.
 *
 *   gh auth status && node review/measure.mjs --repo taxduk/Taxd-Core [--limit 100]
 *
 * For each merged or closed PR that has a reviewer comment, it reads the hidden data line the
 * reviewer writes (`<!-- taxd-reviewer-data {...} -->`) and compares it with the human reviews:
 *
 *   Claude approved, no person asked for changes          -> fine
 *   Claude approved, a person then asked for changes      -> overruled: a rule to tighten
 *   findings for the author, a person approved untouched  -> noisy (Claude stricter than people)
 *
 * Any overruled approval is worth reading; if they recur, set approve_mode: 'off' in that repo while
 * the rules are fixed.
 */
import { execFileSync } from 'node:child_process'

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`)
  return i === -1 ? d : process.argv[i + 1]
}
const repo = arg('repo')
if (!repo) {
  console.error('Usage: node review/measure.mjs --repo owner/name [--limit 100]')
  process.exit(2)
}
const gh = (...a) => JSON.parse(execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 64 << 20 }))

const prs = gh('pr', 'list', '-R', repo, '--state', 'all', '--limit', arg('limit', '100'),
  '--json', 'number,state,comments,reviews,author')
const rows = { safe: [], unsafe: [], noisy: [], agreeChanges: [], escalated: 0, unreviewed: 0 }

for (const pr of prs) {
  if (pr.state === 'OPEN') continue
  const mine = [...pr.comments].reverse().find((c) => c.body?.includes('<!-- taxd-reviewer-data'))
  const m = mine?.body.match(/<!-- taxd-reviewer-data (\{.*?\}) -->/)
  if (!m) { rows.unreviewed++; continue }
  const data = JSON.parse(m[1])
  const people = pr.reviews.filter((r) => !r.author?.login?.endsWith('[bot]') && r.author?.login !== 'github-actions')
  const changes = people.some((r) => r.state === 'CHANGES_REQUESTED')
  const approved = people.some((r) => r.state === 'APPROVED')
  if (data.outcome === 'escalate' || data.outcome === 'person') rows.escalated++
  else if (data.outcome === 'approve') (changes ? rows.unsafe : rows.safe).push(pr.number)
  else if (data.outcome === 'changes') (approved && !changes ? rows.noisy : rows.agreeChanges).push(pr.number)
}

const n = (a) => a.length
console.log(`${repo}: ${prs.length} PRs read`)
console.log(`  Claude approved, nobody objected:        ${n(rows.safe)}`)
console.log(`  Claude approved, a person asked changes: ${n(rows.unsafe)}  ${rows.unsafe.map((x) => `#${x}`).join(' ')}`)
console.log(`  findings, a person also asked changes:   ${n(rows.agreeChanges)}`)
console.log(`  findings, a person approved untouched:   ${n(rows.noisy)}  ${rows.noisy.slice(0, 15).map((x) => `#${x}`).join(' ')}`)
console.log(`  sent to a person by the tier or verdict: ${rows.escalated}`)
console.log(`  no reviewer comment:                     ${rows.unreviewed}`)
console.log(n(rows.unsafe) ? '\nRead the overruled approvals above and tighten REVIEW.md or the tiers.' : '\nNo approvals were overruled.')
