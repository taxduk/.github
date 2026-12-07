#!/usr/bin/env node
/**
 * Release briefing for a promotion PR (dev → qa, qa → master/main, integration → main): what is
 * in the batch, who approved each change, and what the person approving the release should look at.
 * No model runs here.
 *
 *   node review/release.mjs --repo taxduk/<repo> --pr 1684 [--dry-run]
 *
 * Into a production branch (PROD_BRANCHES): never approved here. The comment lists the high-risk
 * PRs Claude approved alone, the hard stops, and anything that merged without an approval, so the
 * person approving the release knows exactly where to look.
 *
 * Into anything else (dev → qa): approved by the Taxd Reviewer app when every PR in the batch had
 * an approval (Claude's or a person's) on its last commit. Otherwise a person approves.
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { branchList, HIGH_RISK_LABEL, defuseMentions } from './decide.mjs'

export const MARKER = '<!-- taxd-release -->'

/**
 * Pure summary of a batch, so it can be tested without GitHub.
 * @param {{ number: number, title: string, author: string, approvedByClaude: boolean,
 *           approvedByPerson: boolean, highRisk: boolean, hardStop: boolean, reasons?: string[] }[]} prs
 */
export function assessRelease({ prs, toProduction, unlinkedCommits = 0 }) {
  const unapproved = prs.filter((p) => !p.approvedByClaude && !p.approvedByPerson)
  const highRiskClaudeOnly = prs.filter((p) => p.highRisk && p.approvedByClaude && !p.approvedByPerson)
  const hardStops = prs.filter((p) => p.hardStop)
  const problems = []
  if (unapproved.length) problems.push(`${unapproved.length} PR(s) merged without an approval`)
  if (unlinkedCommits) problems.push(`${unlinkedCommits} commit(s) aren't from any PR (pushed directly)`)
  const approveNow = !toProduction && prs.length > 0 && problems.length === 0
  return { approveNow, unapproved, highRiskClaudeOnly, hardStops, problems }
}

