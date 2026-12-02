// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync, symlinkSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { LeaseStore, SCHEMA_VERSION, DEFAULT_MAX_IDLE_MINUTES, MIN_RECLAIM_IDLE_MINUTES, PRIORITY_GRACE_MS, WAITER_TTL_MS } from '../skills/device-lease/scripts/lease.mjs';
import { loadConfig, resolveDevice } from '../skills/device-lease/scripts/config.mjs';
import { HOOK_EVENTS } from '../skills/device-lease/scripts/hooks.mjs';
import { SESSION_VARS } from '../skills/device-lease/scripts/tokens.mjs';

const cli = resolve('skills/device-lease/scripts/cli.mjs');
function fixture(t, extra = {}) {
  const base = mkdtempSync(join(tmpdir(), 'device-lease-test-'));
  const cleanups = [];
  t.after(() => { for (const cleanup of cleanups) cleanup(); rmSync(base, {recursive: true, force: true}); });
  const root = join(base, 'state'), config = join(base, 'config.json');
  writeFileSync(config, JSON.stringify({root, devices: {phone: 'emulator-5554', otherAlias: 'emulator-5554'}, ...extra}));
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.startsWith('DEVICE_LEASE_') || SESSION_VARS.includes(key)) delete env[key];
  env.DEVICE_LEASE_CONFIG = config;
  const run = (args, options = {}) => {
    const child = spawnSync(process.execPath, [cli, ...args, '--json'], {env, encoding: 'utf8', ...options});
    return { code: child.status, data: JSON.parse(child.stdout), stderr: child.stderr };
  };
  return {base, root, config, env, run, cleanups};
}
function storeFixture(t, options = {}) {
  const f = fixture(t);
  let now = 1_700_000_000_000;
  const store = new LeaseStore({root: f.root, clock: () => now, ...options});
  f.cleanups.push(() => store.close());
  return {...f, store, advance: ms => now += ms};
}
const lost = error => error.code === 'LEASE_LOST';

test('aliases share one canonical lease; token works independent of display owner/session', t => {
  const {run,env} = fixture(t);
  const first = run(['reserve','--device','phone','--purpose','test','--owner','agent-a']);
  assert.equal(first.code, 0);
  const second = run(['reserve','--device','otherAlias','--purpose','test','--owner','agent-b']);
  assert.equal(second.code, 2); assert.equal(second.data.code, 'BUSY');
  const renewed = run(['heartbeat','--device','emulator-5554','--token-stdin'], {input:first.data.token, env:{...env,DEVICE_LEASE_OWNER:'different-agent'}});
  assert.equal(renewed.code,0);
});

test('stdin credentials, JSON errors, and no token disclosure', t => {
  const {run, root, env} = fixture(t);
  const claim = run(['reserve','--owner','agent-x','--device','phone','--purpose','test']);
  const token = claim.data.token;
  assert.equal(run(['heartbeat','--device','phone','--token-stdin'], {input:token,env:{...env,CLAUDE_CODE_SESSION_ID:'new-session'}}).code, 0);
  assert.equal(run(['heartbeat','--device','phone','--token','wrong']).code, 3);
  assert.equal(run(['heartbeat','--device','phone']).data.code, 'USAGE');
  const status = run(['status']);
  assert.equal(status.code, 0); assert.ok(!JSON.stringify(status.data).includes(token));
  assert.ok(!readFileSync(join(root,'leases.db')).includes(Buffer.from(token)));
  assert.equal(run(['release','--device','phone','--token-stdin','--message=--finished'], {input:token}).code, 0);
  assert.equal(run(['history','--device','phone']).data.handoffs[0].message, '--finished');
  assert.equal(run(['wut']).code, 64);
  assert.equal(run(['reserve','--owner','agent-x','--device','phone','--purpose','test','--unknown']).code, 64);
});

test('TTL boundary, reclaim, and old-token fencing', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 1});
  const first = store.reserve({device:'phone',purpose:'test'});
  advance(59_999);
  assert.throws(() => store.reserve({device:'phone',purpose:'test'}), e => e.code === 'BUSY');
  advance(1);
  assert.throws(() => store.heartbeat({device:'phone',token:first.token}), lost);
  assert.throws(() => store.release({device:'phone',token:first.token}), lost);
  const second = store.reserve({device:'phone',purpose:'next'});
  assert.equal(second.reclaimed, true);
  assert.throws(() => store.release({device:'phone',token:first.token}), lost);
  assert.equal(store.heartbeat({device:'phone',token:second.token}).state,'heartbeat');
});

test('heartbeat extends persisted TTL; clock rollback bounds expiry and allows release', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 1});
  const first = store.reserve({device:'phone',purpose:'test'});
  advance(50_000);
  const beat = store.heartbeat({device:'phone',token:first.token});
  assert.equal(beat.lease.expiresAt, first.lease.expiresAt + 50_000);
  advance(-1);
  assert.match(store.status().warnings[0], /clock moved backwards/);
  assert.equal(store.status().leases[0].state, 'reserved');
  assert.throws(() => store.reserve({device:'phone',purpose:'test'}), e => e.code === 'BUSY');
  assert.equal(store.heartbeat({device:'phone',token:first.token}).lease.expiresAt,beat.lease.expiresAt-1);
  assert.equal(store.release({device:'phone',token:first.token}).state,'released');
});

