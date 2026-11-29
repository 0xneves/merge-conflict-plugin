#!/usr/bin/env node
// mc-usage.mjs: sums the player's Claude Code token usage of the last 24 hours from local
// transcripts, in 10-minute buckets, and prints ONLY counts, in the submit_usage payload shape.
// Zero dependencies, node: built-ins only, no network. Output (one JSON object on stdout, never
// any path, project, model, id or text):
//   { payload: { schemaVersion: 2, entries: [{ at, inputTokens, outputTokens, cacheCreationTokens,
//     cacheReadTokens, assistantMessages }] }, summary: { filesScanned, filesSkippedByMtime,
//     parseErrors, unreadableFiles, oversizedFiles, symlinksSkipped, windowStart, windowEnd,
//     totals: { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens,
//     assistantMessages }, durationMs } }
//   `at` is the timestamp of the LATEST kept message in the UTC 10-minute bucket, as an ISO-8601
//   string with milliseconds and Z (so it is always inside the server's window, even for the oldest
//   bucket); entries are sorted ascending. A 24 h window touches at most 145 buckets, under the
//   server's 200-entry cap (which keeps the largest payload under the 64 KiB /mcp body limit).
//
// Usage: node mc-usage.mjs [--root <dir>] [--now <ISO>]
//   --root  defaults to $CLAUDE_CONFIG_DIR or ~/.claude; empty or blank is rejected (exit 2)
//   --now   defaults to the current time (must parse as a date)
// Exit codes: 0 success (unreadable data is counted, never fatal); 2 bad arguments.
//
// Method (decision D4-7; mirrors tools/usage-study/measure.mjs; CTO decision 2026-11-27: a report
// credits only the rolling 24 h before it):
//   - Walks <root>/projects/**/*.jsonl by hand, including <session>/subagents/** (subagent usage
//     lives only there). Symlinks are not followed. Missing root or projects/ gives empty entries.
//   - Files whose mtime is before now minus 24 h are skipped.
//   - Reads each file through an O_NOFOLLOW descriptor in chunks, line by line (caps below); keeps type == "assistant" records with an object at message.usage.
//   - De-duplicates globally across all files by message.id + requestId (message.id alone when
//     requestId is missing). Fallbacks: no message.id -> requestId alone; neither -> the line is
//     its own reply. The line with the largest usage.output_tokens wins; a tie keeps the first seen.
//   - Keeps a reply only when its own top-level timestamp t is in the window: now - 24 h < t <= now
//     (the same half-open rule as the server: a reply exactly 24 h old is out, one at now is in).
//     Kept replies are summed per UTC 10-minute bucket of t; the bucket's `at` is the largest t in it.
//   - Missing/non-numeric token fields count as 0. A number that is not a safe non-negative
//     integer also counts 0 and is counted in parseErrors.
// Differences from measure.mjs: 10-minute UTC buckets instead of local days; model "<synthetic>"
//   skipped; type == "assistant" required; mtime window; rolling 24 h window. Records with a
//   missing/invalid timestamp, or one outside the window, are dropped and counted nowhere.
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const DAY_MS = 86400000;
const BUCKET_MS = 600000;
// Bounds (audit R10, S7). Transcripts are read in fixed-size chunks through one descriptor, so
// the caps only limit how much is read. Real Claude Code transcripts reach tens of MB (a very long
// session a few hundred MB); each cap below is a generous multiple of that, so an honest player is
// never undercounted, yet memory and time stay bounded when the data is hostile. An oversized
// file is skipped unread and shown as oversizedFiles. When a cap that spans files is hit, the scan
// stops reading further files and reports what it read (the run never fails); a fixed text line
// on stderr says so (no paths, no content), and the output shape is unchanged (the server rejects
// unknown fields).
//  - maxTranscriptBytes 1 GiB per transcript (unchanged from before this slice).
//  - maxTotalBytes 8 GiB across all transcripts in one run: about 16x a heavy real machine
//    (507 MB over 80 files). A file that would not fit in what is left is not opened.
//  - maxFiles 10000 transcripts read per run: about 125x the real count (80). Files skipped by
//    mtime are not read and do not count.
//  - maxLineBytes 16 MiB per line: real lines (a tool result, an inlined image) reach a few MB. A
//    longer line is dropped as it streams (its bytes are discarded up to the next newline, never
//    buffered whole) and counted in parseErrors. A 50 MB single line took 292 MB RSS with readline.
//  - chunkBytes 64 KiB read size.
//  - maxDedupeKeys 1,000,000 distinct messages in the dedupe map (about 230 MiB; measured at
//    210-235 MiB per million lines): about 6x a heavy real machine (507 MB over 80 files is well
//    under 200,000 messages). Once the map is full, a message whose key is already kept is still
//    de-duplicated normally (the larger output wins), but a message with a new key is not counted
//    (the notice says so). So the cap can only undercount, never count a duplicate twice.
// The first four are the same values as mc-profile-scan.mjs. LIMITS is exported only so the tests can patch it after
// importing the module; a player cannot reach it (no flag, no environment variable).
export const LIMITS = {
  maxTranscriptBytes: 1024 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxFiles: 10000,
  maxLineBytes: 16 * 1024 * 1024,
  chunkBytes: 64 * 1024,
  maxDedupeKeys: 1000000,
};
// A swapped-in symlink must not be followed (S6, CWE-367): the lstat check in scanFile is the
// first line of defence, and the open itself refuses a symlink with O_NOFOLLOW (ELOOP), closing
// the gap between the check and the read. O_NONBLOCK keeps the open of a swapped-in FIFO from
// blocking forever; it has no effect on a regular file. Both constants are undefined on Windows,
// where the lstat check alone applies (`?? 0`).
const OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const NOTICES = {
  lines: 'mc-usage: over-long lines were skipped\n',
  files: 'mc-usage: file-count cap reached, later files were not read\n',
  bytes: 'mc-usage: total-bytes cap reached, later files were not read\n',
  dedupe: 'mc-usage: dedupe-entry cap reached, later distinct messages were not counted\n',
};
const noticed = new Set();
// One fixed-text stderr line per kind per run. Never a path, never content.
function notice(kind) {
  if (noticed.has(kind)) return;
  noticed.add(kind);
  process.stderr.write(NOTICES[kind]);
}

