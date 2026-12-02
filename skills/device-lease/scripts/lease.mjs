// SPDX-License-Identifier: MIT
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, lstatSync, readdirSync, statfsSync, openSync, closeSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export class LeaseError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}
export function fail(code, message, details) { throw new LeaseError(code, message, details); }
/** Maps any thrown error to a LeaseError code; shared by the device-lease and build-lock CLIs. */
export const errorCode = error => error instanceof LeaseError ? error.code
  : /database is (locked|busy)/i.test(error.message) ? 'DB_BUSY' : /not a database|malformed/i.test(error.message) ? 'CORRUPT_STATE' : 'STORAGE';
/** The CLI exit status documented in --help for an error code. */
export const exitFor = code => code === 'BUSY' ? 2 : code === 'DB_BUSY' ? 75 : code === 'LEASE_LOST' ? 3 : ['USAGE', 'CONFIG'].includes(code) ? 64 : 70;
export function text(value, name, max = 2048) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    fail('USAGE', `${name} must be a nonempty string of at most ${max} characters without control characters.`);
  }
  return value;
}
export function integer(value, name, min, max) {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) fail('USAGE', `${name} must be a decimal integer.`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) fail('USAGE', `${name} must be an integer from ${min} to ${max}.`);
  return number;
}
const digest = token => createHash('sha256').update(token).digest('hex');
// Best effort: these common network/VM mounts cannot safely coordinate SQLite writers.
const unsafeFs = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997, 0x65735546, 0x6a656a63, 0x786f4256, 0x7c7c6673, 0xbacbacbc]);
export function inspectRoot(root) {
  if (!isAbsolute(root)) fail('USAGE', 'The state root must be an absolute path.');
  if (process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(root)) fail('UNSAFE_FILESYSTEM', 'UNC state directories are unsupported. Use local storage.');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) fail('UNSAFE_ROOT', 'The state root must be a real directory, not a symlink.');
  if (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid())) {
    fail('UNSAFE_ROOT', 'The state root must belong to this OS user and have mode 0700. Use one service account for shared hosts.');
  }
  const filesystemType = Number(statfsSync(root).type) >>> 0;
  if (process.platform === 'linux' && unsafeFs.has(filesystemType)) fail('UNSAFE_FILESYSTEM', 'Network and shared VM filesystems are unsupported. Run the CLI on the device host with local storage.');
  const legacyLocks = readdirSync(root).filter(name => name.endsWith('.lock'));
  return { filesystemType, legacyLocks };
}
const publicLease = row => row && ({
  device: row.device, owner: row.owner, purpose: row.purpose, message: row.message,
  acquiredAt: row.acquired_at, lastActivityAt: row.last_activity_at,
  expiresAt: row.expires_at, ttlMs: row.ttl_ms,
});
const publicWaiter = row => ({
  device: row.device, owner: row.owner, purpose: row.purpose,
  requestedAt: row.requested_at, expiresAt: row.expires_at, priorityUntil: row.priority_until,
});
// Version 2 added the wait queue. Clients older than it reject the file (user_version > 1) instead of reserving past the queue.
export const SCHEMA_VERSION = 2;
export const WAITER_TTL_MS = 30 * 60_000;
// Keep the grace window longer than the polling interval SKILL.md tells waiters to use (every minute).
export const PRIORITY_GRACE_MS = 2 * 60_000;
export const MIN_RECLAIM_IDLE_MINUTES = 5;
export const DEFAULT_MAX_IDLE_MINUTES = 60;
const QUEUE_NOTE = 'Left the queue: ';
// The holder whose lease a command removed; the CLI deletes its saved token file after the commit.
const cleared = row => ({ device: row.device, owner: row.owner, tokenHash: row.token_hash });
const minutes = ms => Math.floor(ms / 60_000);
// Raised when a new holder or reclaimer clears a lease that ran out without a release.
const expiredEvent = (device, previous, clearedBy, nextInLine) => ({ type: 'expired', device, previous, clearedBy, nextInLine });
/** The instruction shown to a holder when others wait: by heartbeat and by the agent waiter hook. */
export function waitingNotice({ device, owner }, queue) {
  // This text reaches the holding agent's context, so it carries nothing a waiter wrote (not even its label).
  return `Someone is waiting for ${device} (${queue.length} in line). `
    + `Finish your current step, then release it with a handoff note (release --device ${device} --owner "${owner}" --message "..."), and request it again if you still need it.`;
}