test('forward spike then correction cannot wedge abandoned or new lease expiry', t => {
  const {store,advance}=storeFixture(t,{idleTimeoutMinutes:1});
  const year=365*24*60*60*1000;
  advance(year);
  store.reserve({device:'abandoned',purpose:'bad RTC'});
  advance(-year);
  // Correction must persist even when this request fails BUSY.
  assert.throws(()=>store.reserve({device:'abandoned',purpose:'retry'}), e=>e.code==='BUSY');
  store.reserve({device:'new',purpose:'corrected clock'});
  advance(60_000);
  assert.equal(store.reserve({device:'abandoned',purpose:'recovered'}).reclaimed,true);
  assert.equal(store.reserve({device:'new',purpose:'recovered'}).reclaimed,true);
});

test('clock correction cannot revive a lease already expired on the old clock', t => {
  const {store,advance}=storeFixture(t,{idleTimeoutMinutes:1});
  const claim=store.reserve({device:'phone',purpose:'test'});
  advance(60_000);
  assert.equal(store.status().leases[0].state,'expired');
  advance(-30_000);
  assert.throws(()=>store.heartbeat({device:'phone',token:claim.token}),lost);
  assert.equal(store.status().leases[0].state,'expired');
});

test('release handoffs are atomic and bounded', t => {
  const {store} = storeFixture(t, {historyLimit:2});
  for (let i=0; i<5; i++) {
    const {token} = store.reserve({device:'phone',purpose:'test'});
    store.release({device:'phone',token,message:`handoff ${i}`});
  }
  assert.deepEqual(store.history('phone').map(row=>row.message), ['handoff 4','handoff 3']);
  assert.deepEqual(store.status().leases, []);
});

test('simultaneous separate processes: exactly one claim succeeds', async t => {
  const {env} = fixture(t);
  const results = await Promise.all(Array.from({length:8}, (_, i) => new Promise((resolve,reject) => {
    const child = spawn(process.execPath,[cli,'reserve','--device','phone','--owner',`agent-${i}`,'--purpose','concurrent','--json'],{env});
    let stdout='', stderr=''; child.stdout.on('data',c=>stdout+=c); child.stderr.on('data',c=>stderr+=c);
    child.on('error',reject); child.on('close',code=>{try {resolve({code,data:JSON.parse(stdout),stderr});} catch(e) {reject(new Error(`${e.message}: ${stdout} ${stderr}`));}});
  })));
  assert.equal(results.filter(r=>r.code===0).length,1,JSON.stringify(results));
  assert.equal(results.filter(r=>r.code===2 && r.data.code==='BUSY').length,7,JSON.stringify(results));
});

