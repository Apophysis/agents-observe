// hooks/scripts/lib/improve.mjs
// `observe_cli.mjs improve` — fetch the improvement retro (recurring
// failures, loops, permission prompts, slow tools, with a trend against the
// previous period) as a Markdown brief an agent can act on. Backs
// `/observe improve`. No dependencies — Node.js built-ins only.

import { getJson } from './http.mjs'

export const IMPROVE_USAGE = [
  'Usage: improve [--session <id>] [--project-of <sessionId>] [--project <slug>] [--days N]',
  '  --session <id>         Retro for a single session',
  "  --project-of <id>      Retro for that session's project over --days (default 14)",
  '  --project <slug>       Retro for a project by slug over --days',
  '  --days N               Window size in days (default 14); alone = all projects',
].join('\n')

const VALUE_FLAGS = { '--session': 'session', '--project-of': 'projectOf', '--project': 'project' }

/** Parse improve's flags. Returns { error } on bad input. */
export function parseImproveArgs(args) {
  const out = { session: null, projectOf: null, project: null, days: 14 }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    const value = args[i + 1]
    if (flag !== '--days' && !(flag in VALUE_FLAGS)) return { error: `Unknown option: ${flag}` }
    if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` }
    i++
    if (flag === '--days') {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return { error: '--days must be a positive number' }
      out.days = n
    } else {
      out[VALUE_FLAGS[flag]] = value
    }
  }
  return out
}

export function buildRetroUrl(apiBaseUrl, opts) {
  const params = new URLSearchParams({ format: 'md' })
  if (opts.session) {
    params.set('session', opts.session)
  } else {
    params.set('days', String(opts.days))
    if (opts.projectOf) params.set('sameProjectAs', opts.projectOf)
    else if (opts.project) params.set('project', opts.project)
  }
  return `${apiBaseUrl}/retro?${params}`
}

/** Returns the process exit code. */
export async function improveCommand(args, config, { log, out = console.log, get = getJson } = {}) {
  const opts = parseImproveArgs(args)
  if (opts.error) {
    out(opts.error)
    out(IMPROVE_USAGE)
    return 1
  }
  const result = await get(buildRetroUrl(config.apiBaseUrl, opts), { log })
  if (result.status === 0) {
    out(`Server not reachable at ${config.baseOrigin}. Start it with \`/observe start\`.`)
    return 1
  }
  if (result.status !== 200) {
    const msg = result.body?.error?.message ?? (typeof result.body === 'string' ? result.body : '')
    out(`Retro failed (${result.status})${msg ? `: ${msg}` : ''}`)
    return 1
  }
  out(
    typeof result.body === 'string' ? result.body.trimEnd() : JSON.stringify(result.body, null, 2),
  )
  return 0
}
