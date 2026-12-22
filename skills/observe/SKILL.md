---
name: observe
description: Agents Observe dashboard and server management
argument-hint: [view|stats|improve|status|start|stop|restart|config|logs-server|logs-cli|logs-mcp|debug]
user_invocable: true
---

# /observe

Agents Observe dashboard and server management.

## Usage

- `/observe view` — Open the current session in the dashboard
- `/observe stats` — Open the current session's stats modal in the dashboard
- `/observe` — Open the dashboard URL
- `/observe improve [project|all] [days]` — Find recurring agent problems, apply and record fixes, and measure whether they worked
- `/observe improve fixes` — Show recorded fixes and their before/after impact
- `/observe improve digest` — Generate the retro digest now
- `/observe status` — Show server health and config details
- `/observe start` — Start the server
- `/observe stop` — Stop the server
- `/observe restart` — Restart the server
- `/observe config` — View or change persistent settings (e.g. auto-shutdown, port, log level)
- `/observe logs-server` — Show recent Docker container logs
- `/observe logs-cli` — Tail the local cli.log file
- `/observe logs-mcp` — Tail the local mcp.log file
- `/observe debug` — Diagnose server issues (health, docker logs, mcp.log, cli.log)

## Instructions

All commands are invoked via the wrapper at `scripts/cli.sh`, which resolves the path to `observe_cli.mjs` relative to this skill's install location. Do not reach outside the skill dir with `../` paths — the agentskills spec disallows it and it breaks portability across agents.

The subcommand is in `$ARGUMENTS`. If empty, default to showing the dashboard URL.

### /observe view

Opens the current session in the dashboard.

1. Run health to get the dashboard origin:
   ```bash
   scripts/cli.sh health
   ```
2. From the output, take the `Dashboard:` URL (e.g. `http://localhost:4981`). If exit code 1, the server isn't running — tell the user to run `/observe start` and stop here.
3. Construct the session URL: `<dashboard>/#/_/${CLAUDE_SESSION_ID}` (the `_` is the project placeholder; the dashboard resolves the real project from the session id).
4. Open it in the user's default browser using the platform-appropriate command — `open <url>` on macOS, `xdg-open <url>` on Linux, `start <url>` on Windows. Pick based on the `Platform:` line in your environment context.
5. Also print the URL in your response so the user can re-open it if needed.

### /observe stats

Opens the current session's stats modal in the dashboard, using a deep-link URL.

1. Run health to get the dashboard origin:
   ```bash
   scripts/cli.sh health
   ```
2. From the output, take the `Dashboard:` URL (e.g. `http://localhost:4981`). If exit code 1, the server isn't running — tell the user to run `/observe start` and stop here.
3. Construct the deep link: `<dashboard>/#/_/${CLAUDE_SESSION_ID}:session.stats`
4. Open it in the user's default browser using the platform-appropriate command — `open <url>` on macOS, `xdg-open <url>` on Linux, `start <url>` on Windows. Pick based on the `Platform:` line in your environment context.
5. Also print the URL in your response so the user can re-open it if needed.

### /observe improve

Closes the improvement loop: turn what the dashboard observed (recurring tool failures, retry loops, permission prompts, denials, slow tools, and wasted cost) into concrete fixes, record each fix, and measure whether it worked.

Sub-commands: `/observe improve fixes` (what was fixed and whether it worked) and `/observe improve digest` (send the retro digest now) are described after the main flow.

