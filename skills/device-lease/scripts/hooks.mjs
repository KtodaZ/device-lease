// SPDX-License-Identifier: MIT
import { spawn, spawnSync } from 'node:child_process';

export const HOOK_EVENTS = ['waiter-added', 'released', 'reclaimed', 'expired'];

const isWindows = process.platform === 'win32';

// Stops the hook's whole process tree. Killing only the shell would leave a command it started
// running (Linux /bin/sh and Windows cmd.exe don't exec the last command), still holding the
// CLI's stderr and keeping the caller waiting until it finishes on its own.
function killTree(child) {
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
}

/**
 * Runs the configured shell command for an event with the JSON payload on stdin.
 * The lease change has already committed, so a failing or slow hook only produces a warning.
 */
export function runHook(config, event, payload) {
  const command = config.hooks[event];
  if (!command) return Promise.resolve();
  const env = { ...process.env };
  // Windows env names are case-insensitive, but this copy is not: drop every spelling.
  for (const key of Object.keys(env)) if (['DEVICE_LEASE_TOKEN', 'DEVICE_LEASE_EVENT'].includes(key.toUpperCase())) delete env[key];
  env.DEVICE_LEASE_EVENT = event;
  return new Promise(resolve => {
    let timedOut = false;
    let settled = false;
    let child;
    const warn = reason => console.error(`device-lease: ${event} hook failed (${reason}); the lease change still applied.`);
    try {
      // detached gives the hook its own process group on POSIX, so a timeout can stop all of it.
      // stderr is piped, not inherited, so a background process the hook leaves behind can't keep
      // the CLI's own stderr open and hold up whoever is reading it.
      child = spawn(command, { shell: true, env, stdio: ['pipe', 'ignore', 'pipe'], detached: !isWindows, windowsHide: true });
    } catch (error) {
      warn(error.message);
      resolve();
      return;
    }
    const finish = reason => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.destroy();
      if (reason) warn(reason);
      resolve();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      finish(`stopped after ${config.hookTimeoutSeconds}s`);
    }, config.hookTimeoutSeconds * 1000);
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    child.on('error', error => finish(error.message));
    // 'exit' rather than 'close': a background process the hook started may hold stderr open after
    // the hook itself has finished, and the hook's result shouldn't wait for it.
    // Give stderr a moment to drain so the hook's last lines aren't cut off.
    child.on('exit', (code, signal) => {
      if (timedOut) return;
      const result = code === 0 ? null : signal ? `stopped by ${signal}` : `exit ${code}`;
      const drained = setTimeout(() => finish(result), 200);
      child.stderr.once('close', () => { clearTimeout(drained); finish(result); });
    });
    // A hook that ignores stdin may close it before we finish writing; that is not a failure.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ event, at: new Date().toISOString(), ...payload }));
  });
}
