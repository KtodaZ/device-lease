// SPDX-License-Identifier: MIT
import { spawnSync } from 'node:child_process';

export const HOOK_EVENTS = ['waiter-added', 'released', 'reclaimed', 'expired'];

/**
 * Runs the configured shell command for an event with the JSON payload on stdin.
 * The lease change has already committed, so a failing or slow hook only produces a warning.
 */
export function runHook(config, event, payload) {
  const command = config.hooks[event];
  if (!command) return;
  const env = { ...process.env, DEVICE_LEASE_EVENT: event };
  delete env.DEVICE_LEASE_TOKEN;
  const result = spawnSync(command, {
    shell: true, env, input: JSON.stringify({ event, at: new Date().toISOString(), ...payload }),
    stdio: ['pipe', 'ignore', 'inherit'], timeout: config.hookTimeoutSeconds * 1000,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? (result.signal ? `stopped by ${result.signal}` : `exit ${result.status}`);
    console.error(`device-lease: ${event} hook failed (${reason}); the lease change still applied.`);
  }
}