1. Pick the scope from the arguments and run the matching command:
   - no argument → this session:
     ```bash
     scripts/cli.sh improve --session ${CLAUDE_SESSION_ID}
     ```
   - `project` (optionally followed by a number of days, default 14) → every session in this session's project:
     ```bash
     scripts/cli.sh improve --project-of ${CLAUDE_SESSION_ID} --days 14
     ```
   - `all` (optionally followed by days) → every project:
     ```bash
     scripts/cli.sh improve --days 14
     ```
   If the command exits 1, show its output (usually the server isn't running → suggest `/observe start`) and stop.
2. The output is a Markdown brief with metrics (compared with the previous period for `project` / `all`), the impact of fixes applied earlier, findings with evidence and a finding id each, and a "What to do" section. Follow that section:
   - Start with **Applied fixes and their impact**: tell the user which earlier fixes worked. For a fix that made no difference or got worse, propose revising or removing it. A finding marked "a fix was already applied" means the existing rule needs revising, not a second rule.
   - Investigate the evidence where it helps (read the failing script, check the command) before proposing a fix.
   - Propose ONE concrete change per finding worth acting on, citing the finding: a CLAUDE.md rule or command note, a `permissions.allow` entry in `.claude/settings.json`, a cheaper model for small tasks, or an environment / script fix. Say which findings you are skipping and why.
   - Present the list and **ask before editing any file**. Never propose allow rules for destructive commands (`rm`, `git push --force`, `git reset --hard`, …).
3. Apply only what the user approves. When editing `.claude/settings.json`, merge into the existing `permissions.allow` array — never remove or reorder existing entries. Keep CLAUDE.md additions short and imperative, under a heading such as `## Lessons from past sessions`.
4. **Record every change you applied**, one command per change, using the finding id from the brief, so the next retro can prove whether it worked:
   ```bash
   scripts/cli.sh improve record --session ${CLAUDE_SESSION_ID} --finding f_0123456789 --kind claude-md-rule --title "Stop after two identical build failures" --detail "<the rule text you added>"
   ```
   `--kind` is one of `claude-md-rule`, `allow-rule`, `env-fix`, `other`. Keep `--title` short (what changed, not why). Quote values; leave out `--finding` only for a change that targets no single finding.
5. Finish by telling the user what was recorded, and that `/observe improve project` after a few more sessions will show, per fix, whether the targeted problem dropped.

If the brief says there are no findings and no fixes to review, say so and stop — don't invent changes.

#### /observe improve fixes

List recorded fixes for this session's project with their before/after measurement:
```bash
scripts/cli.sh improve fixes --project-of ${CLAUDE_SESSION_ID}
```
Summarize which worked, which made no difference, and which are too recent to judge. To delete a fix recorded by mistake: `scripts/cli.sh improve forget <id>` (ask first).

#### /observe improve digest

Generate the retro digest now (it also runs automatically every 7 days by default) and send it to the configured webhook, if any:
```bash
scripts/cli.sh improve digest
```
Report where the digest was written and whether the webhook delivery worked. The schedule and webhook are set with `/observe config set DIGEST_INTERVAL_DAYS <days>` (0 = off) and `/observe config set DIGEST_WEBHOOK_URL <https url>`, followed by `/observe restart`.

### /observe (no args)

1. Run:
   ```bash
   scripts/cli.sh health
   ```
2. If exit code 0: show the dashboard URL from the output.
3. If exit code 1: tell the user the server is not running and suggest `/observe start` or `/observe status`.

### /observe status

1. Run:
   ```bash
   scripts/cli.sh health
   ```
2. Show the full output to the user (includes version, runtime, ports, log paths).
3. If the output contains "Version mismatch", tell the user and offer `/observe restart`.
4. If exit code 1, show the output and suggest `/observe start`.

### /observe start

1. Run:
   ```bash
   scripts/cli.sh start
   ```
2. Show the output to the user. If successful, include the dashboard URL.

### /observe stop

1. Run:
   ```bash
   scripts/cli.sh stop
   ```
2. Confirm to the user that the server has been stopped.

### /observe restart

1. Run:
   ```bash
   scripts/cli.sh restart
   ```
2. Show the output to the user. If successful, include the dashboard URL.

### /observe config

View or change persistent settings. They are stored in the plugin's data directory, so they survive plugin upgrades and apply to every Claude Code session.

- **No further arguments** (`/observe config`): run
  ```bash
  scripts/cli.sh config list
  ```
  and show the output. Point out any value marked `(env — overrides file value)`.
- **Explicit form** (`/observe config set KEY VALUE`, `get KEY`, `unset KEY`): pass the arguments straight through, e.g.
  ```bash
  scripts/cli.sh config set SHUTDOWN_DELAY_MS 0
  ```
- **Natural language** (`/observe config turn off auto-shutdown`, `/observe config use port 5000`): run `scripts/cli.sh config list` first to see the available keys and their descriptions, pick the matching key, then run `scripts/cli.sh config set <KEY> <VALUE>`. If the request is ambiguous or no key fits, ask instead of guessing.

Keys may be given without the `AGENTS_OBSERVE_` prefix. To set an empty value, pass `KEY=` (e.g. `config set NOTIFICATION_ON_EVENTS=` disables notification bells).

After a successful `set` or `unset`, relay the CLI's last line: settings marked for restart need `/observe restart`; offer to run it. If the CLI says the key is also set in the environment, explain that the environment value wins until it is removed from the shell profile or `~/.claude/settings.json`.

### /observe logs-server

1. Run:
   ```bash
   scripts/cli.sh logs-server -n 50
   ```
2. Show the output to the user. Do NOT use `-f` (follow) — it would hang.

### /observe logs-cli

1. Run:
   ```bash
   scripts/cli.sh logs-cli -n 50
   ```
2. Show the output to the user.

### /observe logs-mcp

1. Run:
   ```bash
   scripts/cli.sh logs-mcp -n 50
   ```
2. Show the output to the user.

### /observe debug

Run these checks in sequence. Read each output before running the next — use what you learn to diagnose the issue.

1. **Server health:**
   ```bash
   scripts/cli.sh health
   ```

2. **Docker container logs (last 20 lines):**
   ```bash
   scripts/cli.sh logs-server -n 20
   ```

3. **MCP log (last 20 lines):**
   ```bash
   scripts/cli.sh logs-mcp -n 20
   ```

4. **CLI log (last 20 lines):**
   ```bash
   scripts/cli.sh logs-cli -n 20
   ```

5. **Analyze the results** and tell the user:
   - Is the server running? What version?
   - Are there errors in the docker logs? (look for crash loops, port conflicts, DB errors)
   - Are there errors in mcp.log? (look for startServer failures, image pull errors)
   - Are there errors in cli.log? (look for ECONNREFUSED, hook delivery failures)
   - Suggest specific fixes based on what you find.
