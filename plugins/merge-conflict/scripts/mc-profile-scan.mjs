#!/usr/bin/env node
/**
 * mc-profile-scan.mjs: local fact sheet for the Merge Conflict profile questionnaire.
 *
 * Runs on the player's machine. Node >= 18, ESM, no dependencies, `node:` built-ins only,
 * no network. Prints exactly one JSON object on stdout.
 *
 * Usage: node mc-profile-scan.mjs [--root <dir>] [--claude-json <file>] [--now <ISO>]
 *                                 [--days 30] [--excerpts]
 *   root        default $CLAUDE_CONFIG_DIR or ~/.claude; empty or blank is rejected (exit 2)
 *   claude-json with --root: <root>/.claude.json. Without --root: $CLAUDE_CONFIG_DIR/.claude.json
 *               when that variable is set and the file exists, else ~/.claude.json
 *   now         default: current time. days: positive integer, default 30.
 * Exit 0 on success, 2 on bad arguments (message on stderr). Unreadable or malformed data never
 * fails the run: it is counted (parseErrors, unreadableFiles), never named. Files are opened with
 * O_NOFOLLOW and read through the descriptor with size caps (see LIMITS below).
 *
 * Output schema (schema 1):
 *   schema, generatedAt (ISO), windowDays, parseErrors, unreadableFiles, oversizedFiles,
 *   symlinksSkipped
 *   settings: { defaultMode: string|null, allowRules, denyRules, askRules, sandboxEnabled: bool,
 *               skipDangerousModePrompt: bool, hookEntries, hookEvents: {event: count},
 *               preToolUseHooks, statusLineCommand: bool, outputStyleSet: bool, themeSet: bool }
 *   extensions: { skills, agents, commands, plugins }
 *   claudeMd: { exists: bool, bytes }
 *   mcpServers: { count, names: string[] }            (names are the only free text)
 *   habits: { topLevelSessions, humanMessages, agentCalls, agentCallsPerSession|null,
 *             medianParallelSessions|null, interruptions, interruptsPer100|null,
 *             hourWindowRates: {a,b,c}|null, allDayHourlyAverage|null, nightShare|null,
 *             toolCalls, researchShare|null, reads, writes, planSessionShare|null,
 *             medianToolCallsBeforeFirstEdit|null }
 *   suggestions: { S1..S4, H1..H8 }  option id "a".."e", or "x" when not computable
 *   topSessions: [{ sessionId, humanMessages, lastActivity (ISO) }]
 *   excerpts (ONLY with --excerpts): [{ sessionId, messages: string[] }]
 *
 * Interpretations where the doc is silent:
 *  - topLevelSessions = top-level sessions with >= 1 human message in the window. agentCalls
 *    counts only those sessions; agentCallsPerSession = agentCalls / topLevelSessions. Streaming
 *    duplicates of a tool_use are de-duplicated by tool_use id.
 *  - A session id is the file name without ".jsonl"; names outside [0-9A-Za-z_-]{1,80} are skipped.
 *  - lastActivity = largest in-window record timestamp of the session. Records without a valid
 *    timestamp are ignored. "Most recent session" = largest lastActivity among ranked sessions.
 *  - Interruption markers are also human messages (they match the human-message definition).
 *  - Settings: only <root>/settings.json. A missing file means defaults; a malformed file makes
 *    S1-S3 "x". Hook entries = handler objects inside hook groups (a group without a handler list
 *    counts as 1). preToolUseHooks = entries under PreToolUse. statusLineCommand = statusLine
 *    has type "command" or a command. S1 a: also true when defaultMode is bypassPermissions or
 *    acceptEdits. S1 b: defaultMode "auto" or allow >= 10. S1 d: deny + ask > 0 or sandbox on.
 *  - S4 plugins = keys of `plugins` in plugins/installed_plugins.json (0 if absent); the other
 *    three counts are directory entries not starting with ".".
 *  - mcpServers = distinct names from the top level and every project entry of .claude.json.
 *  - H1 (questionnaire v2): a = 0 calls, b = mean under 3 per session, c = under 15, d = under 40,
 *    e = 40 or more.
 *  - H2: median (mean of the two middle values when even) of per-active-day maxima, days and
 *    hours in local time. a if median < 2, b if < 4, c if < 8, else d.
 *  - H3: a < 1, b 1 to 5 inclusive, c > 5.
 *  - H4: d when the night share (human messages at local hour 22-04) is 40% or more. Otherwise
 *    a=05-09, b=09-18, c=18-22 (local hour of each human message); rate = messages / window
 *    hours; allDayHourlyAverage = all human messages / 24; ties go to the first of a,b,c; "e" when
 *    peak < 1.5 * average. Rates and nightShare are rounded to 4 decimals in the output only.
 *  - H5-H8 use tool names only, from the same sessions as H1 (top-level files; subagent
 *    transcripts are not read). Tool calls are de-duplicated by tool_use id. H5: (Read, Grep,
 *    Glob, WebSearch, WebFetch) / all tool calls, b at 65% or more, x with no tool calls. H6: b
 *    when (Read, Grep, Glob) calls >= 6 * (Edit, Write, MultiEdit) calls, x with neither. H7:
 *    share of sessions with a tool call that have ExitPlanMode, b at 50% or more, x with none.
 *    H8: median over sessions with an edit of the tool calls before the first one, b at 15 or
 *    more, x with none.
 *  - Excerpt candidates: human messages whose text (string, or text items joined by newline) is
 *    non-empty after trim, not an interruption marker, not a command/shell wrapper. Of n
 *    candidates in file order take k = min(30, n) at indices floor(i * n / k), i = 0..k-1; each is
 *    trimmed and cut to 240 code points. Selected files are re-read for this (second pass).
 */
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FLAGS_WITH_VALUE = new Set(['--root', '--claude-json', '--now', '--days']);
const INTERRUPT_PREFIX = '[Request interrupted by user';
const WRAPPER = /^<(command-[a-z-]+|local-command-[a-z-]+|bash-[a-z-]+|system-reminder)>/;
const SESSION_FILE = /^([0-9A-Za-z_-]{1,80})\.jsonl$/;
const MAX_MESSAGES = 30;
const MAX_CHARS = 240;
// Bounds (audit R10, S7). Transcripts are read in fixed-size chunks, so the caps only limit how
// much is read. Every file is opened once and read through the descriptor (see openRegular).
// Measured on a heavy real machine (metadata only, projects/<project>/<id>.jsonl, the two levels
// this scan lists): 80 files, 507 MB in total, the largest file 31.5 MB. Each cap below is a
// generous multiple of that, so an honest player is never undercounted, yet memory and time stay
// bounded when the data is hostile. Oversized files are skipped unread and counted in
// oversizedFiles. When a cap that spans files is hit, the scan stops reading further files and
// reports what it read (the run never fails); a fixed text line on stderr says so (no paths, no
// content), and the output shape is unchanged. The newest files (by mtime) are read first, so a
// cut drops the oldest data.
//  - maxTranscriptBytes 1 GiB per transcript: about 30x the largest real file seen.
//  - maxJsonBytes 64 MiB per config JSON, read whole: a real ~/.claude.json is a few MB.
//  - maxTotalBytes 8 GiB across all transcripts in one run: about 16x the real total (507 MB). A
//    file that would not fit in what is left is not opened, and reading stops there.
//  - maxFiles 10000 transcripts per run: about 125x the real count (80).
//  - maxLineBytes 16 MiB per line: real lines (a tool result, an inlined image) reach a few MB. A
//    longer line is dropped as it streams (its bytes are discarded up to the next newline, never
//    buffered whole) and counted in parseErrors. This bounds memory: a 50 MB single line took
//    1.17 GiB with readline; here the buffer never exceeds this cap plus one chunk.
//  - maxCandidates 20000 excerpt candidates held per selected session (<= 6 sessions, one at a
//    time): about 200x a busy real session (a few hundred to ~2000 human messages), and about 10 MB
//    of memory at the cap (the uncapped list took 210-235 MiB per million lines). At the cap the
//    list is halved (every second entry dropped) and the keep stride doubles, so what remains is an
//    evenly spaced sample of the whole session; one stderr notice is printed. Below the cap the
//    list is exactly what it was before the cap existed.
//  - chunkBytes 64 KiB read size.
// LIMITS is exported only so the tests can patch it after importing the module; a player cannot
// reach it (no flag, no environment variable). mc-usage.mjs applies the same approach.
export const LIMITS = {
  maxTranscriptBytes: 1024 * 1024 * 1024,
  maxJsonBytes: 64 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxFiles: 10000,
  maxLineBytes: 16 * 1024 * 1024,
  maxCandidates: 20000,
  chunkBytes: 64 * 1024,
};
// A swapped-in symlink must not be followed (S6, CWE-367): the lstat checks below are the first
// line of defence, and the open itself refuses a symlink with O_NOFOLLOW (ELOOP), closing the gap
// between the check and the read. O_NONBLOCK keeps the open of a swapped-in FIFO from blocking
// forever; it has no effect on a regular file. Both constants are undefined on Windows, where the
// lstat check alone applies (`?? 0`).
const OPEN_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const NOTICES = {
  lines: 'mc-profile-scan: over-long lines were skipped\n',
  files: 'mc-profile-scan: file-count cap reached, later files were not read\n',
  bytes: 'mc-profile-scan: total-bytes cap reached, later files were not read\n',
  candidates: 'mc-profile-scan: excerpt-candidate cap reached, candidates were sampled evenly\n',
};
const noticed = new Set();
/** One fixed-text stderr line per kind per run. Never a path, never content. */
function notice(kind) {
  if (noticed.has(kind)) return;
  noticed.add(kind);
  process.stderr.write(NOTICES[kind]);
}