test('killed SQLite writer rolls back without deleting another lease', {skip:process.platform==='win32'}, async t => {
  const {root} = fixture(t);
  const store = new LeaseStore({root});
  const held = store.reserve({device:'held',purpose:'keep'}); store.close();
  const child = spawn(process.execPath,['--input-type=module','-e', `
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');
    db.prepare('DELETE FROM leases WHERE device=?').run('held');
    console.log('ready'); setInterval(()=>{},1000);
  `, join(root,'leases.db')],{stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');});
  await once(child.stdout,'data');
  const exited=once(child,'exit'); child.kill('SIGKILL'); await exited;
  const recovered = new LeaseStore({root});
  try {
    assert.equal(recovered.heartbeat({device:'held',token:held.token}).state,'heartbeat');
    assert.equal(recovered.reserve({device:'new',purpose:'after crash'}).state,'reserved');
    assert.equal(recovered.db.prepare('PRAGMA quick_check').get().quick_check,'ok');
  } finally {recovered.close();}
});

test('legacy locks fail closed even if stale; doctor reports them', t => {
  const {root,run}=fixture(t);
  mkdirSync(join(root,'old.lock'),{recursive:true,mode:0o700});
  assert.equal(run(['reserve','--owner','agent-x','--device','phone','--purpose','test']).data.code,'LEGACY_STATE');
  const doctor=run(['doctor']);
  assert.equal(doctor.code,70); assert.deepEqual(doctor.data.details.legacyLocks,['old.lock']);
});

test('newer database schema is refused', t => {
  const {root,run}=fixture(t);
  const store=new LeaseStore({root}); store.db.exec('PRAGMA user_version=999'); store.close();
  assert.equal(run(['status']).data.code,'SCHEMA_VERSION');
});

test('a pre-queue (version 1) database migrates in place, and pre-queue clients then refuse it', t => {
  const {root,run}=fixture(t);
  mkdirSync(root,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(root,'leases.db'));
  db.exec(`CREATE TABLE leases (device TEXT PRIMARY KEY, owner TEXT NOT NULL, token_hash TEXT NOT NULL, purpose TEXT NOT NULL, message TEXT,
    acquired_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL);
    INSERT INTO leases VALUES ('emulator-5554','old-agent','x','kept',NULL,1,1,${Date.now() + 600_000},600000);
    PRAGMA user_version=1;`);
  db.close(); chmodSync(join(root,'leases.db'),0o600);
  assert.equal(run(['status','--device','phone']).data.leases[0].owner,'old-agent');
  assert.equal(run(['request','--device','phone','--owner','agent-b','--purpose','next']).data.position,1);
  assert.equal(run(['doctor']).data.schemaVersion,SCHEMA_VERSION);
  const check=new DatabaseSync(join(root,'leases.db'));
  const version=check.prepare('PRAGMA user_version').get().user_version; check.close();
  assert.ok(version > 1, 'pre-queue clients refuse files with user_version above 1');
});

test('private state permissions and unsafe roots', {skip:process.platform==='win32'}, t => {
  const {root,base}=fixture(t); const store=new LeaseStore({root}); store.close();
  assert.equal(statSync(root).mode & 0o777,0o700);
  assert.equal(statSync(join(root,'leases.db')).mode & 0o777,0o600);
  const unsafe=join(base,'public'); mkdirSync(unsafe,{mode:0o755});
  assert.throws(()=>new LeaseStore({root:unsafe}),e=>e.code==='UNSAFE_ROOT');
  const link=join(base,'link'); symlinkSync(root,link);
  assert.throws(()=>new LeaseStore({root:link}),e=>e.code==='UNSAFE_ROOT');
});

test('config precedence, paths, aliases, strict fields, no repo fallback', t => {
  const {config,base}=fixture(t,{idleTimeoutMinutes:10,historyLimit:7});
  const home=join(base,'home'); mkdirSync(home);
  const loaded=loadConfig({config,root:'~/shared','idle-timeout-minutes':'30'}, {DEVICE_LEASE_ROOT:join(base,'env'),DEVICE_LEASE_IDLE_TIMEOUT_MINUTES:'20'}, home);
  assert.equal(loaded.root,join(home,'shared')); assert.equal(loaded.idleTimeoutMinutes,30); assert.equal(loaded.historyLimit,7);
  assert.equal(resolveDevice('phone',loaded),'emulator-5554');
  assert.throws(()=>loadConfig({config,root:'relative'}, {}, home),e=>e.code==='USAGE');
  assert.throws(()=>loadConfig({config:join(base,'missing')}, {}, home),e=>e.code==='CONFIG');
  assert.equal(loadConfig({}, {}, home).root,join(home,'.device-leases'));
  assert.equal(loadConfig({config},{DEVICE_LEASE_ROOT:join(base,'env')},home).root,join(base,'env'));
  assert.throws(()=>resolveDevice('phnoe',loaded),e=>e.code==='CONFIG');
  writeFileSync(config,JSON.stringify({devices:{a:'b',b:'c'}}));
  assert.throws(()=>loadConfig({config},{},home),e=>e.code==='CONFIG');
  writeFileSync(config,JSON.stringify({typo:true}));
  assert.throws(()=>loadConfig({config},{},home),e=>e.code==='CONFIG');
});

test('numeric settings reject booleans, empty strings, hex, and decimals', t => {
  const {root,config,run}=fixture(t);
  for (const bad of [true,false,'','0x10','1.5']) {
    writeFileSync(config,JSON.stringify({root,idleTimeoutMinutes:bad}));
    assert.equal(run(['status']).code,64);
  }
});

test('legacy writer appearing later stops heartbeats and status but allows lease release', t => {
  const {store,root}=storeFixture(t);
  const claim=store.reserve({device:'phone',purpose:'test'});
  mkdirSync(join(root,'later.lock'));
  assert.throws(()=>store.heartbeat({device:'phone',token:claim.token}),e=>e.code==='LEGACY_STATE');
  assert.throws(()=>store.status(),e=>e.code==='LEGACY_STATE');
  assert.equal(store.release({device:'phone',token:claim.token}).state,'released');
});

test('zero history limit disables new handoffs without wiping existing history', t => {
  const {root}=fixture(t);
  let store=new LeaseStore({root});
  const claim=store.reserve({device:'phone',purpose:'test'});
  store.release({device:'phone',token:claim.token,message:'preserve'}); store.close();
  store=new LeaseStore({root,historyLimit:0});
  try {
    const next=store.reserve({device:'phone',purpose:'test'});
    store.release({device:'phone',token:next.token,message:'not saved'});
    assert.equal(store.history('phone')[0].message,'preserve');
    assert.equal(store.history('phone',20).length,1);
  } finally {store.close();}
});

test('database lock contention is distinct from a busy device', {timeout:12_000}, async t => {
  const {root,env}=fixture(t);
  const store=new LeaseStore({root}); store.db.exec('BEGIN IMMEDIATE');
  try {
    const result=await new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[cli,'status','--json'],{env});
      let output=''; child.stdout.on('data',c=>output+=c);
      child.on('error',reject); child.on('close',code=>{try {resolve({code,data:JSON.parse(output)});} catch(error){reject(error);}});
    });
    assert.equal(result.code,75); assert.equal(result.data.code,'DB_BUSY');
  } finally {store.db.exec('ROLLBACK'); store.close();}
});

