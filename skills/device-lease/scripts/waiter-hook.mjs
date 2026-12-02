#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Claude Code / Codex hook: tells the session that holds a lease when another agent is waiting for it.
// It never blocks the agent: it always exits 0, printing context only when someone is waiting.
// Node prints an experimental-SQLite warning on stderr, which agents would show as hook noise.
process.removeAllListeners('warning');
try {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { session_id: sessionId, hook_event_name: hookEventName } = JSON.parse(input);
  const { loadConfig } = await import('./config.mjs');
  const { sessionLeases } = await import('./tokens.mjs');
  const config = loadConfig();
  const held = sessionId ? sessionLeases(config.root, sessionId) : [];
  if (held.length) {
    const { LeaseStore, waitingNotice } = await import('./lease.mjs');
    const store = new LeaseStore(config);
    const notices = [];
    try {
      for (const binding of held) {
        const { lease, tokenHash, queue } = store.peek(binding.device);
        // Match the exact lease this session reserved, not just its label, so a stale binding stays silent.
        if (lease && tokenHash === binding.tokenHash && queue.length) notices.push(`device-lease: ${waitingNotice(lease, queue)}`);
      }
    } finally { store.close(); }
    if (notices.length) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: notices.join('\n') } }));
  }
} catch (error) {
  console.error(`device-lease waiter hook skipped: ${error.message}`);
}
