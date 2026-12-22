# Environment Variables

This is the authoritative list of every environment variable the project
reads. README and `docs/DEVELOPMENT.md` link here so the tables below
stay the single source of truth.

All variables are prefixed `AGENTS_OBSERVE_*` except a few set by
external systems.

---

## Hook CLI

Read at CLI invocation by `hooks/scripts/lib/config.mjs`. Set these in
your shell profile or the Claude Code plugin config to customize
per-user behavior.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTS_OBSERVE_AGENT_CLASS` | `claude-code` | Which agent class the CLI dispatches through: `claude-code`, `codex`, `gemini`, or anything else (falls back to the `unknown` lib). |
| `AGENTS_OBSERVE_PROJECT_SLUG` | *(unset)* | Override the project slug the CLI reports on each event. |
| `AGENTS_OBSERVE_NOTIFICATION_ON_EVENTS` | *(unset — defaults to `Notification`)* | Comma-separated hook events that trigger the notification bell. Empty string (`""`) disables bells entirely. Claude Code's `Notification` hook fires by default; Codex has no equivalent, so Codex users must opt in (e.g. set to `Stop` to fire on turn end). See [spec-configurable-notification-events.md](./plans/spec-configurable-notification-events.md). |
| `AGENTS_OBSERVE_ALLOW_LOCAL_CALLBACKS` | `all` | Comma-separated allowlist of server-initiated callbacks the CLI will execute. `all` permits every known handler, `none` or empty permits none. The only handler today is `getSessionInfo`. |
| `AGENTS_OBSERVE_API_BASE_URL` | *(derived from `AGENTS_OBSERVE_SERVER_PORT`)* | Full URL of the server API (e.g. `http://remote:4981/api`). Overrides the auto-started local Docker server. Hooks post full, unredacted events here, so a remote URL works only as a real env var; the config file accepts loopback URLs only. |
| `AGENTS_OBSERVE_LOG_LEVEL` | `warn` | CLI log level: `error`, `warn`, `info`, `debug`, `trace`. |
| `AGENTS_OBSERVE_LOGS_DIR` | `<data root>/logs` | Directory where the CLI writes logs. |
| `AGENTS_OBSERVE_HOOK_STARTUP_TIMEOUT` | `30000` | Ms the `hook-autostart` command waits for the server to become healthy after starting it. The config file accepts at most `30000`. |
| `AGENTS_OBSERVE_LOCAL_DATA_ROOT` | `$CLAUDE_PLUGIN_DATA` (plugin) / `~/.agents-observe` (else) | Root directory for the SQLite DB, logs, and server-port file. The DB lives at `<root>/data/observe.db`. |

---

## Server runtime