test('explicit stdin token overrides environment and help stays JSON', t => {
  const {run,env}=fixture(t);
  const claim=run(['reserve','--owner','agent-x','--device','phone','--purpose','test']);
  assert.equal(run(['heartbeat','--device','phone','--token-stdin'],{input:claim.data.token,env:{...env,DEVICE_LEASE_TOKEN:'stale'}}).code,0);
  assert.equal(run(['--help']).data.state,'help');
});

test('runtime guard rejects unsupported Node 22 and 23 versions as JSON', t => {
  const {base}=fixture(t);
  const preload=join(base,'version.cjs');
  for (const version of ['20.19.0','22.12.0','23.3.0']) {
    writeFileSync(preload,`Object.defineProperty(process.versions,'node',{value:${JSON.stringify(version)}});`);
    const result=spawnSync(process.execPath,['--require',preload,cli,'status','--json'],{encoding:'utf8'});
    assert.equal(result.status,70);
    assert.equal(JSON.parse(result.stdout).code,'RUNTIME');
  }
});

test('restricted SSH adapter allows only lease operations with fixed config', t => {
  const {config,env,base}=fixture(t);
  const adapter=resolve('scripts/ssh-lease.mjs');
  const run=(request,input)=>{
    const child=spawnSync(process.execPath,[adapter,'--config',config],{
      env:{...env,DEVICE_LEASE_ROOT:join(base,'bypass'),SSH_ORIGINAL_COMMAND:typeof request==='string'?request:JSON.stringify(request)},
      encoding:'utf8',input,
    });
    return {code:child.status,data:JSON.parse(child.stdout)};
  };
  const claim=run({command:'reserve',device:'phone',owner:'ci-agent',purpose:'UI verification; $(touch nope)'});
  assert.equal(claim.code,0);
  assert.equal(run({command:'heartbeat',device:'phone'},claim.data.token).code,0);
  assert.equal(run({command:'release',device:'phone'},claim.data.token).code,0);
  assert.equal(run({command:'request',device:'phone',owner:'ci-agent',purpose:'next run'}).data.state,'your-turn');
  assert.equal(run({command:'withdraw',device:'phone',owner:'ci-agent'}).data.removed,true);
  assert.equal(run({command:'reclaim',device:'phone',reason:'idle',root:'/tmp/bypass'}).code,64);
  assert.equal(run({command:'init'}).code,64);
  assert.equal(run({command:'status',root:'/tmp/bypass'}).code,64);
  assert.equal(run('status; rm -rf /').code,64);
  assert.equal(run({command:'__proto__'}).code,64);
});

test('corrupt database reports a stable error', t => {
  const {root,run}=fixture(t); mkdirSync(root,{mode:0o700});
  writeFileSync(join(root,'leases.db'),'not a database',{mode:0o600});
  assert.equal(run(['doctor']).data.code,'CORRUPT_STATE');
});

test('init refuses overwrites and installed skill is self-contained', t => {
  const {base,run}=fixture(t);
  const path=join(base,'new-config.json');
  assert.equal(run(['init','--config',path]).code,0);
  assert.equal(run(['init','--config',path]).code,64);
  const target=join(base,'installed-skill');
  const installer=resolve('scripts/install-skill.mjs');
  assert.equal(spawnSync(process.execPath,[installer,'--target',target]).status,0);
  assert.equal(spawnSync(process.execPath,[installer,'--target',target]).status,1);
  assert.ok(readFileSync(join(target,'SKILL.md'),'utf8').includes('name: device-lease'));
  assert.equal(spawnSync(process.execPath,[join(target,'scripts','cli.mjs'),'--help']).status,0);
});

const MINUTE = 60_000;

test('wait queue: FIFO waiters, heartbeat notice, and a grace window for the first in line', t => {
  const {store, advance} = storeFixture(t);
  const a = store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  const other = store.reserve({device:'tablet',owner:'agent-x',purpose:'unrelated'});
  assert.throws(() => store.reserve({device:'phone',owner:'agent-b',purpose:'next'}), e => e.code === 'BUSY' && e.details.waiters === 0);
  assert.deepEqual([store.request({device:'phone',owner:'agent-b',purpose:'login test'}), store.request({device:'phone',owner:'agent-c',purpose:'smoke'})]
    .map(r => [r.state, r.position, r.added]), [['queued',1,true],['queued',2,true]]);
  assert.equal(store.request({device:'phone',owner:'agent-b',purpose:'login test'}).position, 1, 'rerequest keeps its place');

  const beat = store.heartbeat({device:'phone',token:a.token});
  assert.equal(beat.waiters, 2); assert.match(beat.notice, /Someone is waiting for phone \(2 in line\)\. .*release/s);
  assert.ok(!beat.notice.includes('login test'), 'waiter-written purpose stays out of the notice');
  assert.equal(store.heartbeat({device:'tablet',token:other.token}).waiters, 0);
  const status = store.status();
  assert.deepEqual(status.leases.map(l => [l.device, l.waiters]), [['phone',2],['tablet',0]]);
  assert.deepEqual(status.queue.map(w => w.owner), ['agent-b','agent-c']);

  const released = store.release({device:'phone',token:a.token,message:'done'});
  assert.equal(released.nextInLine.owner, 'agent-b');
  for (const owner of ['agent-c','agent-z']) {
    assert.throws(() => store.reserve({device:'phone',owner,purpose:'jump'}), e => e.code === 'BUSY' && e.details.queuedFor.owner === 'agent-b');
  }
  advance(PRIORITY_GRACE_MS - 1);
  const b = store.reserve({device:'phone',owner:'agent-b',purpose:'login test'});
  assert.deepEqual(store.status('phone').queue.map(w => w.owner), ['agent-c']);

  store.release({device:'phone',token:b.token});
  advance(PRIORITY_GRACE_MS);
  const z = store.reserve({device:'phone',owner:'agent-z',purpose:'c missed the window'});
  assert.equal(z.state, 'reserved');
  assert.deepEqual([z.lastHandoff.owner, z.lastHandoff.message], ['agent-a','done'], 'queue notes are not handoffs');
  assert.deepEqual(store.status('phone').queue, []);
  assert.deepEqual(store.history('phone', 1).map(h => [h.owner, h.message]), [['agent-c','Left the queue: did not reserve during its turn']]);
});

