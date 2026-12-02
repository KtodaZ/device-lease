---
name: device-lease
description: Coordinate shared Android emulators, iOS simulators, and physical devices between cooperating coding agents using host-local leases. Use before working with a shared device and when renewing, releasing, or handing off a device lease.
license: MIT
---

# Device leases

Requires Node.js 22.13+ on 22.x, or 23.4+, and command access to the device host. State must use one local filesystem and one OS account. This provides neither distributed locking nor device control.

Use the bundled CLI to reserve a shared device before interacting with it. Resolve `scripts/cli.mjs` relative to this SKILL.md, not the project working directory. A globally installed `device-lease` command is optional; verify it is this implementation before using it.

All agents sharing a device must use the same host, OS account, state root, and canonical device ID. Respect the user's configured device pool and control tools. This skill grants no extra permissions and does not replace device automation tools.

## Workflow

1. Run `node <skill-dir>/scripts/cli.mjs doctor --json` and `status --json` with the configured root or config path. Stop on safety/storage/config errors. During initial setup, establish which device host and state root all clients will use; do not invent a separate root to bypass a busy lease.
2. Reserve with `reserve --device <canonical-ID-or-configured-alias> --owner <unique-label> --purpose <task> --json`. Use a label unique to you, such as your thread or task title: it finds your saved token and holds your place in line. Only a successful reserve grants a lease. The default TTL is 15 minutes; `--idle-timeout-minutes <1-60>` changes it (there is no `--ttl` option, and only the config can raise the 60-minute cap).
3. If `reserve` returns `BUSY`, queue with `request --device <ID> --owner <label> --purpose <task> --json`. Rerun `request` every minute: it keeps your place for 30 minutes and returns `state: "your-turn"` once the device is free for you, after which you have 2 minutes to `reserve` before the next waiter gets the device. While someone else is first in line, your `reserve` returns `BUSY` with `queuedFor`. If you stop needing the device while queued, run `withdraw --device <ID> --owner <label> --json` so the next waiter doesn't wait out your turn. If the holder has not heartbeated for 5 minutes while you wait, `reclaim --device <ID> --owner <label> --reason <why> --json` frees it and records the reason in the history. Never delete locks or state files, or override a holder any other way.
4. Hold a device only while you are actively interacting with it. Heartbeat with `heartbeat --device <same-ID> --owner <same-label> --json` before each step, and at least every 4 minutes during a longer step such as a recording or test run: once someone is waiting, a lease idle for 5 minutes can be reclaimed. Release between capture batches and before long non-device work such as builds or code edits, then reserve again when you return.
5. When `heartbeat` reports `waiters` above 0, or the waiter hook says someone is waiting, finish your current step, release with a handoff note, and `request` the device again if you still need it.
6. If a heartbeat fails, stop device interactions until ownership is reestablished. `LEASE_LOST` means the token is absent, expired, or replaced; never release or shut down a device now held by someone else.
7. Finish device work and required cleanup while still holding a valid lease, then `release --device <same-ID> --owner <same-label> --message <handoff> --json`. Follow the user's shutdown and cleanup rules. Handoffs should describe relevant device state without secrets or personal data.

`reserve` saves the token in a private file under the state root, keyed by device and owner, and prints its path as `tokenFile`. `--owner` on heartbeat and release reads that file, so a holder that lost its shell can still renew or release; `--token-file <path>` reads it by path. The token is the credential and status never reveals it. You can also pass the token through stdin or `DEVICE_LEASE_TOKEN`; avoid literal tokens in command arguments or checked-in files. `--token-stdin` reads until end of input, so it waits indefinitely when stdin is left open, as it often is in agent shells: always pipe or redirect the token. Choose only one of `--token`, `--token-stdin` and `--token-file`.

Use `--config <absolute-path>` or `DEVICE_LEASE_CONFIG` for a shared configuration. `--root` / `DEVICE_LEASE_ROOT` overrides the state location. Defaults are `~/.config/device-lease/config.json` and `~/.device-leases`. Missing optional configuration uses defaults; an explicitly selected missing file is an error. `init` creates a starter config and refuses to overwrite an existing one. Configuration supports `root`, `idleTimeoutMinutes`, `maxIdleTimeoutMinutes`, `historyLimit`, `devices` (alias-to-canonical-ID map), `strictDevices`, `hooks` and `hookTimeoutSeconds`. Strict device checking defaults on for a nonempty pool; unknown IDs then fail. Flags override environment, then config, then defaults. `DB_BUSY` (exit 75) means storage contention and unconfirmed ownership; stop device interactions and resolve contention. See `--help` for all flags and exit codes.

## Hooks

The waiter hook tells the agent session holding a lease when someone is waiting. It recognizes the holder by the session that ran `reserve` (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID` or `CODEX_SESSION_ID`; only a hash is stored). Register `node <skill-dir>/scripts/waiter-hook.mjs` as a command hook. In Claude Code, add it to `PreToolUse` and `UserPromptSubmit` in `~/.claude/settings.json`; in Codex, add it to `UserPromptSubmit` in `~/.codex/hooks.json`. Both use this shape:

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "node <skill-dir>/scripts/waiter-hook.mjs" } ] } ] } }
```

The hook prints nothing unless the session holds a lease with waiters, and never fails the agent's turn. Set `DEVICE_LEASE_CONFIG` in the hook command if you use a non-default config. Optional event hooks (`waiter-added`, `released`, `reclaimed`, `expired`) run shell commands from the config; see the repository's configuration guide.

## Hosts, VMs, and limitations

- For a device inside one VM, run all lease clients inside that VM. For a device shared by multiple VMs, run all lease commands on the device host through an already authorized SSH connection and one service account. Workplace deployments should use the repository's restricted SSH adapter or an approved equivalent, not grant general shell access for leases. Device control itself must follow the user's approved tools; the lease CLI only coordinates ownership.
- Never put the database on NFS, SMB, a VM shared folder, or a cloud-synced directory. Separate local databases cannot coordinate one shared device. Root changes and configuration aliases must be agreed by all clients before use.
- Locks are advisory and coordinate trusted agents, not hostile users. Clock rollback caps remaining expiry to one TTL on the corrected clock, keeps expired leases expired, and warns in the detecting status/doctor output; holders can still renew/release. Stop on database corruption, unknown schema, or legacy-state errors. Never reset the database, change roots, erase devices, or remove someone else's state to recover automatically.
- Use the same lease tool for all clients sharing a device. The CLI rejects conflicting `.lock` entries in its state root but cannot detect another lease tool using a different root. Stop on a conflict and identify the clients involved; do not delete another tool's state to bypass it.