Read by the API server in `app/server/src/config.ts`. When you start
the server via the CLI (the normal path), these are populated
automatically from the CLI config. Override them only when running the
server directly.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTS_OBSERVE_SERVER_PORT` | `4981` | HTTP + WebSocket port the server listens on, and the port hooks post to. If it's taken, docker auto-assigns another, which hooks don't discover: set a free port yourself. |
| `AGENTS_OBSERVE_BIND` | `127.0.0.1` | Host interface the server is published on. Loopback by default so the unauthenticated dashboard/WebSocket isn't exposed beyond this machine (issue #22). The config file accepts only `127.0.0.1` (`localhost` is stored as `127.0.0.1`). Publishing on the LAN is a deliberate step: set a real env var such as `AGENTS_OBSERVE_BIND=0.0.0.0` yourself. In docker it's the host side of the `-p` mapping; in local/dev it's the server's listen host. |
| `AGENTS_OBSERVE_CORS_ORIGINS` | *(unset — loopback origins only)* | Comma-separated origin allowlist for the browser API **and the WebSocket handshake**. Unset allows only loopback origins (the client is served same-origin, so this covers normal use). Env-only: the config file cannot set it. A list replaces the loopback default, so include the dashboard's own origin; `*` allows any origin and should be avoided. A WebSocket request with no `Origin` header (non-browser client) is always allowed. |
| `AGENTS_OBSERVE_REDACT_PATTERNS_PATH` | *(unset)* | Absolute path to an optional JSON file with extra redaction patterns. In docker it's mounted read-only. Env-only. |
| `AGENTS_OBSERVE_BIND_HOST` | *(set by CLI)* | Internal: the actual listen host the server binds to. The CLI derives it from `AGENTS_OBSERVE_BIND` — `0.0.0.0` inside docker (the host `-p` mapping enforces the boundary), the configured bind host in local/dev. Don't set this manually. |
| `AGENTS_OBSERVE_DB_PATH` | derived | Absolute path to the SQLite DB file. In Docker: `/data/observe.db`. Locally: computed as `<AGENTS_OBSERVE_LOCAL_DATA_ROOT>/data/observe.db`. |
| `AGENTS_OBSERVE_STORAGE_ADAPTER` | `sqlite` | Storage backend. Only `sqlite` is supported today. |
| `AGENTS_OBSERVE_CLIENT_DIST_PATH` | derived | Path to the built React client (`app/client/dist`). Empty in dev runtime (Vite serves the client). |
| `AGENTS_OBSERVE_ALLOW_DB_RESET` | `backup` | Admin reset policy: `allow` (wipe without backup), `backup` (snapshot the DB then wipe), `deny` (refuse). |
| `AGENTS_OBSERVE_SHUTDOWN_DELAY_MS` | `30000` | Ms with no connected clients before the server auto-shuts down. Set to `0` or negative to disable auto-shutdown. |
| `AGENTS_OBSERVE_LOG_LEVEL` | `debug` | Server log level. Same values as the CLI variable. |
| `AGENTS_OBSERVE_STAGES_PATH` | `config/stages.json` | Path to a JSON file mapping `agent_type` to a stage label for `GET /api/stages`. Read in `routes/stages.ts`. Missing or invalid files fall back to the built-in default with a warning. |

---

## Transcript stats

Parses the source-of-truth jsonl transcripts on demand to surface
per-prompt / per-agent token usage, model info, and cost estimates in
the Session Stats tab. Pricing is fetched from `models.dev` and cached
on disk at `<data dir>/models-dev.json` (24h TTL). Enabled by default;
set the flag below to `0` to disable.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTS_OBSERVE_TRANSCRIPT_STATS` | `1` | Enables the `/api/sessions/:id/transcript-stats` route and (in docker mode) bind-mounts each agent class's session dir read-only. Set to `0` to disable. Surfaced on `/api/health` as `transcriptStatsEnabled` so the client can skip the round-trip when off. |
| `AGENTS_OBSERVE_TRANSCRIPT_CLAUDE_HOST_BASE` | `~/.claude/projects` | Host path to Claude Code's session jsonls. Override when Claude is installed in a non-standard location. |
| `AGENTS_OBSERVE_TRANSCRIPT_CLAUDE_CONTAINER_BASE` | `/host/.claude/projects` | Fixed container-side mount point for the Claude bind mount. Rarely needs overriding — the server's path resolver looks for exactly this prefix. |
| `AGENTS_OBSERVE_TRANSCRIPT_CODEX_HOST_BASE` | `~/.codex/sessions` | Host path to Codex's rollout jsonls. Override when Codex is installed in a non-standard location. |
| `AGENTS_OBSERVE_TRANSCRIPT_CODEX_CONTAINER_BASE` | `/host/.codex/sessions` | Fixed container-side mount point for the Codex bind mount. |

In `docker` runtime the CLI populates these from the resolved host paths and mounts each directory read-only. In `local` / `dev` runtime the server reads transcripts directly from the host paths, so the `_CONTAINER_BASE` pair is left empty. Missing host directories are silently skipped — a user without Codex installed doesn't need to clear the codex env vars.

---

## Docker / runtime selection

