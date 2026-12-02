// SPDX-License-Identifier: MIT
import { spawn, spawnSync } from 'node:child_process';

export const HOOK_EVENTS = ['waiter-added', 'released', 'reclaimed', 'expired'];

const isWindows = process.platform === 'win32';

// Stops the hook's whole process tree. Killing only the shell would leave a command it started
// running (Linux /bin/sh and Windows cmd.exe don't exec the last command), still holding the
// CLI's stderr and keeping the caller waiting until it finishes on its own.
function killTree(child) {
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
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
  const env = { ...process.env, DEVICE_LEASE_EVENT: event };
  delete env.DEVICE_LEASE_TOKEN;
  return new Promise(resolve => {
    let timedOut = false;
    let child;
    const warn = reason => console.error(`device-lease: ${event} hook failed (${reason}); the lease change still applied.`);
    try {
      // detached gives the hook its own process group on POSIX, so a timeout can stop all of it.
      child = spawn(command, { shell: true, env, stdio: ['pipe', 'ignore', 'inherit'], detached: !isWindows, windowsHide: true });
    } catch (error) {
      warn(error.message);
      resolve();
      return;
    }
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, config.hookTimeoutSeconds * 1000);
    child.on('error', error => { clearTimeout(timer); warn(error.message); resolve(); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) warn(`stopped after ${config.hookTimeoutSeconds}s`);
      else if (code !== 0) warn(signal ? `stopped by ${signal}` : `exit ${code}`);
      resolve();
    });
    // A hook that ignores stdin may close it before we finish writing; that is not a failure.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ event, at: new Date().toISOString(), ...payload }));
  });
}
