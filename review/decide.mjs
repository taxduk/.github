#!/usr/bin/env node
/**
 * Posts the Taxd Reviewer's briefing on the PR as one comment (updated in place on each run) and
 * approves the PRs Claude is allowed to approve.
 *
 *   node review/decide.mjs --repo taxduk/<repo> --pr 42 --tier tier.json \
 *     --verdict review/verdict.json --review review/review.md [--dry-run]
 *
 * No model runs here: Claude writes files, and this script decides what they mean.
 *
 * PRs into a production branch (PROD_BRANCHES, e.g. main/master) are never approved by Claude: a
 * person approves them, with the briefing (or, for a promotion PR, the release briefing) to hand.
 *
 * Every other PR (into dev, qa, integration or a feature branch) is approved when ALL hold:
 *   - no hard stop in the risk tier (CI, the reviewer's rules, secrets, infrastructure)
 *   - the verdict is "approve" with confidence "high" or "medium"
 *   - there are no blocking or should-fix findings (nits are fine)
 *   - the review job succeeded and the PR head is still the commit Claude reviewed
 *   - APPROVER_TOKEN, a token for the dedicated Taxd Reviewer GitHub App, is set
 * A high-risk PR approved this way is labelled `high-risk`, so the release briefing lists it for
 * the person who approves the release to production.
 *
 * It never requests changes, dismisses a person's review, or merges. Comments use GITHUB_TOKEN;
 * only the approval uses the app, so "Allow GitHub Actions to approve pull requests" stays off.
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { renderSummary } from './risk-tier.mjs'

export const MARKER = '<!-- taxd-reviewer -->'
const VERDICTS = ['approve', 'request_changes', 'comment']
const SEVERITIES = ['blocking', 'should-fix', 'nit']
const CONFIDENCE = ['high', 'medium', 'low']
const MODES = ['off', 'on']

/** Checks Claude's verdict file. Returns the verdict, or null with the problems found. */
export function parseVerdict(text) {
  if (!text?.trim()) return { verdict: null, problems: ['Claude wrote no verdict.json'] }
  let v
  try {
    v = JSON.parse(text)
  } catch {
    return { verdict: null, problems: ['verdict.json is not valid JSON'] }
  }
  const problems = []
  if (!VERDICTS.includes(v?.verdict)) problems.push(`verdict must be one of ${VERDICTS.join(', ')}`)
  if (!Array.isArray(v?.findings)) problems.push('findings must be an array')
  else if (v.findings.some((f) => !SEVERITIES.includes(f?.severity))) {
    problems.push(`each finding needs a severity: ${SEVERITIES.join(', ')}`)
  }
  if (v?.confidence !== undefined && !CONFIDENCE.includes(v.confidence)) {
    problems.push(`confidence must be one of ${CONFIDENCE.join(', ')}`)
  }
  return problems.length ? { verdict: null, problems } : { verdict: v, problems }
}

export const HIGH_RISK_LABEL = 'high-risk'

/** Branch list from "main, master" style input. */
export const branchList = (text) => String(text ?? '').split(',').map((b) => b.trim()).filter(Boolean)

/**
 * What the reviewer does. Pure, so it can be tested without GitHub.
 *
 * @returns {{ outcome: 'approve'|'person'|'changes', label: string, approveNow: boolean, highRisk: boolean }}
 */
/** Why a PR is high risk, short and de-duplicated: "tax calculation", "author new to x/". */
export function flagReasons(tier) {
  const reasons = (tier.escalations ?? [])
    .filter((e) => e.code !== 'hard-stop')
    .map((e) => String(e.reason ?? e.why).split(':')[0].trim().slice(0, 80))
  return [...new Set(reasons)].slice(0, 5)
}

export function decide({ tier, verdict, mode, baseRef, prodBranches, reviewSucceeded, headMoved, canApprove = true }) {
  const highRisk = tier.tier !== 'claude'
  const reasons = highRisk ? flagReasons(tier) : []
  // "off" is the kill switch: comments only. Without the app token nothing can be approved.
  const live = mode !== 'off' && canApprove
  const person = (why) => ({ outcome: 'person', label: `Needs a person to approve (${why})`, approveNow: false, highRisk, reasons })

  if (prodBranches.includes(baseRef)) return person(`\`${baseRef}\` is a production branch`)
  if (tier.hardStop) return person('hard stop in the risk tier')
  if (!reviewSucceeded || !verdict) return person('no valid verdict from Claude')

  const serious = verdict.findings.filter((f) => f.severity !== 'nit')
  if (serious.length) {
    return {
      outcome: 'changes',
      label: `${serious.length} finding${serious.length > 1 ? 's' : ''} for the author to fix, then Claude reviews again`,
      approveNow: false,
      highRisk,
      reasons,
    }
  }
  if (verdict.verdict !== 'approve') return person(`Claude's verdict was "${verdict.verdict}"`)
  if (verdict.confidence === 'low') return person('Claude had low confidence')
  if (headMoved) return person('new commits since the review; a fresh review is running')
  if (!live) return person(mode === 'off' ? 'approvals are switched off' : 'the Taxd Reviewer app is not set up')

  return {
    outcome: 'approve',
    label: highRisk
      ? `Approved by Claude so QA can test it; flagged high risk (${reasons.join('; ') || 'see below'}), so a person confirms it before production`
      : 'Approved by Claude',
    approveNow: true,
    highRisk,
    reasons,
  }
}

/** Stops the comment pinging people or teams named in model output. */
export function defuseMentions(text) {
  return text.replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, '$1@​')
}

