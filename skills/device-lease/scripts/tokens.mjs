// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, text } from './lease.mjs';

// Agent session IDs are stored only as hashes, so the waiter hook can recognize the holding session.
export const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID'];
const hash = value => createHash('sha256').update(value).digest('hex');
const tokenDir = root => join(root, 'tokens');
const basePath = (root, device, owner) => join(tokenDir(root), hash(`${device}\0${owner}`));
export const ownerTokenPath = (root, device, owner) => `${basePath(root, device, owner)}.token`;

function writePrivate(path, content) {
  rmSync(path, { force: true });
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
}

/** Saves a new lease's token privately, keyed by device and owner, and returns the token file path. */
export function saveToken(root, device, owner, token, env = process.env) {
  mkdirSync(tokenDir(root), { recursive: true, mode: 0o700 });
  const base = basePath(root, device, owner);
  writePrivate(`${base}.token`, token);
  const sessions = Object.fromEntries(SESSION_VARS.filter(name => env[name]).map(name => [name, hash(env[name])]));
  writePrivate(`${base}.json`, JSON.stringify({ device, owner, sessions }));
  return `${base}.token`;
}

/** Removes a departed holder's saved token, unless the same owner has since saved a newer one. */
export function removeToken(root, device, owner, tokenHash) {
  const base = basePath(root, device, owner);
  let saved;
  try { saved = readFileSync(`${base}.token`, 'utf8').trim(); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (hash(saved) !== tokenHash) return;
  rmSync(`${base}.token`, { force: true });
  rmSync(`${base}.json`, { force: true });
}

/** Reads a private token file; returns undefined when it does not exist. */
export function readTokenFile(path) {
  let info;
  try { info = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
    fail('UNSAFE_ROOT', 'Token files must be regular private files (mode 0600) owned by this OS user.');
  }
  return text(readFileSync(path, 'utf8').trim(), 'token', 256);
}

/** Saved token bindings, for doctor and the waiter hook. Unreadable entries are skipped. */
export function tokenBindings(root) {
  let names;
  try { names = readdirSync(tokenDir(root)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => name.endsWith('.json')).flatMap(name => {
    try {
      const { device, owner, sessions } = JSON.parse(readFileSync(join(tokenDir(root), name), 'utf8'));
      // Bindings name the session variable each hash came from, so doctor shows which agent runtime the hook will recognize.
      return [{ device, owner, sessionVars: Object.keys(sessions), sessionHashes: Object.values(sessions), tokenFile: join(tokenDir(root), name.replace(/\.json$/, '.token')) }];
    } catch { return []; }
  });
}

/** Device/owner pairs reserved from the given agent session. */
export function sessionLeases(root, sessionId) {
  const wanted = hash(sessionId);
  return tokenBindings(root).filter(binding => binding.sessionHashes.includes(wanted));
}
