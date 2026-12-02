// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fail, text } from './lease.mjs';

// Agent session IDs are stored only as hashes, so the waiter hook can recognize the holding session.
export const SESSION_VARS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID'];
const hash = value => createHash('sha256').update(value).digest('hex');
const currentSessions = env => Object.fromEntries(SESSION_VARS.filter(name => env[name]).map(name => [name, hash(env[name])]));
const tokenDir = root => join(root, 'tokens');
// One pair of files per lease generation (device, owner and the lease's token hash), so saving a new lease never
// overwrites an older one's files and cleaning up an old lease can never delete a newer one's.
const basePath = (root, device, owner, tokenHash) => join(tokenDir(root), `${hash(`${device}\0${owner}`)}-${tokenHash.slice(0, 32)}`);

function writePrivate(path, content) {
  writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
}

/** Saves a new lease's token privately and returns the token file path. */
export function saveToken(root, device, owner, token, env = process.env) {
  mkdirSync(tokenDir(root), { recursive: true, mode: 0o700 });
  const dir = lstatSync(tokenDir(root));
  if (!dir.isDirectory() || (process.platform !== 'win32' && ((dir.mode & 0o077) || dir.uid !== process.getuid()))) {
    fail('UNSAFE_ROOT', 'The tokens folder must be a real private folder (mode 0700) owned by this OS user.');
  }
  const tokenHash = hash(token), base = basePath(root, device, owner, tokenHash);
  writePrivate(`${base}.token`, token);
  writePrivate(`${base}.json`, JSON.stringify({ device, owner, sessions: currentSessions(env), tokenHash }));
  return `${base}.token`;
}

/** Removes the saved files of the lease generation identified by tokenHash, and only those. */
export function removeToken(root, device, owner, tokenHash) {
  const base = basePath(root, device, owner, tokenHash);
  rmSync(`${base}.token`, { force: true });
  rmSync(`${base}.json`, { force: true });
}

/**
 * Reads the token saved for the device's current lease (holder = { owner, tokenHash } from the database), if
 * that lease belongs to owner. When both the saving and the current process ran inside an agent session and
 * they differ, it refuses: the label was reused by another agent, so its token is not ours.
 */
export function readOwnerToken(root, device, owner, holder, env = process.env) {
  if (!holder || holder.owner !== owner) return undefined;
  const base = basePath(root, device, owner, holder.tokenHash);
  const token = readTokenFile(`${base}.token`);
  if (token === undefined) return undefined;
  let saved = {};
  try { saved = JSON.parse(readFileSync(`${base}.json`, 'utf8')).sessions ?? {}; } catch { /* no binding: allow, as before */ }
  const mine = Object.values(currentSessions(env)), theirs = Object.values(saved);
  if (mine.length && theirs.length && !mine.some(value => theirs.includes(value))) {
    fail('USAGE', `The token saved for owner "${owner}" belongs to another agent session. Use a unique --owner label; to act on that lease deliberately, pass --token-file.`);
  }
  return token;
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
      const { device, owner, sessions, tokenHash } = JSON.parse(readFileSync(join(tokenDir(root), name), 'utf8'));
      // Bindings name the session variable each hash came from, so doctor shows which agent runtime the hook will recognize.
      return [{ device, owner, sessionVars: Object.keys(sessions), sessionHashes: Object.values(sessions), tokenHash, tokenFile: join(tokenDir(root), name.replace(/\.json$/, '.token')) }];
    } catch { return []; }
  });
}

/** Device/owner pairs reserved from the given agent session. */
export function sessionLeases(root, sessionId) {
  const wanted = hash(sessionId);
  return tokenBindings(root).filter(binding => binding.sessionHashes.includes(wanted));
}