/** Last line of defence if a prompt-injected PR gets the model to echo a credential. */
export function redactSecrets(text) {
  return text.replace(
    /\b(sk-ant-[\w-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|(?:AKIA|ASIA)[A-Z0-9]{16})/g,
    '[redacted]',
  )
}

const clean = (s) => redactSecrets(defuseMentions(String(s)))

export function renderComment({ tier, verdict, problems, review, decision, meta }) {
  const modeNote = meta.mode === 'off'
    ? 'Approvals are switched off: comments only.'
    : 'Claude approves PRs into dev and QA that pass every rule; production needs a person. Reply to this comment to challenge it.'
  // One line of data per run, so agreement with human reviewers can be measured later.
  const data = {
    tier: tier.tier,
    verdict: verdict?.verdict ?? null,
    confidence: verdict?.confidence ?? null,
    outcome: decision.outcome,
    highRisk: decision.highRisk,
    reasons: (decision.reasons ?? []).map(clean),
    hardStop: Boolean(tier.hardStop),
    mode: meta.mode,
    sha: meta.reviewedSha,
  }
  const body = [
    MARKER,
    `<!-- taxd-reviewer-data ${JSON.stringify(data)} -->`,
    `### Taxd Reviewer`,
    '',
    `**${decision.label}.** ${modeNote}`,
    '',
    renderSummary(tier),
    '',
  ]
  if (verdict) {
    const summary = verdict.summary ? `: ${clean(verdict.summary)}` : ''
    body.push(`**Claude's verdict:** \`${verdict.verdict}\`${summary}`, '')
  } else {
    body.push(`**Claude's verdict could not be read:** ${problems.join('; ')}`, '')
  }
  body.push('---', '', review.trim() ? clean(review.trim()) : '_Claude wrote no briefing._', '')
  const footer = [
    meta.model,
    meta.reviewedSha && `reviewed ${meta.reviewedSha.slice(0, 7)}`,
    meta.runUrl && `[run](${meta.runUrl})`,
  ].filter(Boolean)
  if (footer.length) body.push(`<sub>${footer.join(' · ')}</sub>`)
  const text = body.join('\n')
  return text.length > 65000
    ? `${text.slice(0, 64900)}\n\n_…truncated; full output is in the run's artifacts._`
    : text
}

async function api(method, apiPath, token, payload) {
  const res = await fetch(`https://api.github.com/${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(payload ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  })
  if (!res.ok) throw new Error(`${method} ${apiPath}: ${res.status} ${await res.text()}`)
  return res.json()
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

const read = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '')

async function main() {
  const repo = arg('repo')
  const number = Number(arg('pr'))
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  const mode = process.env.APPROVE_MODE ?? 'on'
  if (!repo || !number || !token || !MODES.includes(mode)) {
    console.error('Usage: GITHUB_TOKEN=… APPROVE_MODE=off|on PROD_BRANCHES=main,master node review/decide.mjs --repo owner/name --pr N --tier … --verdict … --review …')
    process.exit(2)
  }

  const tier = JSON.parse(read(arg('tier')))
  const { verdict, problems } = parseVerdict(read(arg('verdict')))
  const reviewedSha = process.env.REVIEWED_SHA
  const approverToken = process.env.APPROVER_TOKEN
  const prodBranches = branchList(process.env.PROD_BRANCHES ?? 'main,master,production')
  if (mode === 'on' && !approverToken) {
    console.log('::warning::approve_mode is "on" but there is no Taxd Reviewer app token, so nothing is approved.')
  }
  const pr = await api('GET', `repos/${repo}/pulls/${number}`, token)
  const decision = decide({
    tier,
    verdict,
    mode,
    baseRef: pr.base.ref,
    prodBranches,
    reviewSucceeded: process.env.REVIEW_RESULT === 'success',
    headMoved: Boolean(reviewedSha) && pr.head.sha !== reviewedSha,
    canApprove: Boolean(approverToken),
  })
  const body = renderComment({
    tier,
    verdict,
    problems,
    review: read(arg('review')),
    decision,
    meta: { mode, model: process.env.MODEL, reviewedSha, runUrl: process.env.RUN_URL },
  })

  if (process.argv.includes('--dry-run')) {
    console.log(body)
    return
  }

  const comments = []
  for (let page = 1; page <= 10; page++) {
    const batch = await api('GET', `repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`, token)
    comments.push(...batch)
    if (batch.length < 100) break
  }
  const mine = comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER))
  if (mine) await api('PATCH', `repos/${repo}/issues/comments/${mine.id}`, token, { body })
  else await api('POST', `repos/${repo}/issues/${number}/comments`, token, { body })

  if (decision.highRisk && !prodBranches.includes(pr.base.ref)) {
    // The release briefing lists every high-risk PR in a promotion for the person who approves it.
    await api('POST', `repos/${repo}/issues/${number}/labels`, token, { labels: [HIGH_RISK_LABEL] })
  }

  if (decision.approveNow) {
    // commit_id pins the approval to the reviewed commit; with "dismiss stale approvals" on, a new
    // push removes it and the next run decides again.
    await api('POST', `repos/${repo}/pulls/${number}/reviews`, approverToken, {
      event: 'APPROVE',
      commit_id: reviewedSha,
      body: `Approved by the Taxd Reviewer: no blocking or should-fix findings${decision.highRisk ? `. Flagged high risk (${decision.reasons.join('; ')}): approved so QA can test it in dev, and listed in the release briefing so a person confirms it before production` : ''}. Briefing in the comment above.`,
    })
  }

  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${decision.label}**\n`)
  console.log(decision.label)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
