[← Device Lease](../README.md)

# Configuration

`init` creates `~/.config/device-lease/config.json` without overwriting an existing file. You can use `init --config /absolute/path/config.json --root /absolute/path/state` for a custom setup. Edit the JSON to add optional aliases:

```json
{
  "root": "~/.device-leases",
  "idleTimeoutMinutes": 15,
  "historyLimit": 20,
  "strictDevices": true,
  "devices": {
    "android-main": "emulator-5554",
    "android-qa": "emulator-5554",
    "ios-main": "YOUR-SIMULATOR-UDID"
  }
}
```

Both Android aliases resolve to one lease. Canonical IDs are opaque, case-sensitive strings; use the exact same ID everywhere. The tool does not discover devices or normalize OS-specific IDs. Alias mappings must be consistent between clients. Changing an alias does not move an existing lease to another device ID. Strict mode rejects unknown labels and IDs, preventing pool typos from creating separate leases. It defaults to enabled whenever `devices` is nonempty; set `strictDevices:false` to allow arbitrary literal IDs. With no configured pool, arbitrary IDs are allowed. Agree on the pool before use.

Precedence is **flag → environment → config → default**. No repository-local configuration is automatically loaded and no Git information is collected.

| Setting | Flag | Environment | Default |
| --- | --- | --- | --- |
| Config path | `--config` | `DEVICE_LEASE_CONFIG` | `~/.config/device-lease/config.json` |
| State directory | `--root` | `DEVICE_LEASE_ROOT` | `~/.device-leases` |
| New lease TTL | `--idle-timeout-minutes` | `DEVICE_LEASE_IDLE_TIMEOUT_MINUTES` | 15 minutes |
| TTL cap | Config only: `maxIdleTimeoutMinutes` | | 60 minutes |
| Handoffs per device | `--history-limit` | `DEVICE_LEASE_HISTORY_LIMIT` | 20 |
| Owner label | `--owner` | `DEVICE_LEASE_OWNER` | None: required for `reserve`, `request` and `withdraw`; on heartbeat/release it selects the saved token. Token lookup order: `--token`/`--token-stdin`/`--token-file`, then `--owner`'s file (an explicit `--owner` stops here), then `DEVICE_LEASE_TOKEN`, then `DEVICE_LEASE_OWNER`'s file |
| Token | `--token`, `--token-stdin`, `--token-file`, or `--owner` (saved token file) | `DEVICE_LEASE_TOKEN` | Required for heartbeat/release |
| Event hooks | Config only: `hooks` | | None |
| Hook timeout | Config only: `hookTimeoutSeconds` | | 5 seconds (1–60) |

Paths must be absolute or begin with `~/`. Explicitly selecting a missing or invalid config is an error; a missing default config uses defaults. TTL is a decimal integer from 1 to `maxIdleTimeoutMinutes` (default 60; the config can raise it to 1440) and is stored with each lease; changing the default does not change existing leases. When upgrading, a config with `idleTimeoutMinutes` above 60 makes `reserve` fail until you lower it or set `maxIdleTimeoutMinutes`. History limits are 0–1000 and prune that device's stored history whenever an entry is added (a release with a message, a reclaim, or a waiter leaving the queue). Zero disables new history, including reclaim and queue records, without deleting existing entries. All clients should agree on retention settings. Free devices without history are not persisted.

## Event hooks

`hooks` maps lease events to shell commands. Each command gets one JSON object on stdin with `event`, `at`, `device`, and the details of that change, plus `DEVICE_LEASE_EVENT` in its environment. Hooks never receive tokens, and `DEVICE_LEASE_TOKEN` is removed from their environment.

```json
{
  "hooks": {
    "waiter-added": "/usr/local/bin/notify-lease-waiter",
    "released": "/usr/local/bin/log-lease-event",
    "reclaimed": "/usr/local/bin/log-lease-event",
    "expired": "/usr/local/bin/log-lease-event"
  },
  "hookTimeoutSeconds": 5
}
```

| Event | When it fires |
| --- | --- |
| `waiter-added` | `request` adds a new waiter (not when a waiter refreshes its place). |
| `released` | The holder releases. |
| `reclaimed` | Someone reclaims an idle, unexpired lease while others wait. |
| `expired` | A command clears an expired lease: `reserve` replacing it, or `reclaim`. Leases expire silently until then. |

Payload fields beyond `event`, `at`, and `device` (lease and waiter objects have the same fields as in `status`):

| Event | Fields |
| --- | --- |
| `waiter-added` | `waiter`, `position`, `holder` (null if the device is free) |
| `released` | `owner`, `message`, `nextInLine` |
| `reclaimed` | `by`, `reason`, `previous`, `nextInLine` |
| `expired` | `previous`, `clearedBy`, `nextInLine` |

Hooks run after the lease change commits and the database is closed, so they cannot block or undo it. A hook that fails, or runs past `hookTimeoutSeconds` and is stopped, only prints a warning on stderr. Hook stdout is discarded so `--json` output stays parseable. Commands run through the system shell with your account's permissions; keep the config private and point hooks at scripts you trust.