// Open a file for reading without following a symlink and check the descriptor, not the path:
// returns {fd, size} for a regular file (size from fstat), {skip: 'symlink'} when the open was
// refused as a symlink, {skip: 'notfile'} for a directory, FIFO, device, etc. The caller must
// closeSync(fd). Other errors (ENOENT, EACCES) are thrown.
// (No block comments in this file: the static test's comment stripper would mis-pair them with
// the glob text in the header.)
export function openRegular(file) {
  let fd;
  try {
    fd = openSync(file, OPEN_FLAGS);
  } catch (e) {
    if (e?.code === 'ELOOP' || e?.code === 'EMLINK') return { skip: 'symlink' };
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (st.isFile()) return { fd, size: st.size };
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  closeSync(fd);
  return { skip: 'notfile' };
}
// Real layout: projects/<project>/<session>.jsonl (depth 1 below projects/) and
// projects/<project>/<session>/subagents/<agent>.jsonl (depth 3). 6 leaves room for nested
// subagent folders while stopping a deep or cyclic tree.
const MAX_DEPTH = 6;
const started = Date.now();

function fail(msg) {
  process.stderr.write(`mc-usage: ${msg}\n`);
  process.exit(2);
}

// Never echo what the player typed (D4): parseArgs's own message names the unknown option.
function parseCli() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        root: { type: 'string' },
        now: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    fail('invalid arguments; usage: mc-usage.mjs [--root <dir>] [--now <ISO>]');
  }
  const nowMs = values.now === undefined ? Date.now() : Date.parse(values.now);
  if (!Number.isFinite(nowMs)) fail('--now must be a valid date');
  if (values.root !== undefined && values.root.trim() === '') fail('--root must not be empty');
  // An empty value never counts as set (|| not ??), so an empty CLAUDE_CONFIG_DIR falls to ~/.claude.
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: runtime variable set by Claude Code for the plugin, not a build input
  const root = values.root || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return { root, nowMs };
}

// Per-run state, (re)initialised by collect().
let windowStartMs; // exclusive
let windowEndMs; // inclusive (now)
let stats;
let kept; // dedupe key -> { bucket, t, i, o, w, r }
let noIdSeq;
let budget; // { bytes, files, stop }

// A token count must be a safe non-negative integer: the server rejects the whole report for any
// other number. A number that is not one (a fraction, a negative, 2^53 or more, 1e999) counts 0 and
// is counted in parseErrors; a missing or non-number field is a plain 0.
function num(v) {
  if (typeof v !== 'number') return 0;
  if (Number.isSafeInteger(v) && v >= 0) return v;
  stats.parseErrors++;
  return 0;
}
// Day totals are clamped at the largest safe integer (counted in parseErrors) so a sum can never
// leave the range the server accepts.
function add(a, b) {
  const s = a + b;
  if (Number.isSafeInteger(s)) return s;
  stats.parseErrors++;
  return Number.MAX_SAFE_INTEGER;
}
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