export class LeaseStore {
  constructor({ root, idleTimeoutMinutes = 15, historyLimit = 20, clock = Date.now }) {
    this.root = root;
    this.ttl = integer(idleTimeoutMinutes, 'idleTimeoutMinutes', 1, 1440) * 60_000;
    this.historyLimit = integer(historyLimit, 'historyLimit', 0, 1000);
    this.clock = clock;
    this.rootInfo = inspectRoot(root);
    const path = join(root, 'leases.db');
    try { closeSync(openSync(path, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink() || (process.platform !== 'win32' && ((file.mode & 0o077) || file.uid !== process.getuid()))) {
      fail('UNSAFE_ROOT', 'leases.db must be a regular private file owned by this OS user.');
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
      // Migrate only when needed, so opening an up-to-date database (as the waiter hook does on every tool call) takes no write lock.
      if (this.db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) this.transaction(() => {
        const version = this.db.prepare('PRAGMA user_version').get().user_version;
        if (version > SCHEMA_VERSION) fail('SCHEMA_VERSION', 'This database was created by a newer device-lease version. Upgrade the CLI.');
        // Versions 0 and 1 upgrade in place: every table is created if missing.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS leases (
            device TEXT PRIMARY KEY, owner TEXT NOT NULL, token_hash TEXT NOT NULL,
            purpose TEXT NOT NULL, message TEXT, acquired_at INTEGER NOT NULL,
            last_activity_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS handoffs (
            id INTEGER PRIMARY KEY, device TEXT NOT NULL, owner TEXT NOT NULL,
            message TEXT NOT NULL, at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS handoffs_device ON handoffs(device, id);
          CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS waiters (
            id INTEGER PRIMARY KEY, device TEXT NOT NULL, owner TEXT NOT NULL, purpose TEXT NOT NULL,
            requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, priority_until INTEGER,
            UNIQUE(device, owner)
          );
          PRAGMA user_version=${SCHEMA_VERSION};
        `);
      }, false);
    } catch (error) { this.db.close(); throw error; }
  }
  close() { this.db.close(); }
  transaction(action, trackClock = true) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Every tracked command sees the queue without lapsed waiters.
      if (trackClock) { this.reconcileClock(); this.dropLapsedWaiters(this.operationNow); }
      // Keep a clock correction even if the requested action returns BUSY/LEASE_LOST.
      // Otherwise repeated failed claims would keep pushing recovery out by another TTL.
      this.db.exec('SAVEPOINT lease_action');
      let result;
      try { result = action(); }
      catch (error) {
        this.db.exec('ROLLBACK TO lease_action; RELEASE lease_action; COMMIT');
        throw error;
      }
      this.db.exec('RELEASE lease_action; COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* Already committed, or SQLite aborted the transaction. */ }
      throw error;
    }
  }
  reconcileClock() {
    const now = this.clock();
    const last = this.db.prepare("SELECT value FROM metadata WHERE key='last_clock'").get()?.value ?? 0;
    this.clockWarning = now < last ? 'Host clock moved backwards; remaining expiry was capped to one TTL on the corrected clock. Holders may renew or release.' : null;
    // Activity stamped in the future would otherwise block idle reclaim until the lease expires.
    if (now < last) this.db.prepare(`UPDATE leases SET expires_at=
      CASE WHEN expires_at<=? THEN MIN(expires_at, ?) ELSE MIN(expires_at, ? + ttl_ms) END,
      last_activity_at=MIN(last_activity_at, ?)`).run(last, now, now, now);
    // A waiter's grace window must not outlast a clock correction either, or it could hold a free device for hours.
    if (now < last) this.db.prepare('UPDATE waiters SET expires_at=MIN(expires_at, ?), priority_until=MIN(priority_until, ?)').run(now + WAITER_TTL_MS, now + PRIORITY_GRACE_MS);
    this.db.prepare("INSERT INTO metadata VALUES ('last_clock', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(now);
    this.operationNow = now;
  }
  now() { return this.operationNow; }
  assertNoLegacy() {
    const { legacyLocks } = inspectRoot(this.root);
    if (legacyLocks.length) fail('LEGACY_STATE', 'Conflicting lock entries exist in the state root. Identify the other lease clients and resolve the conflict before continuing.', { legacyLocks });
  }
  row(device) { return this.db.prepare('SELECT * FROM leases WHERE device=?').get(device); }
  // Removes waiters whose request expired or whose grace window passed, noting each in the history.
  dropLapsedWaiters(now) {
    for (const waiter of this.db.prepare('SELECT * FROM waiters WHERE expires_at<=? OR priority_until<=?').all(now, now)) {
      const missedTurn = waiter.priority_until !== null && waiter.priority_until <= now;
      this.recordHandoff(waiter.device, waiter.owner, `${QUEUE_NOTE}${missedTurn ? 'did not reserve during its turn' : 'request expired'}`, now);
      this.db.prepare('DELETE FROM waiters WHERE id=?').run(waiter.id);
    }
  }
  queue(device) { return this.db.prepare('SELECT * FROM waiters WHERE device=? ORDER BY id').all(device); }
  // Call only while the device is free: starts the first waiter's grace window, during which only it can reserve.
  claimHead(device, now) {
    const head = this.queue(device)[0];
    if (head && head.priority_until === null) {
      head.priority_until = now + PRIORITY_GRACE_MS;
      // The waiter gets its whole turn even if its request was about to lapse.
      head.expires_at = Math.max(head.expires_at, head.priority_until);
      this.db.prepare('UPDATE waiters SET priority_until=?, expires_at=? WHERE id=?').run(head.priority_until, head.expires_at, head.id);
    }
    return head;
  }
  recordHandoff(device, owner, message, now) {
    if (this.historyLimit === 0) return;
    this.db.prepare('INSERT INTO handoffs(device,owner,message,at) VALUES (?,?,?,?)').run(device, owner, message, now);
    this.db.prepare('DELETE FROM handoffs WHERE device=? AND id NOT IN (SELECT id FROM handoffs WHERE device=? ORDER BY id DESC LIMIT ?)').run(device, device, this.historyLimit);
  }
  reserve({ device, owner = 'agent', purpose, idleTimeoutMinutes }) {
    text(device, 'device', 512); text(owner, 'owner', 256); text(purpose, 'purpose');
    const ttl = idleTimeoutMinutes === undefined ? this.ttl : integer(idleTimeoutMinutes, 'idleTimeoutMinutes', 1, 1440) * 60_000;
    const result = this.transaction(() => {
      // Fail closed on lock entries used by conflicting lease implementations, even if stale.
      this.assertNoLegacy();
      const now = this.now();
      const current = this.row(device);
      if (current && now < current.expires_at) {
        fail('BUSY', 'This device already has an active lease. Run request to queue for it.', { holder: publicLease(current), waiters: this.queue(device).length });
      }
      // Returned rather than thrown so the head's grace window, once granted, is committed.
      const head = this.claimHead(device, now);
      if (head && head.owner !== owner) return { queuedFor: publicWaiter(head), waiters: this.queue(device).length };
      this.db.prepare('DELETE FROM waiters WHERE device=? AND owner=?').run(device, owner);
      const token = randomBytes(32).toString('hex');
      this.db.prepare(`INSERT OR REPLACE INTO leases VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
        .run(device, owner, digest(token), purpose, now, now, now + ttl, ttl);
      const previous = publicLease(current) ?? null;
      return { state: 'reserved', lease: publicLease(this.row(device)), token, reclaimed: Boolean(current),
        previous, lastHandoff: this.lastHandoff(device),
        events: previous ? [expiredEvent(device, previous, owner, null)] : [],
        cleared: current ? cleared(current) : null };
    });
    if (result.queuedFor) fail('BUSY', `This device is queued for ${result.queuedFor.owner}.`, result);
    return result;
  }
  owned(device, token, now) {
    text(device, 'device', 512); text(token, 'token', 256);
    const row = this.row(device);
    if (!row || row.token_hash !== digest(token) || now >= row.expires_at) {
      fail('LEASE_LOST', 'The lease is absent, expired, or held with another token. Stop using the device.');
    }
    return row;
  }
  heartbeat({ device, token, message }) {
    if (message !== undefined) text(message, 'message');
    return this.transaction(() => {
      this.assertNoLegacy();
      const now = this.now(), row = this.owned(device, token, now);
      this.db.prepare('UPDATE leases SET last_activity_at=?, expires_at=?, message=? WHERE device=?')
        .run(now, now + row.ttl_ms, message ?? row.message, device);
      const queue = this.queue(device);
      const notice = queue.length && waitingNotice(row, queue);
      return { state: 'heartbeat', lease: publicLease(this.row(device)), waiters: queue.length, ...(notice ? { notice } : {}) };
    });
  }
  release({ device, token, message }) {
    if (message !== undefined) text(message, 'message');
    return this.transaction(() => {
      const now = this.now(), row = this.owned(device, token, now);
      if (message) this.recordHandoff(device, row.owner, message, now);
      this.db.prepare('DELETE FROM leases WHERE device=?').run(device);
      const next = this.claimHead(device, now);
      const released = { device, owner: row.owner, message: message ?? null, nextInLine: next ? publicWaiter(next) : null };
      return { state: 'released', ...released, events: [{ type: 'released', ...released }], cleared: cleared(row) };
    });
  }
  request({ device, owner, purpose }) {
    text(device, 'device', 512); text(owner, 'owner', 256); text(purpose, 'purpose');
    return this.transaction(() => {
      this.assertNoLegacy();
      const now = this.now();
      const added = !this.db.prepare('SELECT 1 FROM waiters WHERE device=? AND owner=?').get(device, owner);
      this.db.prepare(`INSERT INTO waiters(device,owner,purpose,requested_at,expires_at) VALUES (?,?,?,?,?)
        ON CONFLICT(device,owner) DO UPDATE SET purpose=excluded.purpose, expires_at=excluded.expires_at`)
        .run(device, owner, purpose, now, now + WAITER_TTL_MS);
      const current = this.row(device), held = Boolean(current) && now < current.expires_at;
      const head = held ? null : this.claimHead(device, now);
      const queue = this.queue(device), mine = queue.find(waiter => waiter.owner === owner);
      const position = queue.indexOf(mine) + 1, holder = held ? publicLease(current) : null, waiter = publicWaiter(mine);
      return { state: head?.owner === owner ? 'your-turn' : 'queued', device, added, position, waiters: queue.length, holder, waiter,
        events: added ? [{ type: 'waiter-added', device, waiter, position, holder }] : [] };
    });
  }
  withdraw({ device, owner }) {
    text(device, 'device', 512); text(owner, 'owner', 256);
    return this.transaction(() => {
      const now = this.now();
      const removed = this.db.prepare('DELETE FROM waiters WHERE device=? AND owner=?').run(device, owner).changes > 0;
      if (removed) this.recordHandoff(device, owner, `${QUEUE_NOTE}withdrew`, now);
      // If the withdrawn waiter held the free device's grace window, pass it to the next in line.
      const current = this.row(device), held = Boolean(current) && now < current.expires_at;
      const next = held ? null : this.claimHead(device, now);
      return { state: 'withdrawn', device, owner, removed, nextInLine: next ? publicWaiter(next) : null };
    });
  }
  reclaim({ device, owner = 'agent', reason, ifIdleMinutes = MIN_RECLAIM_IDLE_MINUTES }) {
    text(device, 'device', 512); text(owner, 'owner', 256); text(reason, 'reason');
    const idleLimit = integer(ifIdleMinutes, 'if-idle-minutes', MIN_RECLAIM_IDLE_MINUTES, 1440);
    return this.transaction(() => {
      this.assertNoLegacy();
      const now = this.now();
      const row = this.row(device);
      if (!row) return { state: 'free', device };
      const idleMs = now - row.last_activity_at, expired = now >= row.expires_at, waiters = this.queue(device).length;
      if (!expired && !(waiters && idleMs >= idleLimit * 60_000)) {
        fail('BUSY', waiters ? `${row.owner} was active ${minutes(idleMs)} min ago; reclaim needs ${idleLimit} idle minutes.` : 'Nobody is waiting; run request first.',
          { holder: publicLease(row), waiters });
      }
      this.recordHandoff(device, owner, `Reclaimed from ${row.owner} (${expired ? 'expired' : `idle ${minutes(idleMs)} min`}): ${reason}`, now);
      this.db.prepare('DELETE FROM leases WHERE device=?').run(device);
      const next = this.claimHead(device, now), previous = publicLease(row), nextInLine = next ? publicWaiter(next) : null;
      const event = expired ? expiredEvent(device, previous, owner, nextInLine) : { type: 'reclaimed', device, by: owner, reason, previous, nextInLine };
      return { state: 'reclaimed', device, by: owner, expired, previous, reason, nextInLine, events: [event], cleared: cleared(row) };
    });
  }
  // The latest note a holder or reclaimer left, skipping queue bookkeeping, so reserve shows the device's state.
  lastHandoff(device) {
    return this.db.prepare("SELECT device,owner,message,at FROM handoffs WHERE device=? AND message NOT LIKE ? ORDER BY id DESC LIMIT 1")
      .get(device, `${QUEUE_NOTE}%`) ?? null;
  }
  history(device, limit = this.historyLimit || 20) {
    return this.db.prepare('SELECT device,owner,message,at FROM handoffs WHERE device=? ORDER BY id DESC LIMIT ?').all(device, limit);
  }
  /** Read-only view of one device for the waiter hook: takes no write lock and changes nothing, so lapsed rows are filtered, not removed. */
  peek(device) {
    this.db.exec('BEGIN');
    try {
      const now = this.clock(), row = this.row(device);
      const queue = this.db.prepare('SELECT * FROM waiters WHERE device=? AND expires_at>? AND (priority_until IS NULL OR priority_until>?) ORDER BY id').all(device, now, now);
      const live = row && now < row.expires_at;
      // holder includes an expired lease, so a token lookup still finds it and heartbeat can report LEASE_LOST.
      return { lease: live ? publicLease(row) : null, tokenHash: live ? row.token_hash : null,
        holder: row ? { owner: row.owner, tokenHash: row.token_hash } : null, queue: queue.map(publicWaiter) };
    } finally { this.db.exec('COMMIT'); }
  }
  status(device) {
    // Read the clock and rows from a single snapshot.
    return this.transaction(() => {
      this.assertNoLegacy();
      const now = this.now();
      const rows = device ? [this.row(device)].filter(Boolean) : this.db.prepare('SELECT * FROM leases ORDER BY device').all();
      const queue = device ? this.queue(device) : this.db.prepare('SELECT * FROM waiters ORDER BY device, id').all();
      return { state: 'status', warnings: this.clockWarning ? [this.clockWarning] : [],
        leases: rows.map(row => ({ ...publicLease(row), state: now >= row.expires_at ? 'expired' : 'reserved', waiters: queue.filter(waiter => waiter.device === row.device).length })),
        queue: queue.map(publicWaiter) };
    });
  }
}