test('clock rollback caps a waiter grace window', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 240});
  const a = store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  advance(3 * 60 * MINUTE);
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  assert.equal(store.release({device:'phone',token:a.token}).nextInLine.owner, 'agent-b');
  advance(-3 * 60 * MINUTE);
  assert.throws(() => store.reserve({device:'phone',owner:'agent-c',purpose:'jump'}), e => e.code === 'BUSY');
  advance(PRIORITY_GRACE_MS);
  assert.equal(store.reserve({device:'phone',owner:'agent-c',purpose:'after correction'}).state, 'reserved');
});

test('grace window starts when an expired lease is first observed, and waiters expire', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 1});
  store.reserve({device:'phone',owner:'agent-a',purpose:'abandoned'});
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  advance(MINUTE);
  assert.throws(() => store.reserve({device:'phone',owner:'agent-c',purpose:'jump'}), e => e.code === 'BUSY' && e.details.queuedFor.owner === 'agent-b');
  advance(PRIORITY_GRACE_MS);
  assert.equal(store.reserve({device:'phone',owner:'agent-c',purpose:'b gone'}).state, 'reserved');
  store.request({device:'phone',owner:'agent-d',purpose:'later'});
  advance(WAITER_TTL_MS);
  assert.deepEqual(store.status('phone').queue, []);
  assert.equal(store.history('phone', 1)[0].message, 'Left the queue: request expired');
});

test('reclaim needs an expired lease, or an idle holder with someone waiting', t => {
  const {store, advance} = storeFixture(t);
  const a = store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  advance(10 * MINUTE);
  assert.throws(() => store.reclaim({device:'phone',owner:'agent-b',reason:'idle'}), e => e.code === 'BUSY' && /Nobody is waiting/.test(e.message));
  store.request({device:'phone',owner:'agent-b',purpose:'login test'});
  store.heartbeat({device:'phone',token:a.token});
  advance(MIN_RECLAIM_IDLE_MINUTES * MINUTE - 1);
  assert.throws(() => store.reclaim({device:'phone',owner:'agent-b',reason:'idle'}), e => e.code === 'BUSY' && e.message.includes(`reclaim needs ${MIN_RECLAIM_IDLE_MINUTES} idle minutes`));
  assert.throws(() => store.reclaim({device:'phone',owner:'agent-b',reason:'idle',ifIdleMinutes:1}), e => e.code === 'USAGE');
  advance(1);
  const reclaimed = store.reclaim({device:'phone',owner:'agent-b',reason:'holder idle between captures'});
  assert.equal(reclaimed.state, 'reclaimed'); assert.equal(reclaimed.expired, false); assert.equal(reclaimed.nextInLine.owner, 'agent-b');
  assert.equal(store.history('phone')[0].message, `Reclaimed from agent-a (idle ${MIN_RECLAIM_IDLE_MINUTES} min): holder idle between captures`);
  assert.throws(() => store.heartbeat({device:'phone',token:a.token}), lost);
  assert.equal(store.reserve({device:'phone',owner:'agent-b',purpose:'login test'}).state, 'reserved');

  const expiring = storeFixture(t, {idleTimeoutMinutes: 1});
  expiring.store.reserve({device:'phone',owner:'agent-a',purpose:'abandoned'});
  expiring.advance(MINUTE);
  assert.equal(expiring.store.reclaim({device:'phone',owner:'agent-b',reason:'expired'}).expired, true);
  assert.equal(expiring.store.reclaim({device:'phone',owner:'agent-b',reason:'again'}).state, 'free');
});