Controls where and how the server runs.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTS_OBSERVE_RUNTIME` | `docker` | How to run the server: `docker` (container), `local` (node subprocess), `dev` (vite dev server + local node). Env-only. |
| `AGENTS_OBSERVE_RUNTIME_DEV` | *(set by CLI)* | Internal flag (`1` or empty) so the server knows it's running under `dev`. Don't set this manually. |
| `AGENTS_OBSERVE_DEV_CLIENT_PORT` | `5174` | Port the Vite dev server listens on in `dev` runtime. |
| `AGENTS_OBSERVE_DOCKER_IMAGE` | `ghcr.io/simple10/agents-observe:v<version>` | Override the Docker image tag. Useful for testing local builds. Env-only. |
| `AGENTS_OBSERVE_DOCKER_CONTAINER_NAME` | `agents-observe` | Name of the managed Docker container. |
| `AGENTS_OBSERVE_SELINUX_RELABEL` | `auto` | Whether docker bind mounts carry the SELinux `z` relabel option so the container can access them on SELinux hosts (fixes `SQLITE_CANTOPEN` on startup — issue #20). `auto` detects SELinux via `/sys/fs/selinux` (never emitted on non-SELinux systems or Docker Desktop/Mac/Windows/WSL). Set `off` to disable (e.g. to avoid relabeling `~/.claude`/`~/.codex` transcript dirs), or `on` to force. |

---

## Test harness / external

Rarely user-set.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTS_OBSERVE_TEST_SKIP_PULL` | *(unset)* | When `1`, skips `docker pull` in the fresh-install test harness. Not for normal use. |
| `CLAUDE_PLUGIN_DATA` | *(set by Claude Code)* | The plugin data directory path; set by the Claude Code plugin loader. The CLI checks for its presence to detect plugin mode. |

---

## Where to set env vars

- **Local development**: `.env` in the repo root (loaded by `just dev`).
- **Plugin installs**: `/observe config set <KEY> <VALUE>` for everyday
  settings (port, log level, auto-shutdown). For env-only keys and anything
  that reaches beyond this machine, use your shell profile (`.zshrc`,
  `.bashrc`) or the `env` block of `~/.claude/settings.json`.
- **Remote / standalone server**: wherever you launch the server
  process — shell, systemd unit, Docker compose, etc.

### `/observe config`

`/observe config` persists user settings to `<data root>/config.json`
(see `AGENTS_OBSERVE_LOCAL_DATA_ROOT`). `hooks/scripts/lib/config.mjs`
layers that file **under** the real environment, so an exported env var
always wins; `/observe config` flags any setting it shadows. Hook-side
settings apply on the next event; server-side settings apply after
`/observe restart`. Only the variables listed in
`hooks/scripts/lib/config-file.mjs` (`SETTABLE_VARS`) can be set this way —
not `AGENTS_OBSERVE_LOCAL_DATA_ROOT` (the file lives inside it),
`AGENTS_OBSERVE_AGENT_CLASS` (set per agent by its hook wrapper), or
`AGENTS_OBSERVE_PROJECT_SLUG` (per project).

An agent can run `/observe config set`, so the file is restricted to values
that keep everything on this machine:

- **Loopback only:** `AGENTS_OBSERVE_BIND` (`127.0.0.1`) and
  `AGENTS_OBSERVE_API_BASE_URL` (`http(s)://127.0.0.1` or `localhost`, path `/api`).
- **Env-only, ignored in the file:** `AGENTS_OBSERVE_DOCKER_IMAGE`,
  `AGENTS_OBSERVE_RUNTIME`, `AGENTS_OBSERVE_CORS_ORIGINS`, and
  `AGENTS_OBSERVE_REDACT_PATTERNS_PATH`.

A real environment variable is the deliberate way to publish the dashboard
or use a remote server. The same rules apply to a hand-edited file: invalid
or env-only entries are ignored, `config list` reports them with the reason,
and the next `set` or `unset` removes them. If the file is not valid JSON,
`set` and `unset` refuse to touch it.

```bash
node hooks/scripts/observe_cli.mjs config                      # list effective values
node hooks/scripts/observe_cli.mjs config set SHUTDOWN_DELAY_MS 0
node hooks/scripts/observe_cli.mjs config unset SHUTDOWN_DELAY_MS
```

Add new variables to both this doc and the relevant config module:
`hooks/scripts/lib/config.mjs` for CLI-read vars, `app/server/src/config.ts`
for server-read vars.
