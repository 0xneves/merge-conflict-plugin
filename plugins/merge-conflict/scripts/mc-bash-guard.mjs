#!/usr/bin/env node
// mc-bash-guard.mjs: Claude Code PreToolUse hook on the Bash tool (security item S1, CWE-78/74).
// Zero dependencies, node: built-ins only, no network. Self-contained on purpose: an import that
// fails would exit 1 before any check, and Claude Code lets a call proceed on any exit but 2.
//
// The profile and usage skills run `node ${CLAUDE_PLUGIN_ROOT}/scripts/mc-sign.mjs ...` (not
// pre-approved: Claude Code asks the player first) and feed server values to it in a quoted
// here-document; this guard is the deterministic layer behind that prompt, so a choice of "don't
// ask again" cannot let an altered command through. A value holding a raw newline could end
// the here-document early and run the next line. This guard lets a command that concerns the
// plugin's mc-sign through ONLY in its exact template and blocks every other form.
//
// Exact template (byte-exact, case-sensitive; at most one trailing LF; exactly 3 lines):
//   node <CLAUDE_PLUGIN_ROOT>/scripts/mc-sign.mjs --purpose <profile|usage> <<'MC_SIGN_INPUT'
//   <one JSON line: printable ASCII, passes the same field rules as mc-sign.mjs>
//   MC_SIGN_INPUT
// The field rules below mirror mc-sign.mjs (a parity test runs one vector set through both).
//
// Decision: exit 2 with ONE fixed sentence on stderr = block; exit 0 with no output = no opinion.
// Anything unexpected on an input that may mention mc-sign blocks (fail closed). There are two
// fixed sentences: one for a command that was analysed and is not the exact template, one for a
// command the guard could not check (size cap, unreadable input, internal error). The message
// never echoes the command or any value.
//
// Detection (a command "concerns mc-sign" when either test hits; then the exact template is
// required, unless it is a developer command, see below):
//   1. shell-normalised search: the command is reduced the way a shell word is (backslash-newline
//      removed, `$'...'` decoded incl. ANSI-C escapes \n \xHH \NNN \uHHHH, `$"..."` and quotes
//      removed, backslashes removed) and lower-cased; `mc-sign` is searched in the raw and in the
//      normalised text. One linear pass, no recursion, nothing can throw on odd input.
//   2. expansion words: a word (split on blanks and ; | & < > ( )) that holds a glob, parameter,
//      command, brace or tilde expansion character (* ? [ ] { } $ ` ~) and whose literal parts
//      fit the name `mc-sign` (for example mc-s*, m?-s?gn, *sign*; not .sig. or .mjs) or that
//      holds the plugin root or its realpath could form an mc-sign path the text never spells;
//      it also requires the template. Plain globs such as scripts/* or test/*.mjs pass.
// Developer exemption (a mentioning command that is not the plugin's mc-sign): only when ALL hold:
// single line (no LF, CR or `<<`); no expansion characters, `..`, `/./` or `//`; the command holds
// neither the root nor CLAUDE_PLUGIN_ROOT; no cd/pushd; the cwd is absolute and outside the root
// both as a string and by realpath; and no word of the command resolves, from the cwd and through
// symlinks, to a path inside the root's realpath. Anything else must be the exact template.
// Known limit: wrappers that change directory by other means (git -C, make -C, env -C) are not
// resolved; they do not match the skills' allow rule text either.
//
// Why the Bash hook entry in hooks.json keeps no onFailure: availability. The hook runs `node`
// from Claude Code's own PATH while the Bash tool resolves `node` from the shell's PATH; the two
// can differ (for example an nvm node only in the shell), so "node cannot start for the hook" does
// not mean "mc-sign cannot run", and blocking every Bash call on a hook failure would make Bash
// unusable. With no pre-approval of mc-sign, a guard that fails to run leaves the signing command
// to the permission prompt.
import { readSync, realpathSync, writeSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const MAX_STDIN_BYTES = 1024 * 1024;
const NEEDLE = 'mc-sign';
const BLOCK_MESSAGE =
  'Merge Conflict plugin: blocked a signing command that is not the exact mc-sign template; nothing was signed, stop and tell the player.\n';
const CHECK_MESSAGE =
  'Merge Conflict plugin: could not check this command, so it was blocked; nothing was signed, stop and tell the player.\n';
const MAX_WORDS = 256;
const MAX_WORD_LENGTH = 1024;
const WORD_SPLIT = /[\s;|&<>()=]+/;
const EXPANSION_CHARS = /[$`*?[\]{}~]/;
const EXPANSION_RUN = /[$`*?[\]{}~]+/;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RIDDLE_ID = /^r\d{1,3}-\d{2}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const ANSWER = /^[a-z0-9-]{1,32}$/;
const ENVELOPE_KEYS = ['answer', 'challengeId', 'nonce', 'payload', 'riddleId'];
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const SAFE_ROOT = /^\/[A-Za-z0-9._@+/-]+$/;

// Same rules as canonicalJson in mc-sign.mjs; only the accept/reject outcome matters here.
function canonicalOk(v) {
  if (typeof v === 'string') return true;
  if (typeof v === 'number') return Number.isSafeInteger(v);
  if (Array.isArray(v)) return v.every(canonicalOk);
  if (v !== null && typeof v === 'object') {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    return Object.keys(v).every((k) => canonicalOk(v[k]));
  }
  return false;
}

function envelopeOk(line) {
  if (!PRINTABLE_ASCII.test(line)) return false;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return false;
  }
  if (
    e === null ||
    typeof e !== 'object' ||
    Array.isArray(e) ||
    Object.keys(e).sort().join(',') !== ENVELOPE_KEYS.join(',')
  )
    return false;
  const ok = (re, v) => typeof v === 'string' && re.test(v);
  if (!ok(UUID_V7, e.challengeId) || !ok(RIDDLE_ID, e.riddleId) || !ok(NONCE, e.nonce))
    return false;
  if (typeof e.answer !== 'string') return false;
  if (!ANSWER.test(e.answer.trim().toLowerCase())) return false;
  return canonicalOk(e.payload);
}