test('token files let a holder heartbeat and release by owner label', t => {
  const posix = process.platform !== 'win32';
  const {run, root, env} = fixture(t);
  const claim = run(['reserve','--device','phone','--owner','agent-a','--purpose','capture']);
  const {tokenFile, token} = claim.data;
  assert.ok(tokenFile.startsWith(join(root,'tokens')));
  if (posix) assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  if (posix) assert.equal(statSync(join(root,'tokens')).mode & 0o777, 0o700);
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a']).code, 0);
  assert.equal(run(['heartbeat','--device','phone','--token-file',tokenFile]).code, 0);
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-b']).code, 64);
  assert.equal(run(['heartbeat','--device','phone'], {env:{...env, DEVICE_LEASE_OWNER:'agent-a'}}).code, 0);
  assert.deepEqual(run(['doctor']).data.tokenBindings, [{device:'emulator-5554', owner:'agent-a', sessionVars:[], tokenFile}]);
  assert.equal(run(['heartbeat','--device','phone','--token-file',tokenFile,'--token-stdin'],{input:token}).data.code, 'USAGE');
  if (posix) {
    chmodSync(tokenFile, 0o644);
    assert.equal(run(['heartbeat','--device','phone','--owner','agent-a']).data.code, 'UNSAFE_ROOT');
    chmodSync(tokenFile, 0o600);
  }
  const released = run(['release','--device','phone','--owner','agent-a','--message','lost my shell; device at home screen']);
  assert.equal(released.code, 0); assert.ok(!JSON.stringify(released.data).includes(token));
  assert.ok(!existsSync(tokenFile));
  assert.equal(run(['release','--device','phone','--owner','agent-a']).code, 64);
});

test('TTL is capped at DEFAULT_MAX_IDLE_MINUTES unless the config raises the cap', t => {
  const over = String(DEFAULT_MAX_IDLE_MINUTES + 1), raised = DEFAULT_MAX_IDLE_MINUTES + 30;
  const {root, config, run} = fixture(t);
  const held = run(['reserve','--device','phone','--owner','agent-a','--purpose','short']);
  assert.equal(run(['reserve','--owner','agent-x','--device','tablet','--purpose','long','--idle-timeout-minutes',over]).code, 64);
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a','--idle-timeout-minutes',String(raised)]).code, 0, 'the cap only applies to new leases');
  assert.equal(held.code, 0);
  writeFileSync(config, JSON.stringify({root, maxIdleTimeoutMinutes: raised}));
  assert.equal(run(['reserve','--owner','agent-x','--device','phone','--purpose','long','--idle-timeout-minutes',String(raised)]).data.lease.ttlMs, raised * MINUTE);
  writeFileSync(config, JSON.stringify({root, hooks: {'on-reserve': 'true'}}));
  assert.equal(run(['status']).data.code, 'CONFIG');
});