function handle(o) {
  if (!o || typeof o !== 'object' || o.type !== 'assistant') return;
  const m = o.message;
  if (!m || typeof m !== 'object') return;
  const u = m.usage;
  if (!u || typeof u !== 'object' || Array.isArray(u)) return;
  if (m.model === '<synthetic>') return;
  if (typeof o.timestamp !== 'string') return;
  const t = Date.parse(o.timestamp);
  if (!Number.isFinite(t)) return;
  if (!(t > windowStartMs && t <= windowEndMs)) return;
  const e = {
    bucket: Math.floor(t / BUCKET_MS) * BUCKET_MS,
    t,
    i: num(u.input_tokens),
    o: num(u.output_tokens),
    w: num(u.cache_creation_input_tokens),
    r: num(u.cache_read_input_tokens),
  };
  const id = str(m.id);
  const rid = str(o.requestId);
  let key;
  if (id) key = rid ? `m:${id}|r:${rid}` : `m:${id}`;
  else if (rid) key = `r:${rid}`;
  else key = `n:${noIdSeq++}`;
  const prev = kept.get(key);
  if (!prev) {
    // Full map: a new message is not counted (never a duplicate counted twice).
    if (kept.size >= LIMITS.maxDedupeKeys) {
      notice('dedupe');
      return;
    }
    kept.set(key, e);
  } else if (e.o > prev.o) kept.set(key, e);
}

async function scanFile(file) {
  let o;
  try {
    const st = await lstat(file);
    if (!st.isFile()) {
      if (st.isSymbolicLink()) stats.symlinksSkipped++;
      return;
    }
    if (st.mtimeMs < windowStartMs) {
      stats.filesSkippedByMtime++;
      return;
    }
    if (st.size > LIMITS.maxTranscriptBytes) {
      stats.oversizedFiles++;
      return;
    }
    if (budget.files >= LIMITS.maxFiles) {
      budget.stop = true;
      notice('files');
      return;
    }
    o = openRegular(file);
  } catch {
    stats.unreadableFiles++;
    return;
  }
  if (o.skip) {
    // a path that was a regular file at the lstat and is not one now (swapped in)
    stats.symlinksSkipped++;
    return;
  }
  const { fd, size } = o;
  try {
    // The descriptor's size is the truth: the file may have changed since the lstat.
    if (size > LIMITS.maxTranscriptBytes) {
      stats.oversizedFiles++;
      return;
    }
    if (budget.bytes + size > LIMITS.maxTotalBytes) {
      budget.stop = true;
      notice('bytes');
      return;
    }
    budget.files++;
    stats.filesScanned++;
    readLines(fd);
  } catch {
    stats.unreadableFiles++;
  } finally {
    closeSync(fd);
  }
}

// Stream a descriptor in LIMITS.chunkBytes reads, split on the newline byte, and feed each line to
// handle(). A line past LIMITS.maxLineBytes is never held whole: what was gathered is dropped and
// the rest is discarded until the next newline. Stops at the per-file or total cap even if the
// file grows while it is read (a partial last line is dropped).
function readLines(fd) {
  const limit = Math.min(LIMITS.maxTranscriptBytes, LIMITS.maxTotalBytes - budget.bytes);
  const buf = Buffer.allocUnsafe(LIMITS.chunkBytes);
  let parts = [];
  let partLen = 0;
  let skipping = false;
  let fileBytes = 0;
  const onLine = (line) => {
    if (line.trim() === '') return;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      stats.parseErrors++;
      return;
    }
    handle(o);
  };
  const endLine = () => {
    if (!skipping && partLen > 0) onLine(Buffer.concat(parts, partLen).toString('utf8'));
    parts = [];
    partLen = 0;
    skipping = false;
  };
  for (;;) {
    const want = Math.min(buf.length, limit - fileBytes);
    if (want <= 0) {
      if (limit < LIMITS.maxTranscriptBytes) budget.stop = true;
      return;
    }
    const n = readSync(fd, buf, 0, want, null);
    if (n === 0) {
      endLine();
      return;
    }
    fileBytes += n;
    budget.bytes += n;
    let start = 0;
    while (start < n) {
      const nl = buf.subarray(0, n).indexOf(10, start);
      const end = nl === -1 ? n : nl;
      if (!skipping) {
        if (partLen + (end - start) > LIMITS.maxLineBytes) {
          skipping = true;
          parts = [];
          partLen = 0;
          stats.parseErrors++;
          notice('lines');
        } else if (end > start) {
          parts.push(Buffer.from(buf.subarray(start, end)));
          partLen += end - start;
        }
      }
      if (nl === -1) break;
      endLine();
      start = nl + 1;
    }
  }
}

