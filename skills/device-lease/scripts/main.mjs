#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { LeaseStore, errorCode, exitFor, fail, SCHEMA_VERSION, DEFAULT_MAX_IDLE_MINUTES, MIN_RECLAIM_IDLE_MINUTES, PRIORITY_GRACE_MS, WAITER_TTL_MS } from './lease.mjs';
import { absolute, loadConfig, resolveDevice } from './config.mjs';
import { runHook } from './hooks.mjs';
import { readOwnerToken, readTokenFile, removeToken, saveToken, tokenBindings } from './tokens.mjs';

const usage = `device-lease — cooperative device leases on one host

Requires Node.js >=22.13. Local filesystem, one OS account, one state root.

Commands:
  init       Write a starter config without overwriting an existing file
  doctor     Check state permissions, SQLite integrity, and conflicting locks
  reserve    --device <canonical-ID-or-alias> --owner <label> --purpose <text>
  heartbeat  --device <ID-or-alias> [--message <text>] + token
  release    --device <ID-or-alias> [--message <handoff>] + token
  request    --device <ID-or-alias> --owner <label> --purpose <text>
             Queue for a busy device; rerun to keep your place (${WAITER_TTL_MS / 60_000} minutes).
             The first waiter gets ${PRIORITY_GRACE_MS / 60_000} minutes to reserve a freed device.
  withdraw   --device <ID-or-alias> --owner <label>   Leave the queue (when you no longer need the device)
  reclaim    --device <ID-or-alias> --reason <text> [--owner <label>]
             [--if-idle-minutes <${MIN_RECLAIM_IDLE_MINUTES}-1440>] Free a lease that expired, or whose
             holder has not heartbeated for that long while someone waits
  status     [--device <ID-or-alias>]
  history    --device <ID-or-alias>

Common options:
  --config <absolute-path>       JSON config; default ~/.config/device-lease/config.json
  --root <absolute-path>         Shared local state; default ~/.device-leases
  --idle-timeout-minutes <1-${DEFAULT_MAX_IDLE_MINUTES}>  New lease TTL; default 15 (config maxIdleTimeoutMinutes raises the cap)
  --history-limit <0-1000>       Handoffs retained per device; default 20
  --json                        Machine-readable results and errors on stdout
  --token-stdin                 Read token from stdin (preferred for automation)
  --token <value>               Token in arguments (visible in process listings)
  --token-file <absolute-path>  Read token from a private file (reserve prints tokenFile)
  --owner <label>               Your queue and lease label; heartbeat/release also read its saved token file
  --help                        Show usage

Environment: DEVICE_LEASE_CONFIG, DEVICE_LEASE_ROOT,
DEVICE_LEASE_IDLE_TIMEOUT_MINUTES, DEVICE_LEASE_HISTORY_LIMIT,
DEVICE_LEASE_OWNER (also finds the saved token), DEVICE_LEASE_TOKEN.
Precedence: flag > environment > config > default.
Tokens are printed only by reserve. Stop device use immediately on LEASE_LOST.
When heartbeat reports waiters, finish the current step and release.
Exit codes: 0 success; 2 device busy; 3 lease lost; 64 usage/config;
70 storage/safety failure; 75 database busy (ownership unconfirmed).
`;