/**
 * Open a file for reading without following a symlink and check the descriptor, not the path:
 * returns {fd, size} for a regular file (size from fstat), {skip: 'symlink'} when the open was
 * refused as a symlink, {skip: 'notfile'} for a directory, FIFO, device, etc. The caller must
 * closeSync(fd). Other errors (ENOENT, EACCES) are thrown.
 */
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

/** Read the whole descriptor, at most cap bytes. Returns a Buffer, or null when there is more. */
function readCapped(fd, cap) {
  const parts = [];
  let total = 0;
  for (;;) {
    const buf = Buffer.allocUnsafe(Math.min(LIMITS.chunkBytes, cap + 1 - total));
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) return Buffer.concat(parts, total);
    total += n;
    if (total > cap) return null;
    parts.push(buf.subarray(0, n));
  }
}
// Directory depth: the real layout is projects/<project>/<session>.jsonl, and this scan lists
// exactly those two levels (projects/, then each project directory) and never descends further
// (subagent folders are not session files), so the depth is fixed at 2 by construction.
// Symlinks (files or directories) are never followed; they are counted in symlinksSkipped.

function parseArgs(argv) {
  const opts = { root: null, claudeJson: null, now: null, days: 30, excerpts: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--excerpts') {
      opts.excerpts = true;
    } else if (FLAGS_WITH_VALUE.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${a}`);
      if (a === '--root') {
        if (v.trim() === '') throw new Error('--root must not be empty');
        opts.root = v;
      } else if (a === '--claude-json') opts.claudeJson = v;
      else if (a === '--now') {
        const t = /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : Number.NaN;
        if (Number.isNaN(t)) throw new Error('invalid --now (expected an ISO date)');
        opts.now = t;
      } else {
        if (!/^[1-9]\d*$/.test(v)) throw new Error('invalid --days (expected a positive integer)');
        opts.days = Number(v);
      }
    } else {
      throw new Error('unknown argument');
    }
  }
  return opts;
}

export const state = { parseErrors: 0, unreadableFiles: 0, oversizedFiles: 0, symlinksSkipped: 0 };

/** Read a JSON object file. Returns {missing}, {error} or {value}; counts failures. */
function readJson(file) {
  let text;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) {
      state.symlinksSkipped++;
      return { missing: true };
    }
    if (!st.isFile()) {
      state.unreadableFiles++;
      return { error: true };
    }
    const o = openRegular(file);
    if (o.skip === 'symlink') {
      state.symlinksSkipped++;
      return { missing: true };
    }
    if (o.skip) {
      state.unreadableFiles++;
      return { error: true };
    }
    try {
      const buf = o.size > LIMITS.maxJsonBytes ? null : readCapped(o.fd, LIMITS.maxJsonBytes);
      if (buf === null) {
        state.oversizedFiles++;
        return { error: true };
      }
      text = buf.toString('utf8');
    } finally {
      closeSync(o.fd);
    }
  } catch (e) {
    if (e?.code === 'ENOENT') return { missing: true };
    state.unreadableFiles++;
    return { error: true };
  }
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return { value };
  } catch {
    state.parseErrors++;
    return { error: true };
  }
}

function listDir(dir) {
  try {
    // A symlinked directory is never entered.
    if (lstatSync(dir).isSymbolicLink()) {
      state.symlinksSkipped++;
      return [];
    }
    return readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== 'ENOENT') state.unreadableFiles++;
    return [];
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const len = (v) => (Array.isArray(v) ? v.length : 0);

function scanSettings(root) {
  const r = readJson(join(root, 'settings.json'));
  const s = isObj(r.value) ? r.value : {};
  const perms = isObj(s.permissions) ? s.permissions : {};
  const hookEvents = {};
  let hookEntries = 0;
  if (isObj(s.hooks)) {
    for (const [event, groups] of Object.entries(s.hooks)) {
      let n = 0;
      if (Array.isArray(groups)) {
        for (const g of groups) n += isObj(g) && Array.isArray(g.hooks) ? g.hooks.length : 1;
      }
      hookEvents[event] = n;
      hookEntries += n;
    }
  }
  const sl = s.statusLine;
  return {
    computable: !r.error,
    settings: {
      defaultMode: typeof perms.defaultMode === 'string' ? perms.defaultMode : null,
      allowRules: len(perms.allow),
      denyRules: len(perms.deny),
      askRules: len(perms.ask),
      sandboxEnabled: isObj(s.sandbox) && s.sandbox.enabled === true,
      skipDangerousModePrompt: s.skipDangerousModePermissionPrompt === true,
      hookEntries,
      hookEvents,
      preToolUseHooks: hookEvents.PreToolUse ?? 0,
      statusLineCommand: isObj(sl) && (sl.type === 'command' || typeof sl.command === 'string'),
      outputStyleSet: typeof s.outputStyle === 'string' && s.outputStyle !== '',
      themeSet: typeof s.theme === 'string' && s.theme !== '',
    },
  };
}

function scanExtensions(root) {
  const count = (d) => listDir(join(root, d)).filter((e) => !e.name.startsWith('.')).length;
  const inst = readJson(join(root, 'plugins', 'installed_plugins.json'));
  const plugins = isObj(inst.value?.plugins) ? Object.keys(inst.value.plugins).length : 0;
  return { skills: count('skills'), agents: count('agents'), commands: count('commands'), plugins };
}

function scanClaudeMd(root) {
  try {
    const st = lstatSync(join(root, 'CLAUDE.md'));
    if (st.isSymbolicLink()) {
      state.symlinksSkipped++;
      return { exists: false, bytes: 0 };
    }
    return { exists: true, bytes: st.size };
  } catch (e) {
    if (e?.code !== 'ENOENT') state.unreadableFiles++;
    return { exists: false, bytes: 0 };
  }
}

function scanMcpServers(file) {
  const names = new Set();
  const add = (o) => {
    if (isObj(o?.mcpServers)) for (const n of Object.keys(o.mcpServers)) names.add(n);
  };
  const r = readJson(file);
  add(r.value);
  if (isObj(r.value?.projects)) for (const p of Object.values(r.value.projects)) add(p);
  const sorted = [...names].sort();
  return { count: sorted.length, names: sorted };
}

/** Text of a user message: string content, or the text items joined by newline. */
function userText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((i) => isObj(i) && i.type === 'text' && typeof i.text === 'string')
    .map((i) => i.text)
    .join('\n');
}

function isHuman(rec) {
  if (rec.type !== 'user' || rec.isMeta || rec.isCompactSummary) return false;
  const c = rec.message?.content;
  if (typeof c === 'string') return true;
  return Array.isArray(c) && c.some((i) => !(isObj(i) && i.type === 'tool_result'));
}

const isInterruption = (rec) =>
  Array.isArray(rec.message?.content)
    ? rec.message.content.some(
        (i) => isObj(i) && typeof i.text === 'string' && i.text.startsWith(INTERRUPT_PREFIX),
      )
    : typeof rec.message?.content === 'string' && rec.message.content.startsWith(INTERRUPT_PREFIX);

/**
 * Read one transcript through a descriptor opened by openRegular, in fixed-size chunks split on
 * the newline byte; calls onRecord(rec, tsMs) for in-window records. budget = {bytes, stop} is
 * shared by one pass: bytes read so far across files; stop is set when the total-bytes cap ends
 * the pass. A line past LIMITS.maxLineBytes is never held whole: what was gathered is dropped and
 * the rest is discarded until the next newline.
 */
function streamFile(file, fromMs, toMs, onRecord, budget) {
  let o;
  try {
    o = openRegular(file);
  } catch {
    state.unreadableFiles++;
    return;
  }
  if (o.skip) {
    // a path that was a regular file at listing time and is not one now (swapped in)
    state.symlinksSkipped++;
    return;
  }
  const { fd, size } = o;
  try {
    if (size > LIMITS.maxTranscriptBytes) {
      state.oversizedFiles++;
      return;
    }
    if (budget.bytes + size > LIMITS.maxTotalBytes) {
      budget.stop = true;
      notice('bytes');
      return;
    }
    // Hard stop even if the file grows while it is read.
    const limit = Math.min(LIMITS.maxTranscriptBytes, LIMITS.maxTotalBytes - budget.bytes);
    const buf = Buffer.allocUnsafe(LIMITS.chunkBytes);
    let parts = [];
    let partLen = 0;
    let skipping = false;
    let fileBytes = 0;
    const onLine = (line) => {
      if (line.trim() === '') return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        state.parseErrors++;
        return;
      }
      if (!isObj(rec)) {
        state.parseErrors++;
        return;
      }
      const ts = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : Number.NaN;
      if (Number.isNaN(ts) || ts < fromMs || ts > toMs) return;
      onRecord(rec, ts);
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
        break; // cap reached: a partial last line is dropped
      }
      const n = readSync(fd, buf, 0, want, null);
      if (n === 0) {
        endLine();
        break;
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
            state.parseErrors++;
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
  } catch {
    state.unreadableFiles++;
  } finally {
    closeSync(fd);
  }
}

function listSessionFiles(root, fromMs) {
  const out = [];
  for (const dir of listDir(join(root, 'projects'))) {
    if (dir.isSymbolicLink()) state.symlinksSkipped++;
    if (!dir.isDirectory()) continue;
    const dpath = join(root, 'projects', dir.name);
    for (const f of listDir(dpath)) {
      if (f.isSymbolicLink()) {
        state.symlinksSkipped++;
        continue;
      }
      const m = f.isFile() ? SESSION_FILE.exec(f.name) : null;
      if (!m) continue;
      const path = join(dpath, f.name);
      try {
        const st = lstatSync(path);
        if (!st.isFile()) {
          state.symlinksSkipped++;
        } else if (st.mtimeMs >= fromMs) {
          if (st.size > LIMITS.maxTranscriptBytes) state.oversizedFiles++;
          else out.push({ id: m[1], path, mtimeMs: st.mtimeMs });
        }
      } catch {
        state.unreadableFiles++;
      }
    }
  }
  // Newest first, so a file-count or total-bytes cut drops the oldest data; ties by path.
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.path < b.path ? -1 : 1));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Redaction for excerpts (R8, CWE-359): the AI sees excerpts, so token-like secrets are replaced
// with a fixed marker. Patterns are linear (no nested quantifiers). Run on the full text before the
// cut and again on the cut text, so a truncation can never leave a recognisable partial secret.
const REDACTED = '[redacted]';
export const SECRET_PATTERNS = [
  // private-key block (PEM, and PGP "PRIVATE KEY BLOCK"), through the END line or, if it is
  // missing, through the end of the text
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /mc_pat_[A-Za-z0-9_-]+/gi, // Merge Conflict API tokens, any letter case
  /\bsk-[A-Za-z0-9_-]{16,}/g, // sk-, sk-ant-, sk-proj- API keys
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, // GitHub tokens
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,200}/g, // Slack tokens
  /\bglpat-[A-Za-z0-9_-]{16,200}/g, // GitLab personal access tokens
  /\bnpm_[A-Za-z0-9]{20,200}/g, // npm tokens
  /\b(?:sk_(?:live|test)|rk_live)_[A-Za-z0-9]{10,200}/g, // Stripe keys
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google API keys
  // bare JWT: three base64url segments, the first starting eyJ. The lookbehind makes a match start
  // only at the beginning of a base64url run: with a plain \b, input like "eyJ-eyJ-eyJ-..." started
  // a 1000-character scan at every "eyJ" (measured 556 ms per MiB; now linear).
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,1000}\.[A-Za-z0-9_-]{5,1000}\.[A-Za-z0-9_-]{5,1000}/g,
  // AWS secret access key: the 40-character value after the name
  /\baws[_ -]?secret[_ -]?(?:access[_ -]?)?key[\s=:"']{1,8}[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])["']?/gi,
  // generic assignment (= or :): password, passwd, secret, token, api_key, apikey; a JSON or YAML
  // key may be quoted (also backslash-escaped inside a JSON string); quoted value (any length) or
  // unquoted value of 6+ characters, so prose like "a token: a unit" is kept
  /(?:password|passwd|secret|token|api[_-]?key|apikey)[\w.-]{0,20}\\?["']?\s{0,5}[=:]\s{0,5}(?:\\?"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"',;]{6,200})/gi,
  // env-style names ending in _PASS, _PASSWORD, _SECRET, _TOKEN or _KEY (DB_PASS=..., PRIVATE_KEY=...);
  // upper case only, so prose like "sort_key: id" is untouched; any non-empty value. The lookbehind
  // starts a match only at the beginning of a name, which keeps the name scan linear.
  /(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]{0,60}_(?:PASS|PASSWORD|SECRET|TOKEN|KEY)\b\\?["']?\s{0,5}[=:]\s{0,5}(?:\\?"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"',;]{1,200})/g,
];
// Keep the leading word or scheme and drop the value after it.
export const KEEP_PREFIX = [
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, // any length
  // any Authorization header value, whatever the scheme (Token, Digest, Negotiate, ...): keep the
  // name and an optional scheme word (letters and hyphens only, so a raw value with a digit is
  // never mistaken for a scheme), drop the first value token after it
  /\b(Authorization\\?["']?\s{0,5}[:=]\s{0,5}(?:[A-Za-z][A-Za-z-]{0,30}\s{1,5})?)[^\s"'\\]{1,300}/gi,
  // HTTP Basic in any letter case: base64 value; not a plain lowercase word ("Basic authentication")
  /\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[A-Za-z0-9+/][a-z]{0,200}[A-Z0-9+/=])[A-Za-z0-9+/]{8,200}={0,2}/g,
  // URL userinfo (scheme://user:pass@host): redact the userinfo only
  /\b([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/)[^\s/?#@:]{0,100}:[^\s/?#@]{1,100}(?=@)/g,
  // URL userinfo without a colon (scheme://token@host)
  /\b([A-Za-z][A-Za-z0-9+.-]{0,20}:\/\/)[^\s/?#@:]{1,100}(?=@)/g,
  // curl -u / --user credentials (user:pass, or any quoted value)
  /((?<![\w-])(?:-u|--user)(?:\s{1,10}|=))(?:"[^"\n]{1,200}"|'[^'\n]{1,200}'|[^\s"':]{1,100}:[^\s"']{1,100})/g,
];

export function redactSecrets(text) {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, REDACTED);
  for (const re of KEEP_PREFIX) out = out.replace(re, `$1${REDACTED}`);
  return out;
}

function evenly(items) {
  const n = items.length;
  const k = Math.min(MAX_MESSAGES, n);
  return Array.from({ length: k }, (_, i) => items[Math.floor((i * n) / k)]);
}

export async function scanTranscripts(root, fromMs, toMs, wantExcerpts) {
  const sessions = [];
  const hours = new Array(24).fill(0);
  const days = new Map(); // local day -> Map(hour -> Set(sessionId))
  let interruptions = 0;
  const listed = listSessionFiles(root, fromMs);
  if (listed.length > LIMITS.maxFiles) notice('files');
  const budget = { bytes: 0, stop: false };
  for (const { id, path } of listed.slice(0, LIMITS.maxFiles)) {
    if (budget.stop) break;
    const s = {
      id,
      path,
      human: 0,
      last: 0,
      agentCalls: 0,
      interruptions: 0,
      tools: 0,
      research: 0,
      reads: 0,
      writes: 0,
      plan: false,
      beforeEdit: null, // tool calls before the first Edit/Write/MultiEdit; null = no edit
    };
    const seenTools = new Set();
    const localHours = [];
    streamFile(
      path,
      fromMs,
      toMs,
      (rec, ts) => {
        if (ts > s.last) s.last = ts;
        if (rec.type === 'assistant' && Array.isArray(rec.message?.content)) {
          for (const item of rec.message.content) {
            if (!isObj(item) || item.type !== 'tool_use') continue;
            if (typeof item.id === 'string') {
              if (seenTools.has(item.id)) continue;
              seenTools.add(item.id);
            }
            const name = item.name;
            if (name === 'Agent' || name === 'Task') s.agentCalls++;
            const isWrite = WRITE_TOOLS.has(name);
            if (isWrite && s.beforeEdit === null) s.beforeEdit = s.tools;
            s.tools++;
            if (RESEARCH_TOOLS.has(name)) s.research++;
            if (READ_TOOLS.has(name)) s.reads++;
            if (isWrite) s.writes++;
            if (name === 'ExitPlanMode') s.plan = true;
          }
        } else if (isHuman(rec)) {
          s.human++;
          if (isInterruption(rec)) s.interruptions++;
          const d = new Date(ts);
          localHours.push([`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`, d.getHours()]);
        }
      },
      budget,
    );
    if (s.human === 0) continue;
    sessions.push(s);
    interruptions += s.interruptions;
    for (const [day, h] of localHours) {
      hours[h]++;
      if (!days.has(day)) days.set(day, new Map());
      const byHour = days.get(day);
      if (!byHour.has(h)) byHour.set(h, new Set());
      byHour.get(h).add(id);
    }
  }
  sessions.sort((a, b) => b.human - a.human || b.last - a.last || (a.id < b.id ? -1 : 1));
  const selected = sessions.slice(0, 5);
  const recent = sessions.reduce(
    (best, s) =>
      !best || s.last > best.last || (s.last === best.last && s.id < best.id) ? s : best,
    null,
  );
  if (recent && !selected.includes(recent)) selected.push(recent);

  let excerpts;
  if (wantExcerpts) {
    excerpts = [];
    const saved = { ...state }; // the second pass must not count the same bad lines twice
    // Second pass: at most 6 files, each already read once, with its own fresh total budget.
    const budget2 = { bytes: 0, stop: false };
    for (const s of selected) {
      // Candidate list with a hard entry cap. Under the cap every candidate is kept. When the list
      // reaches the cap, every second entry is dropped and only every (2*stride)-th later candidate
      // is kept, so the list stays an evenly spaced sample of the whole session in bounded memory.
      let cands = [];
      let stride = 1;
      let seen = 0;
      streamFile(
        s.path,
        fromMs,
        toMs,
        (rec) => {
          if (!isHuman(rec) || isInterruption(rec)) return;
          const t = userText(rec.message.content).trim();
          if (t === '' || t.startsWith(INTERRUPT_PREFIX) || WRAPPER.test(t)) return;
          if (seen++ % stride !== 0) return;
          const cut = Array.from(redactSecrets(t)).slice(0, MAX_CHARS).join('');
          cands.push(redactSecrets(cut));
          if (cands.length >= LIMITS.maxCandidates) {
            cands = cands.filter((_, i) => i % 2 === 0);
            stride *= 2;
            notice('candidates');
          }
        },
        budget2,
      );
      excerpts.push({ sessionId: s.id, messages: evenly(cands) });
    }
    Object.assign(state, saved);
  }
  return {
    sessions,
    selected,
    hours,
    interruptions,
    dayMaxima: [...days.values()].map((byHour) =>
      Math.max(...[...byHour.values()].map((set) => set.size)),
    ),
    excerpts,
  };
}

// H4 windows (local hours). Night (22:00-05:00) is not a window: it is a share of all messages.
const WINDOWS = [
  ['a', 5, 9],
  ['b', 9, 18],
  ['c', 18, 22],
];
const NIGHT_HOURS = [22, 23, 0, 1, 2, 3, 4];
// A flat 24-hour spread already puts 7/24 (about 29%) of messages at night, so d needs 40%.
const NIGHT_SHARE_MIN = 0.4;
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const RESEARCH_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

function habits(t) {
  const humanMessages = t.sessions.reduce((n, s) => n + s.human, 0);
  const agentCalls = t.sessions.reduce((n, s) => n + s.agentCalls, 0);
  const n = t.sessions.length;
  const perSession = n ? agentCalls / n : null;
  const med = t.dayMaxima.length ? median(t.dayMaxima) : null;
  const per100 = humanMessages ? (t.interruptions / humanMessages) * 100 : null;
  let rates = null;
  let avg = null;
  let nightShare = null;
  let h4 = 'x';
  if (humanMessages) {
    nightShare = NIGHT_HOURS.reduce((c, h) => c + t.hours[h], 0) / humanMessages;
    rates = {};
    let best = null;
    for (const [id, from, to] of WINDOWS) {
      let c = 0;
      for (let h = from; h < to; h++) c += t.hours[h];
      rates[id] = c / (to - from);
      if (best === null || rates[id] > rates[best]) best = id;
    }
    avg = humanMessages / 24;
    h4 = nightShare >= NIGHT_SHARE_MIN ? 'd' : rates[best] < 1.5 * avg ? 'e' : best;
    for (const k of Object.keys(rates)) rates[k] = Math.round(rates[k] * 1e4) / 1e4;
    nightShare = Math.round(nightShare * 1e4) / 1e4;
  }
  let h1 = 'x';
  if (perSession !== null) {
    if (agentCalls === 0) h1 = 'a';
    else if (perSession < 3) h1 = 'b';
    else if (perSession < 15) h1 = 'c';
    else h1 = perSession < 40 ? 'd' : 'e';
  }
  const h2 = med === null ? 'x' : med < 2 ? 'a' : med < 4 ? 'b' : med < 8 ? 'c' : 'd';
  const h3 = per100 === null ? 'x' : per100 < 1 ? 'a' : per100 <= 5 ? 'b' : 'c';
  const tools = t.sessions.reduce((n, x) => n + x.tools, 0);
  const research = t.sessions.reduce((n, x) => n + x.research, 0);
  const reads = t.sessions.reduce((n, x) => n + x.reads, 0);
  const writes = t.sessions.reduce((n, x) => n + x.writes, 0);
  const withTools = t.sessions.filter((x) => x.tools > 0);
  const planned = withTools.filter((x) => x.plan).length;
  const beforeEdit = t.sessions.filter((x) => x.beforeEdit !== null).map((x) => x.beforeEdit);
  const researchShare = tools ? research / tools : null;
  const planShare = withTools.length ? planned / withTools.length : null;
  const medBeforeEdit = beforeEdit.length ? median(beforeEdit) : null;
  const h5 = researchShare === null ? 'x' : researchShare >= 0.65 ? 'b' : 'a';
  const h6 = reads + writes === 0 ? 'x' : reads >= 6 * writes ? 'b' : 'a';
  const h7 = planShare === null ? 'x' : planShare >= 0.5 ? 'b' : 'a';
  const h8 = medBeforeEdit === null ? 'x' : medBeforeEdit >= 15 ? 'b' : 'a';
  return {
    habits: {
      topLevelSessions: n,
      humanMessages,
      agentCalls,
      agentCallsPerSession: perSession,
      medianParallelSessions: med,
      interruptions: t.interruptions,
      interruptsPer100: per100,
      hourWindowRates: rates,
      allDayHourlyAverage: avg,
      nightShare,
      toolCalls: tools,
      researchShare,
      reads,
      writes,
      planSessionShare: planShare,
      medianToolCallsBeforeFirstEdit: medBeforeEdit,
    },
    H: { H1: h1, H2: h2, H3: h3, H4: h4, H5: h5, H6: h6, H7: h7, H8: h8 },
  };
}

function setupSuggestions(computable, st, ext) {
  if (!computable) return { S1: 'x', S2: 'x', S3: 'x', S4: suggestS4(ext) };
  const mode = st.defaultMode;
  let s1 = 'e';
  if (mode === 'bypassPermissions' || mode === 'acceptEdits' || st.skipDangerousModePrompt)
    s1 = 'a';
  else if (st.denyRules + st.askRules > 0 || st.sandboxEnabled) s1 = 'd';
  else if (mode === 'plan') s1 = 'c';
  else if (mode === 'auto' || st.allowRules >= 10) s1 = 'b';
  let s2 = 'a';
  if (st.hookEntries >= 5) s2 = 'd';
  else if (st.preToolUseHooks > 0) s2 = 'c';
  else if (st.hookEntries >= 1) s2 = 'b';
  const s3 = st.statusLineCommand ? 'c' : st.outputStyleSet || st.themeSet ? 'b' : 'a';
  return { S1: s1, S2: s2, S3: s3, S4: suggestS4(ext) };
}

function suggestS4(ext) {
  const total = ext.skills + ext.agents + ext.commands + ext.plugins;
  if (total === 0) return 'a';
  if (total <= 3) return 'b';
  return total <= 10 ? 'c' : 'd';
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`mc-profile-scan: ${e.message}\n`);
    process.exitCode = 2;
    return;
  }
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: runtime variable set by Claude Code for the plugin, not a build input
  const env = process.env.CLAUDE_CONFIG_DIR || '';
  const root = opts.root || env || join(homedir(), '.claude');
  let claudeJson = opts.claudeJson;
  if (claudeJson === null) {
    // --root is a sandbox: its .claude.json is read, never the real home's.
    if (opts.root) claudeJson = join(opts.root, '.claude.json');
    else if (env && existsSync(join(env, '.claude.json'))) claudeJson = join(env, '.claude.json');
    else claudeJson = join(homedir(), '.claude.json');
  }
  const now = opts.now ?? Date.now();
  const fromMs = now - opts.days * 86400000;

  const { computable, settings } = scanSettings(root);
  const extensions = scanExtensions(root);
  const claudeMd = scanClaudeMd(root);
  const mcpServers = scanMcpServers(claudeJson);
  const t = await scanTranscripts(root, fromMs, now, opts.excerpts);
  const h = habits(t);

  const out = {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    windowDays: opts.days,
    parseErrors: state.parseErrors,
    unreadableFiles: state.unreadableFiles,
    oversizedFiles: state.oversizedFiles,
    symlinksSkipped: state.symlinksSkipped,
    settings,
    extensions,
    claudeMd,
    mcpServers,
    habits: h.habits,
    suggestions: { ...setupSuggestions(computable, settings, extensions), ...h.H },
    topSessions: t.selected.map((s) => ({
      sessionId: s.id,
      humanMessages: s.human,
      lastActivity: new Date(s.last).toISOString(),
    })),
  };
  if (t.excerpts) out.excerpts = t.excerpts;
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

const ENTRY_FAIL = 'mc-profile-scan: cannot resolve the script path, nothing was scanned\n';

// Run only as the entry script: tests import this module to patch LIMITS and call the helpers.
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
if (isEntry()) main();