function templateOk(command, root) {
  if (!SAFE_ROOT.test(root)) return false;
  const body = command.endsWith('\n') ? command.slice(0, -1) : command;
  const lines = body.split('\n');
  if (lines.length !== 3) return false;
  const head = `node ${root}/scripts/mc-sign.mjs --purpose `;
  const tail = " <<'MC_SIGN_INPUT'";
  const l1 = lines[0];
  if (l1 !== `${head}profile${tail}` && l1 !== `${head}usage${tail}`) return false;
  if (lines[2] !== 'MC_SIGN_INPUT') return false;
  return envelopeOk(lines[1]);
}

const norm = (p) => p.toLowerCase().replace(/\/+$/, '');

const ANSI_SIMPLE = {
  a: 7,
  b: 8,
  e: 27,
  E: 27,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '\\': 92,
  "'": 39,
  '"': 34,
  '?': 63,
};

// Appends the character for a code point; invalid code points add nothing.
function fromCode(cp) {
  return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
}

// Reads up to `max` digits of `re` from s at i. Returns [value, nextIndex] or null.
function readDigits(s, i, re, max, radix) {
  let j = i;
  while (j < s.length && j - i < max && re.test(s[j])) j++;
  return j === i ? null : [Number.parseInt(s.slice(i, j), radix), j];
}

