// app/server/src/storage/improvements.ts
//
// Applied fixes ("improvements") recorded by `/observe improve` or the
// dashboard's Improve dialog: a CLAUDE.md rule, a permission allow rule,
// an environment fix, ... with the time it was applied and, ideally, the
// retro finding it targets. The retro measures each one before vs after
// (see retro.ts → evaluateFixes) to prove whether it worked.

import type Database from 'better-sqlite3'

export const IMPROVEMENT_KINDS = ['claude-md-rule', 'allow-rule', 'env-fix', 'other'] as const
export type ImprovementKind = (typeof IMPROVEMENT_KINDS)[number]

export interface Improvement {
  id: number
  projectId: number | null
  kind: ImprovementKind
  /** Short description of the change, e.g. "Stop after two identical build failures". */
  title: string
  /** The rule / setting text as applied, or notes. */
  detail: string | null
  /** Retro finding id this fix targets (e.g. `f_1a2b3c4d5e`), if any. */
  findingId: string | null
  /** Finding title at the time, so the fix stays readable if the finding disappears. */
  findingTitle: string | null
  /** Session that applied it, if known. */
  sessionId: string | null
  appliedAt: number
  createdAt: number
}

export interface NewImprovement {
  projectId: number | null
  kind: ImprovementKind
  title: string
  detail?: string | null
  findingId?: string | null
  findingTitle?: string | null
  sessionId?: string | null
  appliedAt?: number
}

interface Row {
  id: number
  project_id: number | null
  kind: string
  title: string
  detail: string | null
  finding_id: string | null
  finding_title: string | null
  session_id: string | null
  applied_at: number
  created_at: number
}

export function createImprovementsTable(db: Database.Database) {
  // project_id deliberately has no FK: deleting a project shouldn't fail on
  // its fix history, and a dangling id just stops matching any scope.
  db.exec(`
    CREATE TABLE IF NOT EXISTS improvements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT,
      finding_id TEXT,
      finding_title TEXT,
      session_id TEXT,
      applied_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_improvements_project ON improvements(project_id, applied_at)',
  )
}

function toImprovement(r: Row): Improvement {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind as ImprovementKind,
    title: r.title,
    detail: r.detail,
    findingId: r.finding_id,
    findingTitle: r.finding_title,
    sessionId: r.session_id,
    appliedAt: r.applied_at,
    createdAt: r.created_at,
  }
}

export function insertImprovement(db: Database.Database, input: NewImprovement): Improvement {
  const now = Date.now()
  const result = db
    .prepare(
      `INSERT INTO improvements
        (project_id, kind, title, detail, finding_id, finding_title, session_id, applied_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.projectId,
      input.kind,
      input.title,
      input.detail ?? null,
      input.findingId ?? null,
      input.findingTitle ?? null,
      input.sessionId ?? null,
      input.appliedAt ?? now,
      now,
    )
  const row = db
    .prepare('SELECT * FROM improvements WHERE id = ?')
    .get(Number(result.lastInsertRowid)) as Row
  return toImprovement(row)
}

/**
 * Fixes in a scope, newest first. `projectId` undefined = every project,
 * null = unassigned sessions only.
 */
export function listImprovements(
  db: Database.Database,
  projectId?: number | null,
  limit = 100,
): Improvement[] {
  const where =
    projectId === undefined
      ? ''
      : projectId === null
        ? 'WHERE project_id IS NULL'
        : 'WHERE project_id = ?'
  const params = projectId == null ? [limit] : [projectId, limit]
  const rows = db
    .prepare(`SELECT * FROM improvements ${where} ORDER BY applied_at DESC, id DESC LIMIT ?`)
    .all(...params) as Row[]
  return rows.map(toImprovement)
}

export function deleteImprovement(db: Database.Database, id: number): boolean {
  return db.prepare('DELETE FROM improvements WHERE id = ?').run(id).changes > 0
}