export function parse(argv) {
  const flags = {}, positional = [];
  const booleans = new Set(['json', 'help', 'token-stdin']);
  const values = new Set(['config', 'root', 'device', 'purpose', 'owner', 'token', 'token-file', 'message', 'reason', 'idle-timeout-minutes', 'if-idle-minutes', 'history-limit']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h') { flags.help = true; continue; }
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const split = arg.indexOf('=');
    const key = arg.slice(2, split < 0 ? undefined : split);
    if (Object.hasOwn(flags, key)) fail('USAGE', `Duplicate option --${key}.`);
    if (booleans.has(key) && split < 0) { flags[key] = true; continue; }
    if (!values.has(key)) fail('USAGE', `Unknown option ${arg}.`);
    const value = split < 0 ? argv[++i] : arg.slice(split + 1);
    if (value === undefined || (split < 0 && value.startsWith('--'))) fail('USAGE', `--${key} requires a value. Use --${key}=value for text beginning with --.`);
    flags[key] = value;
  }
  if (positional.length > 1) fail('USAGE', 'Specify a single command.');
  return { command: positional[0] ?? 'status', flags };
}
async function readStdinToken() {
  if (process.stdin.isTTY) fail('USAGE', 'Pipe a token into --token-stdin; interactive token entry is unsupported.');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 256) fail('USAGE', 'Token input is too long.');
  }
  return input.trim();
}
// Looks up the current lease in the database (read-only), then that lease's saved token if owner holds it.
function ownerToken(config, device, owner) {
  if (owner === undefined) return undefined;
  const store = new LeaseStore(config);
  let holder;
  try { holder = store.peek(device).holder; } finally { store.close(); }
  return readOwnerToken(config.root, device, owner, holder);
}
// Explicit token flags win, then --owner's saved token file (an explicit --owner never falls back to the environment,
// so it can't act on another holder's lease), then DEVICE_LEASE_TOKEN, then DEVICE_LEASE_OWNER's token file.
// A missing saved token is a usage error, not LEASE_LOST: the lease itself may still be valid.
async function readToken(flags, config, device) {
  if (['token', 'token-stdin', 'token-file'].filter(key => flags[key] !== undefined).length > 1) fail('USAGE', 'Choose one of --token, --token-stdin, or --token-file.');
  if (flags.token !== undefined) return flags.token;
  if (flags['token-stdin']) return readStdinToken();
  if (flags['token-file'] !== undefined) return readTokenFile(absolute(flags['token-file'], 'token file')) ?? fail('USAGE', 'The token file does not exist.');
  if (flags.owner !== undefined) return ownerToken(config, device, flags.owner);
  return process.env.DEVICE_LEASE_TOKEN ?? ownerToken(config, device, process.env.DEVICE_LEASE_OWNER);
}
// Runs after the database is closed, so token files and hooks never hold the lease lock.
// The lease change has committed, so file errors here become warnings rather than failures.
async function afterChange(result, { events = [], cleared }, config) {
  const warnings = [];
  if (cleared) {
    try { removeToken(config.root, cleared.device, cleared.owner, cleared.tokenHash); }
    catch (error) { warnings.push(`Could not remove ${cleared.owner}'s saved token (${error.message}).`); }
  }
  // Save the new token before hooks run, so a slow or killed hook never leaves a lease without its token file.
  if (result.state === 'reserved') {
    try { result.tokenFile = saveToken(config.root, result.lease.device, result.lease.owner, result.token); }
    catch (error) { warnings.push(`Could not save a token file (${error.message}); keep the printed token.`); }
  }
  // One at a time, in event order, so a hook sees events in the order the lease changed.
  for (const { type, ...payload } of events) await runHook(config, type, payload);
  if (warnings.length) result.warnings = warnings;
}
function doctor(store, input, config) {
  store.transaction(() => store.now());
  const integrity = store.db.prepare('PRAGMA quick_check').get().quick_check;
  if (integrity !== 'ok') fail('CORRUPT_STATE', 'SQLite integrity check failed; stop all clients before restoring state.');
  const legacyLocks = store.rootInfo.legacyLocks;
  const result = { state: 'doctor', root: config.root, config: config.configPath, node: process.version, schemaVersion: SCHEMA_VERSION, integrity, filesystemType: store.rootInfo.filesystemType,
    legacyLocks, tokenBindings: tokenBindings(config.root).map(({ sessionHashes, tokenHash, ...binding }) => binding),
    warnings: [...(store.clockWarning ? [store.clockWarning] : []), 'Filesystem-type rejection is Linux-only (plus Windows UNC rejection). Confirm that state is on a local, non-synced disk.', 'Leases are advisory; all clients must use this exact root and canonical IDs.'] };
  if (legacyLocks.length) fail('LEGACY_STATE', 'Conflicting lock entries exist in the state root. Identify the other lease clients and resolve the conflict before continuing.', result);
  return result;
}

