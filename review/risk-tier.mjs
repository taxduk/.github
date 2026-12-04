#!/usr/bin/env node
/**
 * Risk tier for a pull request, decided by fixed rules before any model reads the diff.
 *
 *   node review/risk-tier.mjs --repo taxduk/<repo> --pr 42 --out tier.json
 *
 * Needs GITHUB_TOKEN (or GH_TOKEN) with read access to pull requests and contents. Rules live in
 * .github/review-tiers.json; the workflow runs this script and that file from the PR's base
 * branch, so a PR can't change the rules it's judged by. See REVIEW.md.
 *
 * Tiers (what they mean for PRs into dev, QA, integration and feature branches; Claude never
 * approves a PR into a production branch):
 *   james   high risk: a sensitive path or an escalation signal. Claude may still approve it, and it
 *           is labelled `high-risk` and listed for the person who approves the release.
 *   claude  low risk.
 * A hard stop (config.hardStops: CI, the reviewer's rules, secrets, infrastructure) always needs a
 * person, on every branch: hardStop is true.
 *
 * Shared by every taxduk repo through taxduk/.github (workflows/claude-review.yml). Copied from
 * payload-site/scripts/review/risk-tier.mjs; contentSignoff, ticketPattern and maxClaudeLines are optional.
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Glob to RegExp: `**` spans folders, `*` stays inside one, a pattern without `/` matches at the root. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/'
      re += slash ? '(?:.*/)?' : '.*'
      i += slash ? 2 : 1
    } else if (c === '*') {
      re += '[^/]*'
    } else if (c === '?') {
      re += '[^/]'
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${re}$`)
}

export function matchesAny(filePath, globs) {
  return globs.some((g) => globToRegExp(g).test(filePath))
}

const DEPENDABOT = 'dependabot[bot]'

/** True when a Dependabot title is a grouped minor/patch update or a single non-major bump. */
export function isMinorOrPatchBump(title) {
  if (/minor-and-patch/i.test(title)) return true
  const m = title.match(/from v?(\d+)\.\S* to v?(\d+)\./i)
  return Boolean(m) && m[1] === m[2]
}

/**
 * Decide the tier. Pure: everything it needs is passed in, so it can be tested without GitHub.
 *
 * @param {object} input
 * @param {{number: number, title: string, body?: string|null, author: string, headRef: string, baseRef: string, headSha?: string}} input.pr
 * @param {{filename: string, status: string, additions: number, deletions: number, patch?: string}[]} input.files
 * @param {string[]} input.labels
 * @param {object} input.config  parsed .github/review-tiers.json
 * @param {{authorIsNew: boolean|null, areasNewToAuthor: string[], areaLookupsCapped: boolean}} input.history
 */
export function assessPr({ pr, files, labels, config, history }) {
  const escalations = []
  const notes = []
  // reason: the short why, without file lists, for labels and the release briefing.
  const escalate = (code, why, reason = why) => escalations.push({ code, why, reason })
  const note = (code, why) => notes.push({ code, why })
  const isBot = pr.author.endsWith('[bot]')

  const fileRows = files.map((f) => {
    const rule = config.alwaysJames.find((r) => matchesAny(f.filename, [r.pattern]))
    return {
      path: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      ...(rule ? { alwaysJames: rule.why } : {}),
    }
  })

  const sensitive = fileRows.filter((f) => f.alwaysJames)
  const dependabotOnly =
    pr.author === DEPENDABOT &&
    files.length > 0 &&
    files.every((f) => (config.dependabotFiles ?? ['package.json', 'package-lock.json']).includes(f.filename)) &&
    isMinorOrPatchBump(pr.title)
  // Hard stops: never approved by Claude, because they change the reviewer's own rules, CI,
  // secrets or infrastructure. A Dependabot minor/patch bump is the one exception.
  if (!dependabotOnly) {
    const stops = fileRows
      .map((f) => ({ path: f.path, rule: (config.hardStops ?? []).find((r) => matchesAny(f.path, [r.pattern])) }))
      .filter((x) => x.rule)
    for (const [why, group] of Map.groupBy(stops, (x) => x.rule.why)) {
      const shown = group.slice(0, 3).map((x) => x.path)
      const more = group.length > 3 ? ` and ${group.length - 3} more` : ''
      escalate('hard-stop', `${why}: ${shown.join(', ')}${more}`)
    }
  }

  if (dependabotOnly) {
    note('dependency-bump', 'Dependabot minor/patch update: Claude may review once CI is green')
  } else {
    const byRule = Map.groupBy(sensitive, (f) => f.alwaysJames)
    for (const [why, group] of byRule) {
      const shown = group.slice(0, 3).map((f) => f.path)
      const more = group.length > 3 ? ` and ${group.length - 3} more` : ''
      escalate('sensitive-path', `${why}: ${shown.join(', ')}${more}`, why)
    }
  }

  for (const label of labels) {
    // A label is a person asking for a person: a hard stop, so Claude never approves it.
    if ((config.escalateLabels ?? []).includes(label)) escalate('hard-stop', `labelled "${label}"`)
  }
  if (config.freeze) escalate('hard-stop', 'a change freeze is on (review-tiers.json)')

  const removedTests = files.filter(
    (f) => f.status === 'removed' && matchesAny(f.filename, config.testPaths),
  )
  for (const f of removedTests) escalate('test-removed', `${f.filename} deleted`, 'a test was deleted')

  // Optional: repos without seed content or prices leave contentSignoff out.
  const signoff = config.contentSignoff
  const signoffRe = signoff ? new RegExp(signoff.pattern) : null
  for (const f of signoff ? files : []) {
    if (!matchesAny(f.filename, signoff.paths)) continue
    if (f.patch === undefined) {
      escalate(
        'content-signoff',
        `${f.filename}: diff too large to check for prices or tax figures`,
      )
      continue
    }
    const added = f.patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    if (added.some((l) => signoffRe.test(l))) {
      escalate('content-signoff', `${f.filename}: ${signoff.why}`)
    }
  }

  if (!isBot) {
    if (history.authorIsNew === true) {
      escalate(
        'new-author',
        `${pr.author} has no commits here older than ${config.newAuthorDays} days`,
        'author new to the repo',
      )
    }
    for (const area of history.areasNewToAuthor) {
      escalate('outside-area', `${pr.author} hasn't changed ${area}/ before`, `author new to ${area}/`)
    }
    if (history.areaLookupsCapped) {
      note(
        'area-check-partial',
        `only the first ${config.maxAreaLookups} folders were checked for the author`,
      )
    }
  }

  const reviewedLines = files
    .filter((f) => !matchesAny(f.filename, config.generated))
    .reduce((n, f) => n + f.additions + f.deletions, 0)
  // Claude only approves PRs a person could check in one sitting; bigger ones go to a person.
  if (config.maxClaudeLines && reviewedLines > config.maxClaudeLines) {
    escalate('too-big', `${reviewedLines} changed lines outside generated files (Claude approves up to ${config.maxClaudeLines})`, `${reviewedLines} changed lines`)
  } else if (reviewedLines > config.sizeNoteLines) {
    note(
      'size',
      `${reviewedLines} changed lines outside generated files (guide: about ${config.sizeNoteLines}); check it is one concern`,
    )
  }

  const ticketRe = new RegExp(config.ticketPattern ?? 'TAX-\\d+')
  if (!isBot && ![pr.title, pr.headRef, pr.body ?? ''].some((s) => ticketRe.test(s))) {
    note('no-ticket', 'no Linear ticket id in the title, branch or description')
  }

  return {
    version: 1,
    tier: escalations.length ? 'james' : 'claude',
    hardStop: escalations.some((e) => e.code === 'hard-stop'),
    escalations,
    notes,
    reviewedLines,
    pr: {
      number: pr.number,
      author: pr.author,
      baseRef: pr.baseRef,
      headRef: pr.headRef,
      headSha: pr.headSha ?? null,
    },
    files: fileRows,
  }
}