export function renderRelease({ base, head, prs, result, toProduction, unlinkedCommits }) {
  const link = (p) => `#${p.number} ${defuseMentions(p.title)} (${defuseMentions(p.author)})`
  const who = (p) => [p.approvedByPerson && 'a person', p.approvedByClaude && 'Claude'].filter(Boolean).join(' and ') || '**nobody**'
  const lines = [MARKER, `### Release briefing: \`${head}\` → \`${base}\``, '']
  const count = `${prs.length} PR${prs.length === 1 ? '' : 's'}`
  const flagged = result.highRiskClaudeOnly.length + result.hardStops.length + result.unapproved.length
  if (toProduction) {
    lines.push(`**A person approves this release** (${count}). ${flagged ? 'Look first at:' : 'Nothing in it is high risk or unapproved.'}`, '')
  } else {
    lines.push(result.approveNow
      ? `**Approved by the Taxd Reviewer:** every PR in this batch was approved on its last commit.`
      : `**Needs a person to approve:** ${result.problems.join('; ')}.`, '')
  }
  const because = (p) => (p.reasons?.length ? `: ${p.reasons.map(defuseMentions).join('; ')}` : '')
  const section = (title, list, why, withReasons = false) => {
    if (!list.length) return
    lines.push(`**${title}** (${list.length})${why ? `: ${why}` : ''}`, ...list.map((p) => `- ${link(p)}${withReasons ? because(p) : ''}`), '')
  }
  section('High risk, approved by Claude alone', result.highRiskClaudeOnly, 'Claude approved these so QA could test them; no person has looked yet. Confirm each one', true)
  section('Hard stops', result.hardStops, 'CI, reviewer rules, secrets or infrastructure; a person approved these')
  section('Merged without an approval', result.unapproved, '')
  if (unlinkedCommits) lines.push(`**Commits not from a PR:** ${unlinkedCommits}.`, '')
  lines.push('<details><summary>Everything in this batch</summary>', '', '| PR | Approved by | Risk |', '|---|---|---|')
  for (const p of prs) lines.push(`| ${link(p)} | ${who(p)} | ${p.hardStop ? 'hard stop' : p.highRisk ? 'high' : 'low'} |`)
  lines.push('', '</details>')
  return lines.join('\n')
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

const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

async function paged(apiPath, token, max = 10) {
  const out = []
  for (let page = 1; page <= max; page++) {
    const batch = await api('GET', `${apiPath}${apiPath.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token)
    out.push(...batch)
    if (batch.length < 100) break
  }
  return out
}

async function main() {
  const repo = arg('repo')
  const number = Number(arg('pr'))
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  if (!repo || !number || !token) {
    console.error('Usage: GITHUB_TOKEN=… PROD_BRANCHES=main,master node review/release.mjs --repo owner/name --pr N')
    process.exit(2)
  }
  const prodBranches = branchList(process.env.PROD_BRANCHES ?? 'main,master,production')
  const approverLogin = process.env.APPROVER_LOGIN ?? ''
  const pr = await api('GET', `repos/${repo}/pulls/${number}`, token)
  const toProduction = prodBranches.includes(pr.base.ref)

  // Commits in the promotion, then the PRs that brought them in.
  const compare = await api('GET', `repos/${repo}/compare/${pr.base.sha}...${pr.head.sha}`, token)
  const byNumber = new Map()
  let unlinkedCommits = 0
  for (const c of compare.commits) {
    const pulls = await api('GET', `repos/${repo}/commits/${c.sha}/pulls`, token)
    const merged = pulls.filter((p) => p.merged_at && p.number !== number && !p.user.login.endsWith('[bot]'))
    if (!merged.length && c.parents.length < 2) unlinkedCommits++
    for (const p of merged) byNumber.set(p.number, p)
  }

  const prs = []
  for (const p of byNumber.values()) {
    const reviews = await paged(`repos/${repo}/pulls/${p.number}/reviews`, token)
    const onLast = reviews.filter((r) => r.state === 'APPROVED' && r.commit_id === p.head.sha)
    const comments = await paged(`repos/${repo}/issues/${p.number}/comments`, token)
    const data = [...comments].reverse().map((c) => c.body?.match(/<!-- taxd-reviewer-data (\{.*?\}) -->/)).find(Boolean)
    const parsed = data ? JSON.parse(data[1]) : {}
    prs.push({
      number: p.number,
      title: p.title,
      author: p.user.login,
      approvedByClaude: onLast.some((r) => approverLogin && r.user.login === approverLogin),
      approvedByPerson: onLast.some((r) => !r.user.login.endsWith('[bot]')),
      highRisk: Boolean(parsed.highRisk) || p.labels.some((l) => l.name === HIGH_RISK_LABEL),
      hardStop: Boolean(parsed.hardStop),
      reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String).slice(0, 5) : [],
    })
  }
  prs.sort((a, b) => a.number - b.number)

  const result = assessRelease({ prs, toProduction, unlinkedCommits })
  const body = renderRelease({ base: pr.base.ref, head: pr.head.ref, prs, result, toProduction, unlinkedCommits })
  if (process.argv.includes('--dry-run')) {
    console.log(body)
    return
  }

  const comments = await paged(`repos/${repo}/issues/${number}/comments`, token)
  const mine = comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(MARKER))
  if (mine) await api('PATCH', `repos/${repo}/issues/comments/${mine.id}`, token, { body })
  else await api('POST', `repos/${repo}/issues/${number}/comments`, token, { body })

  const approverToken = process.env.APPROVER_TOKEN
  if (result.approveNow && approverToken && process.env.APPROVE_MODE !== 'off') {
    await api('POST', `repos/${repo}/pulls/${number}/reviews`, approverToken, {
      event: 'APPROVE',
      commit_id: pr.head.sha,
      body: 'Approved by the Taxd Reviewer: every PR in this batch was approved on its last commit. Release briefing above.',
    })
  }
  console.log(toProduction ? 'Release to production: a person approves' : result.approveNow ? 'Approved' : `Needs a person: ${result.problems.join('; ')}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