test('event hooks get one JSON payload per event, without tokens, and failures never block lease changes', {timeout:30_000}, t => {
  const {base, root, config, run, env} = fixture(t);
  const log = join(base,'events.log'), recorder = join(base,'record.mjs');
  writeFileSync(recorder, `import {appendFileSync} from 'node:fs'; let s=''; for await (const c of process.stdin) s+=c;
    appendFileSync(process.argv[2], JSON.stringify({...JSON.parse(s), env: process.env.DEVICE_LEASE_EVENT, token: process.env.DEVICE_LEASE_TOKEN ?? null})+'\\n');`);
  const record = `"${process.execPath}" "${recorder}" "${log}"`;
  writeFileSync(config, JSON.stringify({root, idleTimeoutMinutes: 1, hooks: Object.fromEntries(HOOK_EVENTS.map(e => [e, record]))}));
  const a = run(['reserve','--device','phone','--owner','agent-a','--purpose','capture']);
  run(['request','--device','phone','--owner','agent-b','--purpose','next']);
  run(['request','--device','phone','--owner','agent-b','--purpose','next']);
  run(['release','--device','phone','--message','handoff'], {env:{...env, DEVICE_LEASE_TOKEN:a.data.token}});
  const events = () => readFileSync(log,'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events().map(e => [e.event, e.env, e.token]), [['waiter-added','waiter-added',null],['released','released',null]]);
  assert.equal(events()[0].waiter.owner, 'agent-b'); assert.equal(events()[1].nextInLine.owner, 'agent-b');
  assert.ok(!readFileSync(log,'utf8').includes(a.data.token));

  const store = new LeaseStore({root});
  store.reserve({device:'tablet',owner:'agent-a',purpose:'idle holder'});
  store.request({device:'tablet',owner:'agent-b',purpose:'next'});
  store.db.prepare('UPDATE leases SET last_activity_at=last_activity_at-?').run(10 * MINUTE);
  store.reserve({device:'watch',owner:'agent-a',purpose:'abandoned'});
  store.db.prepare('UPDATE leases SET expires_at=0 WHERE device=?').run('watch');
  store.reserve({device:'tv',owner:'agent-a',purpose:'abandoned'});
  store.db.prepare('UPDATE leases SET expires_at=0 WHERE device=?').run('tv');
  store.close();
  run(['reclaim','--device','tablet','--owner','agent-b','--reason','holder idle']);
  run(['reserve','--device','watch','--owner','agent-c','--purpose','fresh']);
  run(['reclaim','--device','tv','--owner','agent-c','--reason','expired']);
  const later = events().slice(2);
  assert.deepEqual(later.map(e => [e.event, e.previous.owner]), [['reclaimed','agent-a'],['expired','agent-a'],['expired','agent-a']]);
  assert.deepEqual(later.map(e => e.clearedBy ?? e.by), ['agent-b','agent-c','agent-c']);
  assert.deepEqual(new Set(events().map(e => e.event)), new Set(HOOK_EVENTS));

  writeFileSync(config, JSON.stringify({root, hookTimeoutSeconds: 1, hooks: {
    'waiter-added': `"${process.execPath}" -e "process.exit(1)"`,
    // Two commands, so no shell can exec node in its place: a timeout must stop the whole tree.
    'released': `"${process.execPath}" -e "setTimeout(() => {}, 30000)" && exit 0`,
  }}));
  const b = run(['reserve','--device','camera','--owner','agent-a','--purpose','capture']);
  const failing = run(['request','--device','camera','--owner','agent-c','--purpose','next']);
  assert.equal(failing.code, 0); assert.match(failing.stderr, /waiter-added hook failed \(exit 1\)/);
  const started = Date.now();
  const slow = run(['release','--device','camera','--token-stdin'], {input:b.data.token});
  assert.equal(slow.code, 0); assert.match(slow.stderr, /released hook failed/); assert.ok(Date.now() - started < 15_000);
});

test('LeaseStore keeps the API build-lock relies on', t => {
  const {store} = storeFixture(t, {idleTimeoutMinutes: 10});
  const claim = store.reserve({device:'machine-build-slot',owner:'thread',purpose:'xcodebuild'});
  assert.equal(typeof claim.token, 'string'); assert.equal(claim.lease.owner, 'thread');
  assert.throws(() => store.reserve({device:'machine-build-slot',owner:'other',purpose:'gradle'}),
    e => e.code === 'BUSY' && e.details.holder.owner === 'thread' && e.details.holder.purpose === 'xcodebuild');
  const lease = store.heartbeat({device:'machine-build-slot',token:claim.token}).lease;
  for (const key of ['owner','purpose','message','acquiredAt','lastActivityAt','expiresAt']) assert.ok(Object.hasOwn(lease, key), key);
  assert.equal(store.status('machine-build-slot').leases[0].state, 'reserved');
  const place = store.request({device:'machine-build-slot',owner:'waiter',purpose:'suite'});
  assert.equal(place.position, 1); assert.equal(place.waiters, 1);
  assert.equal(store.release({device:'machine-build-slot',token:claim.token,message:'done'}).state, 'released');
  assert.throws(() => store.reserve({device:'machine-build-slot',owner:'other',purpose:'gradle'}), e => e.code === 'BUSY'
    && ['owner','purpose','requestedAt','priorityUntil'].every(key => e.details.queuedFor[key] !== undefined) && e.details.queuedFor.owner === 'waiter');
});

test('waiter hook tells only the holding agent session that someone is waiting', t => {
  const {run, env} = fixture(t);
  const hook = resolve('skills/device-lease/scripts/waiter-hook.mjs');
  const ask = (sessionId) => spawnSync(process.execPath, [hook], {env, encoding:'utf8',
    input: JSON.stringify({session_id: sessionId, hook_event_name: 'PreToolUse'})}).stdout;
  run(['reserve','--device','phone','--owner','agent-a','--purpose','capture'], {env:{...env, CLAUDE_CODE_SESSION_ID:'session-a'}});
  assert.equal(ask('session-a'), '');
  run(['request','--device','phone','--owner','agent-b','--purpose','login test'], {env:{...env, CODEX_THREAD_ID:'session-b'}});
  const notice = JSON.parse(ask('session-a')).hookSpecificOutput;
  assert.equal(notice.hookEventName, 'PreToolUse');
  assert.match(notice.additionalContext, /^device-lease: Someone is waiting for emulator-5554 \(1 in line\)\..*release --device emulator-5554 --owner "agent-a"/s);
  assert.equal(ask('session-b'), '');
  run(['release','--device','phone','--owner','agent-a']);
  assert.equal(ask('session-a'), '');
  assert.equal(spawnSync(process.execPath, [hook], {env, encoding:'utf8', input:'not json'}).status, 0);
});

test('withdraw leaves the queue and passes a grace window to the next waiter', t => {
  const {store} = storeFixture(t);
  const a = store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  store.request({device:'phone',owner:'agent-b',purpose:'gave up'});
  store.request({device:'phone',owner:'agent-c',purpose:'still waiting'});
  assert.equal(store.withdraw({device:'phone',owner:'agent-z'}).removed, false);
  store.release({device:'phone',token:a.token});
  const left = store.withdraw({device:'phone',owner:'agent-b'});
  assert.deepEqual([left.removed, left.nextInLine.owner], [true, 'agent-c']);
  assert.ok(left.nextInLine.priorityUntil, 'the next waiter gets the grace window at once');
  assert.throws(() => store.reserve({device:'phone',owner:'agent-z',purpose:'jump'}), e => e.code === 'BUSY' && e.details.queuedFor.owner === 'agent-c');
  assert.equal(store.history('phone', 1)[0].message, 'Left the queue: withdrew');
  assert.equal(store.reserve({device:'phone',owner:'agent-c',purpose:'still waiting'}).state, 'reserved');
});

test('peek reads without a write lock and skips lapsed waiters', t => {
  const {store, root, advance} = storeFixture(t);
  store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  // Closed inside the test: Windows can't delete the fixture's folder while this handle is open.
  const writer = new DatabaseSync(join(root,'leases.db'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const view = store.peek('phone');
    assert.deepEqual([view.lease.owner, view.queue.map(w => w.owner)], ['agent-a', ['agent-b']]);
    writer.exec('ROLLBACK');
  } finally { writer.close(); }
  advance(WAITER_TTL_MS);
  assert.deepEqual(store.peek('phone').queue, []);
});

test('a waiter whose request is about to expire still gets its full grace window', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 60});
  const a = store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  advance(WAITER_TTL_MS - 1_000);
  store.heartbeat({device:'phone',token:a.token});
  store.release({device:'phone',token:a.token});
  advance(PRIORITY_GRACE_MS - 1_000);
  assert.throws(() => store.reserve({device:'phone',owner:'agent-c',purpose:'jump'}), e => e.code === 'BUSY' && e.details.queuedFor.owner === 'agent-b');
  assert.equal(store.reserve({device:'phone',owner:'agent-b',purpose:'next'}).lease.owner, 'agent-b');
});