/** Markdown for the job summary and the review comment. */
export function renderSummary(result) {
  const label = result.hardStop
    ? 'hard stop: a person must approve'
    : result.tier === 'james'
      ? 'high risk: flagged for the release approver'
      : 'low risk'
  const lines = [`**Risk tier: ${label}**`, '']
  if (result.escalations.length) {
    lines.push(result.hardStop ? 'Why:' : 'Why it\'s flagged (a person confirms it before production):', ...result.escalations.map((e) => `- ${e.why}`), '')
  }
  if (result.notes.length) {
    lines.push('Notes:', ...result.notes.map((n) => `- ${n.why}`), '')
  }
  lines.push(
    `${result.files.length} files, ${result.reviewedLines} changed lines outside generated files.`,
  )
  return lines.join('\n')
}

// ---------------------------------------------------------------------------------------------
// GitHub lookups (CLI only)

async function gh(apiPath, token) {
  const res = await fetch(`https://api.github.com/${apiPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!res.ok) throw new Error(`GET ${apiPath}: ${res.status} ${await res.text()}`)
  return res.json()
}

async function listFiles(repo, number, token) {
  const files = []
  for (let page = 1; page <= 30; page++) {
    const batch = await gh(`repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`, token)
    files.push(...batch)
    if (batch.length < 100) break
  }
  return files
}

async function hasCommit(repo, query, token) {
  const commits = await gh(`repos/${repo}/commits?per_page=1&${new URLSearchParams(query)}`, token)
  return commits.length > 0
}

async function authorHistory({ repo, pr, files, config, token }) {
  if (pr.author.endsWith('[bot]'))
    return { authorIsNew: null, areasNewToAuthor: [], areaLookupsCapped: false }

  const cutoff = new Date(Date.now() - config.newAuthorDays * 864e5)
  const created = new Date((await gh(`repos/${repo}`, token)).created_at)
  // A young repo has no history to judge by, so the check waits until it is old enough.
  const authorIsNew =
    created < cutoff
      ? !(await hasCommit(
          repo,
          { sha: pr.baseRef, author: pr.author, until: cutoff.toISOString() },
          token,
        ))
      : null

  const areas = [
    ...new Set(
      files
        .filter((f) => !matchesAny(f.filename, config.generated))
        .map((f) => path.posix.dirname(f.filename))
        .filter((d) => d !== '.'),
    ),
  ]
  const checked = areas.slice(0, config.maxAreaLookups)
  const byAuthor = (p) => hasCommit(repo, { sha: pr.baseRef, author: pr.author, path: p }, token)
  const byAnyone = (p) => hasCommit(repo, { sha: pr.baseRef, path: p }, token)
  const areasNewToAuthor = new Set()
  for (const area of checked) {
    if (await byAuthor(area)) continue
    if (await byAnyone(area)) {
      areasNewToAuthor.add(area)
      continue
    }
    // A brand-new folder is judged by its parent.
    const parent = path.posix.dirname(area)
    if (parent !== '.' && !(await byAuthor(parent)) && (await byAnyone(parent)))
      areasNewToAuthor.add(parent)
  }
  return {
    authorIsNew,
    areasNewToAuthor: [...areasNewToAuthor],
    areaLookupsCapped: areas.length > checked.length,
  }
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}

async function main() {
  const repo = arg('repo')
  const number = Number(arg('pr'))
  const out = arg('out') ?? 'tier.json'
  const configPath = arg('config') ?? '.github/review-tiers.json'
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  if (!repo || !number || !token) {
    console.error(
      'Usage: GITHUB_TOKEN=… node scripts/review/risk-tier.mjs --repo owner/name --pr N [--out tier.json]',
    )
    process.exit(2)
  }

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  const raw = await gh(`repos/${repo}/pulls/${number}`, token)
  const pr = {
    number,
    title: raw.title,
    body: raw.body,
    author: raw.user.login,
    headRef: raw.head.ref,
    baseRef: raw.base.ref,
    headSha: raw.head.sha,
  }
  const files = await listFiles(repo, number, token)
  const history = await authorHistory({ repo, pr, files, config, token })
  const result = {
    ...assessPr({ pr, files, labels: raw.labels.map((l) => l.name), config, history }),
    generatedAt: new Date().toISOString(),
  }

  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`)
  if (process.env.GITHUB_STEP_SUMMARY)
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${renderSummary(result)}\n`)
  console.log(renderSummary(result))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
