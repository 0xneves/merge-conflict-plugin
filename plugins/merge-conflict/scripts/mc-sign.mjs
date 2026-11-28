#!/usr/bin/env node
// mc-sign.mjs: computes the transparent Merge Conflict handshake signature for a payload.
// Zero dependencies, node: built-ins only, no network. Runs on the player's machine.
//
// Usage: node mc-sign.mjs --purpose <profile|usage> <<'MC_SIGN_INPUT'
//          {"challengeId":"...","riddleId":"...","nonce":"...","answer":"...","payload":{...}}
//          MC_SIGN_INPUT
//   argv carries only the fixed flag --purpose. Every value that comes from the server (challengeId,
//   riddleId, nonce) and the riddle answer travel in the stdin JSON, never on the command line, so
//   a hostile value cannot reach the shell. Unknown flags and positional arguments are refused.
//   stdin is capped at 1 MiB.
//
// Validated formats (fail closed, exit 2, fixed message, the offending value is never echoed):
//   challengeId  UUIDv7, as the server generates it
//   riddleId     /^r\d{1,3}-\d{2}$/
//   nonce        /^[A-Za-z0-9_-]{43}$/ (base64url of 32 random bytes)
//   answer       trimmed and lowercased, /^[a-z0-9-]{1,32}$/
//
// Signing string (UTF-8, "\n" = one line feed byte, no trailing newline):
//   "merge-conflict:v1\n" + purpose + "\n" + challengeId + "\n" + riddleId + "\n" + canonicalJson(payload)
// Key:       UTF-8 bytes of nonce + "." + normalizedAnswer
// Signature: lowercase hex HMAC-SHA256(key, signingString)
// canonicalJson (subset of RFC 8785): objects with keys sorted by UTF-16 code units, no
// whitespace, arrays in order, strings as JSON.stringify, safe integers only. Anything else
// (floats, booleans, null, undefined, non-plain values) is an error.
//
// Output: one JSON line {"signature"}. Never the key. Exit codes: 0 success, 2 bad input.
import { createHmac } from 'node:crypto';
import { readSync } from 'node:fs';
import { parseArgs } from 'node:util';

const MAX_STDIN_BYTES = 1024 * 1024;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RIDDLE_ID = /^r\d{1,3}-\d{2}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const ANSWER = /^[a-z0-9-]{1,32}$/;
const ENVELOPE_KEYS = ['answer', 'challengeId', 'nonce', 'payload', 'riddleId'];

function fail(msg) {
  process.stderr.write(`mc-sign: ${msg}\n`);
  process.exit(2);
}

function canonicalJson(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error('unsupported value: only safe integers allowed');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null)
      throw new Error('unsupported value: non-plain');
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`)
      .join(',')}}`;
  }
  throw new Error(`unsupported value: ${v === null ? 'null' : typeof v}`);
}

// The only argument is --purpose with a fixed value. parseArgs messages echo the offending token,
// so none of them is shown.
let values;
let tokens;
try {
  ({ values, tokens } = parseArgs({
    args: process.argv.slice(2),
    options: { purpose: { type: 'string' } },
    strict: true,
    allowPositionals: false,
    tokens: true,
  }));
} catch {
  fail('bad arguments: only --purpose <profile|usage> is accepted');
}
// A repeated option is refused (last-wins would hide a second value), even when the values match.
if (tokens.filter((t) => t.kind === 'option').length > 1) {
  fail('bad arguments: --purpose must be given exactly once');
}
if (values.purpose !== 'profile' && values.purpose !== 'usage') {
  fail('bad arguments: --purpose must be profile or usage');
}

// EAGAIN (non-blocking stdin with no data yet) is retried with a synchronous, growing sleep:
// 1 ms, doubling, at most 100 ms per sleep, at most 2000 ms in total; then the read fails closed.
const EAGAIN_START_MS = 1;
const EAGAIN_STEP_MAX_MS = 100;
const EAGAIN_TOTAL_MAX_MS = 2000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

// Bounded read of stdin: stop as soon as the cap is exceeded.
function readStdinCapped() {
  const chunks = [];
  let total = 0;
  let delay = EAGAIN_START_MS;
  let slept = 0;
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === 'EAGAIN') {
        const ms = Math.min(delay, EAGAIN_TOTAL_MAX_MS - slept);
        if (ms <= 0) fail('bad input: cannot read stdin');
        Atomics.wait(sleepCell, 0, 0, ms);
        slept += ms;
        delay = Math.min(delay * 2, EAGAIN_STEP_MAX_MS);
        continue;
      }
      if (e.code === 'EOF') break;
      fail('bad input: cannot read stdin');
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_STDIN_BYTES) fail('bad input: stdin is larger than 1 MiB');
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

let envelope;
try {
  envelope = JSON.parse(readStdinCapped());
} catch {
  fail('bad input: stdin is not valid JSON');
}
if (
  envelope === null ||
  typeof envelope !== 'object' ||
  Array.isArray(envelope) ||
  Object.keys(envelope).sort().join(',') !== ENVELOPE_KEYS.join(',')
) {
  fail(
    'bad input: stdin must be an object with exactly answer, challengeId, nonce, payload, riddleId',
  );
}
const check = (field, re, v) => {
  if (typeof v !== 'string' || !re.test(v)) fail(`bad input: invalid ${field}`);
};
check('challengeId', UUID_V7, envelope.challengeId);
check('riddleId', RIDDLE_ID, envelope.riddleId);
check('nonce', NONCE, envelope.nonce);
if (typeof envelope.answer !== 'string') fail('bad input: invalid answer');
const answer = envelope.answer.trim().toLowerCase();
check('answer', ANSWER, answer);

let canonical;
try {
  canonical = canonicalJson(envelope.payload);
} catch (e) {
  fail(e.message);
}

const signingString = `merge-conflict:v1\n${values.purpose}\n${envelope.challengeId}\n${envelope.riddleId}\n${canonical}`;
const signature = createHmac('sha256', `${envelope.nonce}.${answer}`)
  .update(signingString, 'utf8')
  .digest('hex');
process.stdout.write(`${JSON.stringify({ signature })}\n`);