// One linear pass that reduces a command to what a shell word would hold, case kept: removes
// backslash-newline, decodes $'...' (ANSI-C), drops $"..." markers, quotes and backslashes.
function shellNormalise(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      if (s[i + 1] === '\n') i += 2;
      else if (s[i + 1] === '\r' && s[i + 2] === '\n') i += 3;
      else i += 1;
    } else if (ch === '$' && s[i + 1] === "'") {
      i += 2;
      let cut = false; // bash ends the string at an encoded NUL
      while (i < s.length && s[i] !== "'") {
        let piece = s[i];
        i += 1;
        if (piece === '\\' && i < s.length) {
          const e = s[i];
          i += 1;
          let hit = null;
          if (e in ANSI_SIMPLE) piece = String.fromCharCode(ANSI_SIMPLE[e]);
          else if (/[0-7]/.test(e)) {
            hit = readDigits(s, i - 1, /[0-7]/, 3, 8);
            piece = fromCode(hit[0]);
            if (hit[0] === 0) cut = true;
          } else if (e === 'x' || e === 'u' || e === 'U') {
            hit = readDigits(s, i, /[0-9a-fA-F]/, e === 'x' ? 2 : e === 'u' ? 4 : 8, 16);
            piece = hit ? fromCode(hit[0]) : e;
            if (hit && hit[0] === 0) cut = true;
          } else if (e === 'c') {
            piece = '';
            i += 1;
          } else piece = e;
          if (hit) i = hit[1];
        }
        if (!cut) out += piece;
      }
      i += 1;
    } else if (ch === '$' && s[i + 1] === '"') i += 1;
    else if (ch === "'" || ch === '"') i += 1;
    else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const wordsOf = (text) =>
  text
    .split(WORD_SPLIT)
    .filter((w) => w !== '')
    .slice(0, MAX_WORDS);

// True when a literal run (text between expansion constructs) of at least two characters agrees
// with the name `mc-sign` at some alignment over at least two characters: the characters that
// overlap the name must equal it, characters after the name are free (extension), characters
// before it must follow a `/`. So `mc-s`, `-sign`, `ign.mjs` match; `.sig.` (the dot sits where
// the name has `-`/`n`), `scripts/` and `.mjs` cannot be part of the name.
function runFitsName(run) {
  const n = NEEDLE.length;
  for (let d = 1 - run.length; d < n; d++) {
    if (d < 0 && run[-d - 1] !== '/') continue;
    let overlap = 0;
    let ok = true;
    for (let j = Math.max(0, -d); j < run.length && j + d < n; j++) {
      if (run[j] !== NEEDLE[j + d]) {
        ok = false;
        break;
      }
      overlap++;
    }
    if (ok && overlap >= 2) return true;
  }
  return false;
}

