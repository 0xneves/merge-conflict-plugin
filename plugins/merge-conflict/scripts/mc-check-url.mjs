#!/usr/bin/env node
// mc-check-url.mjs: checks the Merge Conflict server_url rule. Zero dependencies, node: built-ins
// only, no network. Runs on the player's machine.
//
// Rule: https only. Plain http is allowed only when the hostname is exactly 127.0.0.1,
// localhost or [::1]. Any other scheme, any other http host (including look-alikes such as
// localhost.evil.example) and any unparseable value is rejected.
//
// Usage: node mc-check-url.mjs [--url <url>]
//   With --url the given value is checked (a manual and test mode; the skills no longer run it,
//   the PreToolUse hook enforces the rule on every plugin tool call).
//   Without --url (hook mode, PreToolUse) the value is read from the env var
//   CLAUDE_PLUGIN_OPTION_SERVER_URL and the hook JSON on stdin (at most 1 MiB) must parse. If the variable is
//   missing, empty or only whitespace the call is blocked: there is no fallback to the manifest
//   default, because a check of a default says nothing about the value the connection really uses.
//
// Output: nothing on success; one "mc-check-url: ..." line on stderr when rejected: either the
// "blocked: <reason>" sentence (the URL breaks the rule) or the fixed "could not check" sentence
// (oversized or unreadable stdin, bad arguments, any internal error).
// Exit codes: 0 allowed, 2 rejected, bad arguments or any unexpected error. Claude Code treats
// every other non-zero exit of a hook as non-blocking, so this script must never exit 1 or throw:
// everything runs inside one try/catch that ends in exit 2 (fail closed).
//
// Limitation: Claude Code connects plugin MCP servers at session start, so no hook can stop the
// first connect from sending the Authorization header to a bad server_url. This check only
// blocks MCP tool calls made afterwards; it cannot undo or prevent that first connection.
import { readSync } from 'node:fs';
import { parseArgs } from 'node:util';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MAX_STDIN_BYTES = 1024 * 1024; // 1 MiB; a hook payload larger than this is blocked

// EAGAIN (non-blocking stdin with no data yet) is retried with a synchronous, growing sleep, the
// same schedule as mc-sign.mjs and mc-bash-guard.mjs: 1 ms, doubling, at most 100 ms per sleep, at
// most 2000 ms in total; then the read throws and the check fails closed.
const EAGAIN_START_MS = 1;
const EAGAIN_STEP_MAX_MS = 100;
const EAGAIN_TOTAL_MAX_MS = 2000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Reads stdin to the end, throwing (so the caller blocks, exit 2) once it exceeds the cap. */
function readStdin() {
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  let total = 0;
  let delay = EAGAIN_START_MS;
  let slept = 0;
  for (;;) {
    let n;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err?.code === 'EAGAIN') {
        const ms = Math.min(delay, EAGAIN_TOTAL_MAX_MS - slept);
        if (ms <= 0) throw err;
        Atomics.wait(sleepCell, 0, 0, ms);
        slept += ms;
        delay = Math.min(delay * 2, EAGAIN_STEP_MAX_MS);
        continue;
      }
      if (err?.code === 'EOF') break;
      throw err;
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_STDIN_BYTES) throw new Error('hook input exceeds 1 MiB');
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function fail(msg) {
  process.stderr.write(`mc-check-url: ${msg}\n`);
  process.exit(2);
}

function violation(value) {
  let u;
  try {
    u = new URL(value);
  } catch {
    return 'server_url is not a valid URL';
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOOPBACK.has(u.hostname)) return null;
  if (u.protocol === 'http:') {
    return `plain http is only allowed for 127.0.0.1, localhost or [::1], not "${u.hostname}"; use https`;
  }
  return `scheme "${u.protocol}" is not allowed; use https`;
}

function main() {
  const { values } = parseArgs({ options: { url: { type: 'string' } }, strict: true });

  let url = values.url;
  if (url === undefined) {
    // Hook mode: the hook JSON on stdin must be readable and well formed.
    JSON.parse(readStdin());
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: runtime variable set by Claude Code for the plugin, not a build input
    url = process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL;
    if (url === undefined || url.trim() === '') {
      fail(
        'blocked: the plugin could not read its server_url setting, so this Merge Conflict tool call was blocked. Set server_url in the plugin settings (/plugin configure) to an https URL, or to http://127.0.0.1:8787/mcp for a local dev server.',
      );
    }
  }

  const reason = violation(url);
  if (reason) {
    fail(
      `blocked: ${reason}. The Merge Conflict API token must not be sent to this server. Fix server_url in the plugin settings.`,
    );
  }
}

// The second fixed sentence: the check could not be done (oversized or unreadable stdin, bad
// arguments, any internal error). Fixed text, never any of the input.
const CHECK_MESSAGE =
  'mc-check-url: could not check this Merge Conflict tool call, so it was blocked; stop and tell the player. Check server_url in the plugin settings and try again.\n';

try {
  main();
} catch {
  process.stderr.write(CHECK_MESSAGE);
  process.exit(2);
}
