[← Device Lease](../README.md)

# CLI and skill setup

Run these commands from your cloned checkout. No marketplace, MCP server, daemon, npm registry account, or runtime dependencies required.

## Quick start

Requires **Node.js 22.13+ on 22.x, or 23.4+**. A current supported LTS is recommended. SQLite is built into Node; some Node.js versions print an experimental SQLite warning on stderr. JSON results remain on stdout.

```sh
git clone https://github.com/KtodaZ/device-lease.git
cd device-lease
node skills/device-lease/scripts/cli.mjs init
node skills/device-lease/scripts/cli.mjs doctor
node skills/device-lease/scripts/cli.mjs reserve --device emulator-5554 --owner agent-a --purpose "UI verification" --json
```

`reserve` returns a private token and saves it to a private file under the state root, keyed by device and owner label (`tokenFile` in the output). Renew before device interactions and release when finished, using the same owner label:

```sh
node skills/device-lease/scripts/cli.mjs heartbeat --device emulator-5554 --owner agent-a --json
node skills/device-lease/scripts/cli.mjs release --device emulator-5554 --owner agent-a --message "Finished; device left at home screen" --json
```

Give each agent a unique owner label; anyone who can read the token file can renew or release that lease. You can instead pass the token with `--token-file <path>`, `DEVICE_LEASE_TOKEN`, or `--token-stdin`. Do not paste literal tokens into command arguments on shared hosts: arguments may appear in process listings. Tokens authorize lease changes independently of the display owner or agent session. `status` never reveals tokens, and the database stores only token hashes.

For an optional command on PATH, run `npm install --global .` from this checkout. This links to the checkout, so keep it at its installed path and update it only while clients are stopped. First check `command -v device-lease` (`Get-Command device-lease` in PowerShell); do not overwrite an existing implementation while other clients are using it. Direct `node` usage and skill installation work without a global npm install.

## Waiting for a busy device

When `reserve` returns `BUSY`, join the queue instead of polling blindly:

```sh
node skills/device-lease/scripts/cli.mjs request --device emulator-5554 --owner agent-b --purpose "Login test" --json
```

The queue is first in, first out. Rerun `request` every minute: it keeps your place for 30 minutes and reports your `position`. While the device is held, every `heartbeat` from the holder reports `waiters` and a notice asking it to release when its current step ends. Once a `release`, `reclaim`, `reserve` or `request` sees the device free, the first waiter gets two minutes during which anyone else's `reserve` returns `BUSY` with `queuedFor`; `request` returns `state: "your-turn"` and the waiter should `reserve` right away. A waiter that misses its window drops out (noted in `history`) and the next one moves up. If you stop needing the device, leave right away with `withdraw --device <ID> --owner <label>` so nobody waits out your window; if the device is free, the next waiter's window starts then.

If the holder stops heartbeating while someone waits, it can be freed instead of waiting out a long TTL:

```sh
node skills/device-lease/scripts/cli.mjs reclaim --device emulator-5554 --owner agent-b --reason "Holder idle between captures" --json
```

`reclaim` succeeds only when the lease has expired, or when someone is waiting and the holder has not heartbeated for `--if-idle-minutes` (default and minimum 5). Otherwise it returns `BUSY` with the holder's details. Each reclaim is recorded in `history` with the reason. Status shows each lease's `waiters` count and the full `queue`.

## Agent hooks

`skills/device-lease/scripts/waiter-hook.mjs` is a Claude Code and Codex hook that tells the session holding a lease when someone is waiting, so it finishes its step and releases. `reserve` records hashes of the agent session IDs it finds in its environment (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `CODEX_SESSION_ID`) next to the token file; the hook compares them with the `session_id` it receives. It prints nothing for sessions without a lease or when nobody is waiting, and errors print a one-line note on stderr while still exiting 0, so it never blocks a turn. If the hook stays silent when it should not, run `doctor`: its `tokenBindings` show whether the lease was reserved from a session the hook can recognize (`sessionVars` lists the variables it recorded).

Claude Code, in `~/.claude/settings.json` (`PreToolUse` reaches agents mid-turn; `UserPromptSubmit` covers new prompts):

```json
{
  "hooks": {
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "node /absolute/path/to/device-lease/skills/device-lease/scripts/waiter-hook.mjs" }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node /absolute/path/to/device-lease/skills/device-lease/scripts/waiter-hook.mjs" }] }]
  }
}
```

Codex, in `~/.codex/hooks.json`, with the same shape under `UserPromptSubmit`. Codex asks you to trust new hooks before running them.

Add `DEVICE_LEASE_CONFIG=/absolute/path/config.json` before `node` if you use a non-default config. For notifications outside the agents (Slack, desktop alerts, logs), use [event hooks](configuration.md#event-hooks).

## Install the skill

From this checkout, install either or both. Each command refuses to overwrite any existing target:

```sh
# Claude Code
node scripts/install-skill.mjs --target "$HOME/.claude/skills/device-lease"
# Codex
node scripts/install-skill.mjs --target "$HOME/.agents/skills/device-lease"
```

Restart the agent session. Ask it to use the device-lease skill before shared device work, or invoke `/device-lease` in Claude Code or `$device-lease` in Codex. The installed folder includes the CLI; it needs only Node on PATH. In PowerShell, use `$HOME` in the quoted target paths.

Skill selection is advisory. Add a short standing instruction to your team's `CLAUDE.md` and `AGENTS.md` if leases must apply to every device task:

> Before shared device work, use the device-lease skill. All clients must use our agreed device host, OS account, state root, and canonical device IDs. Stop device interactions on any failed heartbeat. Do not bypass contention by changing IDs or state roots.

Keep both installed copies at the same version. To upgrade, stop all clients, move each installed skill to a backup folder, and rerun the installer. Do not alter or remove state during an upgrade.