// True when an expansion word could form the name: a literal run fits it, or the last path
// component, read as a glob (every expansion construct = any text, extension cut off), matches
// `mc-sign` and holds at least three literal characters (catches `m?c?-?s?i?g?n`).
function touchesName(w) {
  const runs = w.split(EXPANSION_RUN);
  if (runs.some((run) => run.length >= 2 && runFitsName(run))) return true;
  const stem = w.slice(w.lastIndexOf('/') + 1).split('.')[0];
  const parts = stem.split(EXPANSION_RUN);
  if (parts.join('').length < 3) return false;
  const glob = parts.map((p) => p.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('.*');
  return new RegExp(`^${glob}$`).test(NEEDLE);
}

// True when a word holds an expansion character and could form the name or the root (or its
// realpath, passed in `roots`).
function hasExpansionWord(texts, roots) {
  for (const text of texts) {
    for (const w of wordsOf(text)) {
      if (!EXPANSION_CHARS.test(w)) continue;
      if (touchesName(w) || roots.some((r) => w.includes(r))) return true;
    }
  }
  return false;
}

// realpath of p, or of its nearest existing ancestor plus the missing tail. Never throws.
function realOrAncestor(p) {
  let cur = p;
  let rest = '';
  for (let n = 0; n < 64; n++) {
    try {
      const real = realpathSync(cur);
      return rest === '' ? real : join(real, rest);
    } catch {
      // keep climbing
    }
    const parent = dirname(cur);
    if (parent === cur) return p;
    rest = rest === '' ? basename(cur) : join(basename(cur), rest);
    cur = parent;
  }
  return p;
}

const inside = (p, r) => p === r || p.startsWith(`${r}/`);

// A mentioning command is a developer command (not the plugin's mc-sign) only when every
// condition holds; otherwise it must be the exact template.
function isDeveloperCommand(command, M, N, N0, cwd, root) {
  if (typeof root !== 'string' || !root.startsWith('/')) return false;
  if (/[\n\r]/.test(command) || command.includes('<<')) return false;
  if (/\/\.(\/|$)|\/\/|\.\./.test(root)) return false;
  const r = norm(root);
  if (r === '') return false;
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return false;
  if (/\/\.(\/|$)|\/\/|\.\./.test(cwd)) return false;
  const c = norm(cwd);
  if (c === r || c.startsWith(`${r}/`)) return false;
  for (const t of [M, N]) {
    if (t.includes(r) || t.includes('claude_plugin_root')) return false;
    if (EXPANSION_CHARS.test(t) || t.includes('..') || t.includes('/./') || t.includes('//'))
      return false;
  }
  const realRoot = realOrAncestor(root).toLowerCase();
  if (inside(realOrAncestor(cwd).toLowerCase(), realRoot)) return false;
  for (const w of wordsOf(N0)) {
    if (w.length > MAX_WORD_LENGTH) return false;
    if (w === 'cd' || w === 'pushd' || w === 'popd') return false;
    if (w.startsWith('-')) continue;
    if (inside(realOrAncestor(resolve(cwd, w)).toLowerCase(), realRoot)) return false;
  }
  return true;
}

// Reads fd 0 up to the cap plus one byte (to detect overflow). Returns null on overflow.
function readStdin() {
  const sleepCell = new Int32Array(new SharedArrayBuffer(4));
  const chunks = [];
  let total = 0;
  let delay = 1;
  let slept = 0;
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === 'EAGAIN') {
        const ms = Math.min(delay, 2000 - slept);
        if (ms <= 0) throw e;
        Atomics.wait(sleepCell, 0, 0, ms);
        slept += ms;
        delay = Math.min(delay * 2, 100);
        continue;
      }
      if (e.code === 'EOF') break;
      throw e;
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_STDIN_BYTES) return null;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Returns null = no opinion, otherwise the fixed block sentence.
function decide() {
  const raw = readStdin();
  if (raw === null) return CHECK_MESSAGE;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return raw.toLowerCase().includes(NEEDLE) ? CHECK_MESSAGE : null;
  }
  const command =
    input !== null && typeof input === 'object' ? input.tool_input?.command : undefined;
  if (typeof command !== 'string') return raw.toLowerCase().includes(NEEDLE) ? CHECK_MESSAGE : null;
  const M = command.toLowerCase();
  const N0 = shellNormalise(command);
  const N = N0.toLowerCase();
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: runtime variable set by Claude Code for the plugin, not a build input
  const root = process.env.CLAUDE_PLUGIN_ROOT;
  const r = typeof root === 'string' ? norm(root) : '';
  const mentions = M.includes(NEEDLE) || N.includes(NEEDLE);
  const roots =
    typeof root === 'string' && r !== ''
      ? [...new Set([r, norm(realOrAncestor(root))])].filter((x) => x !== '')
      : [];
  const expands = hasExpansionWord([M, N], roots);
  if (!mentions && !expands) return null;
  if (mentions && !expands && isDeveloperCommand(command, M, N, N0, input.cwd, root)) return null;
  return templateOk(command, typeof root === 'string' ? root : '') ? null : BLOCK_MESSAGE;
}

let verdict = CHECK_MESSAGE;
try {
  verdict = decide();
} catch {
  verdict = CHECK_MESSAGE;
}
if (verdict !== null) {
  try {
    writeSync(2, verdict);
  } catch {
    // the exit code alone still blocks
  }
  process.exit(2);
}
process.exit(0);