// depth 0 = projects/ itself; directories deeper than MAX_DEPTH are not entered.
async function walk(dir, depth) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== 'ENOENT') stats.unreadableFiles++;
    return;
  }
  for (const ent of entries) {
    if (budget.stop) return;
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink()) stats.symlinksSkipped++;
    else if (ent.isDirectory()) {
      if (depth < MAX_DEPTH) await walk(p, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) await scanFile(p);
  }
}

// Scan <root>/projects for the 24 h window ending at nowMs; returns the output object.
export async function collect(root, nowMs) {
  windowStartMs = nowMs - DAY_MS;
  windowEndMs = nowMs;
  stats = {
    filesScanned: 0,
    filesSkippedByMtime: 0,
    parseErrors: 0,
    unreadableFiles: 0,
    oversizedFiles: 0,
    symlinksSkipped: 0,
  };
  kept = new Map();
  noIdSeq = 0;
  budget = { bytes: 0, files: 0, stop: false };
  noticed.clear();

  // projects/ itself must be a real directory: a symlink there is not followed.
  const projectsDir = join(root, 'projects');
  const projectsSt = await lstat(projectsDir).catch(() => null);
  if (projectsSt?.isSymbolicLink()) stats.symlinksSkipped++;
  else if (projectsSt) await walk(projectsDir, 0);

  const byBucket = new Map();
  const latest = new Map(); // bucket start -> largest message timestamp in it
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    assistantMessages: 0,
  };
  for (const e of kept.values()) {
    let d = byBucket.get(e.bucket);
    if (!d) {
      d = {
        at: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        assistantMessages: 0,
      };
      byBucket.set(e.bucket, d);
    }
    if (e.t > (latest.get(e.bucket) ?? -Infinity)) {
      latest.set(e.bucket, e.t);
      d.at = new Date(e.t).toISOString();
    }
    d.inputTokens = add(d.inputTokens, e.i);
    d.outputTokens = add(d.outputTokens, e.o);
    d.cacheCreationTokens = add(d.cacheCreationTokens, e.w);
    d.cacheReadTokens = add(d.cacheReadTokens, e.r);
    d.assistantMessages++;
    // Totals clamp at the largest safe integer too, but only the entries count a parse error.
    const MAX = Number.MAX_SAFE_INTEGER;
    totals.inputTokens = Math.min(totals.inputTokens + e.i, MAX);
    totals.outputTokens = Math.min(totals.outputTokens + e.o, MAX);
    totals.cacheCreationTokens = Math.min(totals.cacheCreationTokens + e.w, MAX);
    totals.cacheReadTokens = Math.min(totals.cacheReadTokens + e.r, MAX);
    totals.assistantMessages++;
  }
  return {
    payload: {
      schemaVersion: 2,
      entries: [...byBucket.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d),
    },
    summary: {
      ...stats,
      windowStart: new Date(windowStartMs).toISOString(),
      windowEnd: new Date(windowEndMs).toISOString(),
      // totalTokens is the sum of the four token categories (not assistantMessages), clamped like them
      totals: {
        ...totals,
        totalTokens: Math.min(
          totals.inputTokens +
            totals.outputTokens +
            totals.cacheCreationTokens +
            totals.cacheReadTokens,
          Number.MAX_SAFE_INTEGER,
        ),
      },
      durationMs: Date.now() - started,
    },
  };
}

async function main() {
  const { root, nowMs } = parseCli();
  process.stdout.write(`${JSON.stringify(await collect(root, nowMs))}\n`);
}

// Run only as the entry script: tests import this module to patch LIMITS and call the helpers.
// Both sides go through realpath so a plugin root behind a symlink or given as a relative path
// still runs; a guard that wrongly skipped main() would make the plugin silently do nothing.
const ENTRY_FAIL = 'mc-usage: cannot resolve the script path, nothing was scanned\n';
function isEntry() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // argv[1] missing or unresolvable (for example `node -e`): fail loudly instead of a silent exit 0
    process.stderr.write(ENTRY_FAIL);
    process.exitCode = 1;
    return false;
  }
}
if (isEntry()) await main();