test('owner-label token lookup refuses another agent session and survives a stale holder cleaning up', t => {
  const {run, root, env} = fixture(t);
  const inSession = id => ({env:{...env, CLAUDE_CODE_SESSION_ID:id}});
  const first = run(['reserve','--device','phone','--owner','agent-a','--purpose','capture'], inSession('s1'));
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a'], inSession('s2')).data.code, 'USAGE');
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a'], inSession('s1')).code, 0);
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a']).code, 0, 'no session on either side is allowed');

  // The first lease lapses and the same label takes the device again: a new generation of token files.
  const store = new LeaseStore({root});
  store.db.prepare('UPDATE leases SET expires_at=0 WHERE device=?').run('emulator-5554'); store.close();
  const second = run(['reserve','--device','phone','--owner','agent-a','--purpose','again'], inSession('s1'));
  assert.equal(second.code, 0); assert.notEqual(second.data.tokenFile, first.data.tokenFile);
  assert.equal(run(['release','--device','phone','--token-stdin'], {input:first.data.token}).data.code, 'LEASE_LOST');
  assert.ok(existsSync(second.data.tokenFile), 'the stale holder must not remove the newer lease\'s token');
  assert.equal(run(['heartbeat','--device','phone','--owner','agent-a'], inSession('s1')).code, 0);
  assert.equal(run(['release','--device','phone','--owner','agent-a'], inSession('s1')).code, 0);
  assert.ok(!existsSync(second.data.tokenFile));
});

test('a hook that leaves a background process running does not hold up the CLI', {skip:process.platform==='win32', timeout:30_000}, t => {
  const {root, config, run} = fixture(t);
  writeFileSync(config, JSON.stringify({root, hookTimeoutSeconds: 20, hooks: {
    released: `"${process.execPath}" -e "setTimeout(() => {}, 15000)" & exit 0`,
  }}));
  const claim = run(['reserve','--device','camera','--owner','agent-a','--purpose','capture']);
  const started = Date.now();
  const released = run(['release','--device','camera','--token-stdin'], {input:claim.data.token});
  assert.equal(released.code, 0); assert.doesNotMatch(released.stderr, /hook failed/);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
});

test('an explicit --owner that holds nothing never falls back to the environment\'s token', t => {
  const {run, env} = fixture(t);
  const a = run(['reserve','--device','phone','--owner','agent-a','--purpose','capture']);
  const withA = {env:{...env, DEVICE_LEASE_OWNER:'agent-a', DEVICE_LEASE_TOKEN:a.data.token}};
  assert.equal(run(['release','--device','phone','--owner','agent-b'], withA).code, 64);
  assert.equal(run(['status']).data.leases[0].owner, 'agent-a');
  assert.equal(run(['release','--device','phone'], withA).code, 0, 'without --owner the environment still works');
});

test('after the clock moves back, an idle holder can still be reclaimed', t => {
  const {store, advance} = storeFixture(t, {idleTimeoutMinutes: 60});
  advance(365 * 24 * 60 * MINUTE);
  store.reserve({device:'phone',owner:'agent-a',purpose:'stamped in the future'});
  advance(-365 * 24 * 60 * MINUTE);
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  advance(MIN_RECLAIM_IDLE_MINUTES * MINUTE);
  assert.equal(store.reclaim({device:'phone',owner:'agent-b',reason:'idle'}).previous.owner, 'agent-a');
});

test('peek formats its queue like every other waiter list', t => {
  const {store} = storeFixture(t);
  store.reserve({device:'phone',owner:'agent-a',purpose:'capture'});
  store.request({device:'phone',owner:'agent-b',purpose:'next'});
  const [waiter] = store.peek('phone').queue;
  assert.equal(waiter.owner, 'agent-b'); assert.ok('requestedAt' in waiter && !('requested_at' in waiter));
});
