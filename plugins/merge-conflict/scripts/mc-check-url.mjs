#!/usr/bin/env node
// mc-check-url.mjs: checks the Merge Conflict server_url rule. Zero dependencies, node: built-ins
// only, no network. Runs on the player's machine.
//
// Rule (pinned to the official host): the only accepted values are
//   (a) https with the hostname exactly api.whycantimerge.com (WHATWG URL lower-cases the host, so
//       the match is case-insensitive; a trailing dot, a subdomain, a look-alike or an IDN/punycode
//       host does not match), no username or password, and the default port (an explicit :443 is
//       normalised away by WHATWG URL, so it is the same URL and is accepted; any other port is not);
//   (b) plain http to a loopback host only: 127.0.0.1, localhost or [::1], any port (local dev).
// Everything else is rejected: other hosts, other schemes, https to loopback, credentials in the
// URL, whitespace or backslashes anywhere in the value, and any unparseable value.
//
// Usage: node mc-check-url.mjs [--url <url>]
//   With --url the given value is checked (a manual and test mode; the skills no longer run it,
//   the PreToolUse hook enforces the rule on every plugin tool call).
//   Without --url (hook mode, PreToolUse) the value is read from the env var
//   CLAUDE_PLUGIN_OPTION_SERVER_URL and the hook JSON on stdin (at most 1 MiB) must parse. Claude Code
//   exports that variable only for a value the player saved: a never-saved server_url is unset (not
//   exported) and an explicit empty save is "", and in both cases the MCP connection uses the manifest
//   default (userConfig.server_url.default, checked on Claude Code 2.1.314). So an unset or exactly
//   empty variable is checked against that same manifest default; if the default cannot be read
//   either, the call is blocked. A whitespace-only value is NOT given that fallback (it is not
//   verified that Claude Code resolves it to the default): it is blocked, fail closed.
//   Live check 7.3a (n11-local-e2e.md), 2026-11-29, Claude Code 2.1.314: a saved server_url is
//   exported to hooks as saved (so the fallback cannot hide it); an empty save is exported as "" and
//   a never-saved value is unset, and only those two take the fallback.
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
import { readFileSync, readSync } from 'node:fs';
import { parseArgs } from 'node:util';

const OFFICIAL_HOST = 'api.whycantimerge.com';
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

/** The manifest default for server_url: what the MCP connection really uses when none is saved. */
function manifestDefaultUrl() {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'),
    );
    const d = manifest?.userConfig?.server_url?.default;
    return typeof d === 'string' ? d : undefined;
  } catch {
    return undefined;
  }
}

function violation(value) {
  // The official URL named in every message: the manifest default, else the pinned host.
  const official = manifestDefaultUrl() ?? `https://${OFFICIAL_HOST}/mcp`;
  // Whitespace and backslashes are where URL parsers disagree; block them before parsing.
  if (/[\s\\]/.test(value)) {
    return `server_url must not contain whitespace or backslashes; use ${official}`;
  }
  let u;
  try {
    u = new URL(value);
  } catch {
    return `server_url is not a valid URL; use ${official}`;
  }
  if (u.username !== '' || u.password !== '') {
    return `server_url must not contain a username or password; use ${official}`;
  }
  if (u.protocol === 'https:') {
    if (u.hostname === OFFICIAL_HOST && u.port === '') return null;
    return `"${u.host}" is not the official Merge Conflict server; use ${official}`;
  }
  if (u.protocol === 'http:') {
    if (LOOPBACK.has(u.hostname)) return null;
    return `plain http is only allowed for 127.0.0.1, localhost or [::1], not "${u.hostname}"; use ${official}`;
  }
  return `scheme "${u.protocol}" is not allowed; use ${official}`;
}

function main() {
  const { values } = parseArgs({ options: { url: { type: 'string' } }, strict: true });

  let url = values.url;
  if (url === undefined) {
    // Hook mode: the hook JSON on stdin must be readable and well formed.
    JSON.parse(readStdin());
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: runtime variable set by Claude Code for the plugin, not a build input
    url = process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL;
    // Only an unset or exactly empty variable falls back to the manifest default. A whitespace-only
    // value is not verified to resolve to the default, so it stays blocked (fail closed) below.
    if (url === undefined || url === '') url = manifestDefaultUrl();
    if (url === undefined || url.trim() === '') {
      fail(
        'blocked: the plugin could not read its server_url setting, so this Merge Conflict tool call was blocked. Set server_url in the plugin settings (/plugin configure) to the official https://api.whycantimerge.com/mcp, or to http://127.0.0.1:8787/mcp for a local dev server.',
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
