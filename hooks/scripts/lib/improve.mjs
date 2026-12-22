// hooks/scripts/lib/improve.mjs
// `observe_cli.mjs improve` — the CLI side of the improvement loop, backing
// `/observe improve`. No dependencies — Node.js built-ins only.
//
//   improve [scope flags]   print the retro brief (findings, trend, fix impact)
//   improve record ...      record an applied fix so later retros measure it
//   improve fixes [scope]   list recorded fixes with before/after impact
//   improve forget <id>     delete a recorded fix (e.g. recorded by mistake)
//   improve digest          generate (and send) the retro digest now

import { getJson, postJson, httpRequest } from './http.mjs'

export const IMPROVE_USAGE = [
  'Usage:',
  '  improve [--session <id> | --project-of <sessionId> | --project <slug>] [--days N]',
  '      Print the improvement retro. --session: one session; --project-of: that',
  "      session's project; --project: by slug; neither: all projects. --days default 14.",
  '  improve record --session <id> --title <text> [--kind <kind>] [--finding <f_id>] [--detail <text>]',
  '      Record an applied fix. kind: claude-md-rule | allow-rule | env-fix | other.',
  '  improve fixes [--project-of <sessionId> | --project <slug>]',
  '      List recorded fixes with their measured before/after impact.',
  '  improve forget <id>',
  '      Delete a recorded fix.',
  '  improve digest [--days N]',
  '      Generate the retro digest now (and send it to the configured webhook).',
].join('\n')

const SUBCOMMANDS = new Set(['record', 'fixes', 'forget', 'digest'])

const VALUE_FLAGS = {
  '--session': 'session',
  '--project-of': 'projectOf',
  '--project': 'project',
  '--days': 'days',
  '--title': 'title',
  '--kind': 'kind',
  '--finding': 'finding',
  '--detail': 'detail',
}

/** Flags each subcommand accepts (retro = no subcommand). */
const ALLOWED = {
  retro: ['--session', '--project-of', '--project', '--days'],
  record: ['--session', '--title', '--kind', '--finding', '--detail'],
  fixes: ['--project-of', '--project'],
  forget: [],
  digest: ['--days'],
}

/** Parse improve's arguments. Returns { error } on bad input. */
export function parseImproveArgs(args) {
  let rest = args
  let sub = 'retro'
  if (rest.length > 0 && SUBCOMMANDS.has(rest[0])) {
    sub = rest[0]
    rest = rest.slice(1)
  }
  const out = {
    sub,
    session: null,
    projectOf: null,
    project: null,
    days: null,
    title: null,
    kind: null,
    finding: null,
    detail: null,
    id: null,
  }
  if (sub === 'forget') {
    const id = Number(rest[0])
    if (rest.length !== 1 || !Number.isInteger(id) || id <= 0) {
      return { error: 'Usage: improve forget <id>' }
    }
    out.id = id
    return out
  }
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (!ALLOWED[sub].includes(flag)) {
      return {
        error: `Unknown option for ${sub === 'retro' ? 'improve' : `improve ${sub}`}: ${flag}`,
      }
    }
    const value = rest[i + 1]
    if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` }
    i++
    out[VALUE_FLAGS[flag]] = value
  }
  if (out.days !== null) {
    const n = Number(out.days)
    if (!Number.isFinite(n) || n <= 0) return { error: '--days must be a positive number' }
    out.days = n
  }
  if (sub === 'record') {
    if (!out.session) return { error: 'improve record needs --session <id>' }
    if (!out.title) return { error: 'improve record needs --title <text>' }
    if (out.finding && !/^f_[0-9a-f]{10}$/.test(out.finding)) {
      return { error: '--finding must be a finding id from the retro, like f_0123456789' }
    }
  }
  return out
}

export function buildRetroUrl(apiBaseUrl, opts) {
  const params = new URLSearchParams({ format: 'md' })
  if (opts.session) {
    params.set('session', opts.session)
  } else {
    params.set('days', String(opts.days ?? 14))
    if (opts.projectOf) params.set('sameProjectAs', opts.projectOf)
    else if (opts.project) params.set('project', opts.project)
  }
  return `${apiBaseUrl}/retro?${params}`
}

function scopeParams(opts) {
  const params = new URLSearchParams()
  if (opts.projectOf) params.set('sameProjectAs', opts.projectOf)
  else if (opts.project) params.set('project', opts.project)
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

const VERDICT = {
  improved: 'improved',
  'no-change': 'no clear change',
  worse: 'got worse',
  'too-early': 'too early to tell',
  'no-baseline': 'no baseline',
}

function formatFix(f) {
  const day = new Date(f.appliedAt).toISOString().slice(0, 10)
  const side = (s) => `${s.count} in ${s.sessions} session${s.sessions === 1 ? '' : 's'}`
  return [
    `#${f.id} [${f.kind}] ${f.title} (applied ${day})`,
    `    ${f.measure}: ${side(f.before)} before → ${side(f.after)} after — ${VERDICT[f.verdict] ?? f.verdict}`,
  ].join('\n')
}

function errorMessage(result) {
  return result.body?.error?.message ?? (typeof result.body === 'string' ? result.body : '')
}

/** Returns the process exit code. */
export async function improveCommand(
  args,
  config,
  { log, out = console.log, get = getJson, post = postJson, request = httpRequest } = {},
) {
  const opts = parseImproveArgs(args)
  if (opts.error) {
    out(opts.error)
    out(IMPROVE_USAGE)
    return 1
  }
  const api = config.apiBaseUrl

  let result
  if (opts.sub === 'record') {
    result = await post(
      `${api}/improvements`,
      {
        sessionId: opts.session,
        title: opts.title,
        kind: opts.kind ?? 'other',
        findingId: opts.finding ?? undefined,
        detail: opts.detail ?? undefined,
      },
      { log },
    )
  } else if (opts.sub === 'fixes') {
    result = await get(`${api}/improvements${scopeParams(opts)}`, { log })
  } else if (opts.sub === 'forget') {
    result = await request(`${api}/improvements/${opts.id}`, { method: 'DELETE', log }, null)
  } else if (opts.sub === 'digest') {
    const qs = opts.days ? `?days=${opts.days}` : ''
    result = await post(`${api}/digests/run${qs}`, {}, { log })
  } else {
    result = await get(buildRetroUrl(api, opts), { log })
  }

  if (result.status === 0) {
    out(`Server not reachable at ${config.baseOrigin}. Start it with \`/observe start\`.`)
    return 1
  }
  if (result.status < 200 || result.status >= 300) {
    const msg = errorMessage(result)
    out(`improve ${opts.sub} failed (${result.status})${msg ? `: ${msg}` : ''}`)
    return 1
  }

  const body = result.body
  switch (opts.sub) {
    case 'record':
      out(
        `Recorded fix #${body.id}: ${body.title}${body.findingId ? ` (targets ${body.findingId})` : ''}.`,
      )
      out('Later retros will compare this finding before and after the fix.')
      break
    case 'fixes':
      if (!Array.isArray(body) || body.length === 0) out('No fixes recorded yet.')
      else out(body.map(formatFix).join('\n'))
      break
    case 'forget':
      out(`Deleted fix #${opts.id}.`)
      break
    case 'digest':
      out(`Digest written to ${body.file} (${body.sessions} sessions).`)
      if (body.webhook?.status === 'sent') out('Sent to the configured webhook.')
      else if (body.webhook?.status === 'failed') out(`Webhook failed: ${body.webhook.detail}`)
      break
    default:
      out(typeof body === 'string' ? body.trimEnd() : JSON.stringify(body, null, 2))
  }
  return 0
}