const tokenFlags = ['device', 'token', 'token-stdin', 'token-file', 'owner', 'message'];
// One entry per command: accepted flags, required inputs (checked in order), and the store call.
const commands = {
  init: { flags: [] },
  doctor: { flags: [], run: doctor },
  // --owner is required: it keys the saved token, and a shared default label would let one agent pick up another's token.
  reserve: { flags: ['device', 'purpose', 'owner'], requires: ['device', 'purpose', 'owner'], run: (store, input, config) => {
    // Capped here, not in loadConfig, so a long configured TTL never blocks heartbeat or release of existing leases.
    if (config.idleTimeoutMinutes > config.maxIdleTimeoutMinutes) fail('USAGE', `New leases can last at most ${config.maxIdleTimeoutMinutes} minutes; raise maxIdleTimeoutMinutes in the config for longer.`);
    return store.reserve(input);
  } },
  heartbeat: { flags: tokenFlags, requires: ['device', 'token'], run: (store, input) => store.heartbeat(input) },
  release: { flags: tokenFlags, requires: ['device', 'token'], run: (store, input) => store.release(input) },
  request: { flags: ['device', 'owner', 'purpose'], requires: ['device', 'purpose', 'owner'], run: (store, input) => store.request(input) },
  withdraw: { flags: ['device', 'owner'], requires: ['device', 'owner'], run: (store, input) => store.withdraw(input) },
  reclaim: { flags: ['device', 'owner', 'reason', 'if-idle-minutes'], requires: ['device', 'reason'], run: (store, input) => store.reclaim(input) },
  status: { flags: ['device'], run: (store, input) => store.status(input.device) },
  history: { flags: ['device'], requires: ['device'], run: (store, { device }) => ({ state: 'history', device, handoffs: store.history(device) }) },
};
const missing = {
  device: '--device is required.', purpose: '--purpose is required.', reason: '--reason is required.',
  owner: '--owner (or DEVICE_LEASE_OWNER) is required: a label unique to you, used to find your saved token and your place in line.',
  token: 'No lease token found. Use --owner with the exact label you reserved with, --token-file, --token-stdin, DEVICE_LEASE_TOKEN, or --token.',
};

async function main() {
  const { command, flags } = parse(process.argv.slice(2));
  if (flags.help || command === 'help') { console.log(flags.json ? JSON.stringify({ok:true,state:'help',usage}) : usage); return; }
  if (!Object.hasOwn(commands, command)) fail('USAGE', `Unknown command ${command}.`);
  const spec = commands[command];
  const common = ['config', 'root', 'idle-timeout-minutes', 'history-limit', 'json', 'help'];
  for (const key of Object.keys(flags)) if (![...common, ...spec.flags].includes(key)) fail('USAGE', `--${key} is not valid for ${command}.`);
  const config = loadConfig(flags, process.env, homedir(), command === 'init');
  let result;
  if (command === 'init') {
    mkdirSync(dirname(config.configPath), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(config.configPath, JSON.stringify({root: config.root, idleTimeoutMinutes: config.idleTimeoutMinutes, historyLimit: config.historyLimit, devices: {}}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) { if (error.code === 'EEXIST') fail('CONFIG', 'Configuration already exists; init will not overwrite it.'); throw error; }
    result = { state: 'initialized', config: config.configPath, root: config.root };
  } else {
    const input = {
      device: flags.device === undefined ? undefined : resolveDevice(flags.device, config),
      owner: flags.owner ?? process.env.DEVICE_LEASE_OWNER,
      purpose: flags.purpose, message: flags.message, reason: flags.reason, ifIdleMinutes: flags['if-idle-minutes'],
    };
    for (const key of spec.requires ?? []) {
      if (key === 'token') input.token = await readToken(flags, config, input.device);
      if (!input[key]) fail('USAGE', missing[key]);
    }
    const store = new LeaseStore(config);
    try { result = spec.run(store, input, config); } finally { store.close(); }
    const { events, cleared, ...output } = result;
    result = output;
    await afterChange(result, { events, cleared }, config);
  }
  if (flags.json) console.log(JSON.stringify({ ok: true, ...result }));
  else console.log(JSON.stringify(result, null, 2));
}
main().catch(error => {
  const code = errorCode(error);
  const result = { ok: false, code, message: error.message, ...(error.details ? { details: error.details } : {}) };
  if (process.argv.includes('--json')) console.log(JSON.stringify(result));
  else console.error(`${code}: ${error.message}`);
  process.exitCode = exitFor(code);
});
