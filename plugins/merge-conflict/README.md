# Merge Conflict plugin for Claude Code

Merge Conflict is a 1v1 card game that parodies developer life. This plugin connects Claude Code to the game. It adds three skills: one shows your game status, one runs a short profile test that decides your native class, and one credits the tokens you used in Claude Code to your token balance (packs are bought with tokens; usage grants no packs). Everything is visible in your Claude Code session, nothing is hidden, and every skill step that sends game data asks you first (your token, however, goes to the configured server as soon as Claude Code starts; see the warning below).

## Read this before you install

**Warning first.** Your token is sent to the configured `server_url` as soon as Claude Code starts, before any check can run. Only the official server, `https://api.whycantimerge.com/mcp`, is accepted (leave `server_url` empty to use it), plus a local development server on this machine (`http://127.0.0.1` or `http://localhost`). Details are under "Token and settings" below.

## Install

You need Node 18.7 or newer (the bundled scripts use it; we ran them on Node 18.16 and 26), Claude Code 2.1.314 or later (the version this plugin was tested with), and macOS or Linux. The signing step only works if the folder where Claude Code keeps the plugin has a path made of ASCII letters, digits and the characters `.` `_` `@` `+` `/` `-` only, with no spaces and no accented or other non-ASCII letters. If your path has any other character, the plugin blocks signing on purpose, so the profile test and the usage report cannot send; move the plugin or your Claude config folder to a simpler path.

Inside a Claude Code session:

```
/plugin marketplace add 0xneves/merge-conflict-plugin
/plugin install merge-conflict@merge-conflict
```

Claude Code then asks for your `api_token` (see "Token and settings"). If you install without one, the install still succeeds and warns that one required option is not set; set it later as described below. `claude plugin install` may also print "1 userConfig option not yet set — run /plugin configure". That line is about the optional `server_url`, which fills itself in with the production default, so you can ignore it.

EARN TOKENS — run `/merge-conflict:usage` to turn your Claude usage into tokens.

Update:

```
/plugin marketplace update merge-conflict
/reload-plugins
```

The first command refreshes the listing and the second loads the new version in a running session. You can also run `claude plugin update merge-conflict@merge-conflict` in a terminal.

## Token and settings

The warning at the top of this file applies here too: the token goes to `server_url` at session start, before any check can run.

1. Open the `/connect` page of the Merge Conflict website and create a personal token there. It starts with `mc_pat_`. It is shown only once, so copy it when it is created. You can revoke a token on the same page at any time, and a revoked token stops working at once.
2. Paste it with the keyboard (Cmd+V or Ctrl+V; the mouse does not work there) when Claude Code asks for `api_token` while `/plugin install` runs, then pick Save configuration. It is stored as a sensitive value and is sent only as the `Authorization: Bearer` header of the MCP connection. It is never part of a tool argument and the skills never see it.

To change the token (or the server URL) later, open `/plugin`, go to Installed, choose `merge-conflict`, then Configure options.

Settings:

- `api_token`: your personal token (sensitive, required).
- `server_url`: the MCP endpoint of the Merge Conflict server. The default in `.claude-plugin/plugin.json` is `https://api.whycantimerge.com/mcp`, the production server. Leave it empty to use that default. Only the official address is accepted, plus a local dev server on this machine: set `server_url` to something like `http://127.0.0.1:8787/mcp` (plain http works only for `127.0.0.1`, `localhost` and `[::1]`).

The `server_url` rule: only the official address `https://api.whycantimerge.com/mcp` is accepted, plus plain http for a server on this machine (`127.0.0.1`, `localhost`, `[::1]`). Any other host is blocked, even over https. The plugin's PreToolUse hook enforces this before every tool call; the skills do not check it themselves. If you saved no `server_url` (you only gave the token), the connection uses the default from `.claude-plugin/plugin.json`, and the hook checks that same default. If the hook cannot read a `server_url` and cannot read the default either, or the hook input is malformed, or anything else goes wrong, it blocks the plugin's tool calls (exit code 2) and tells you to check the setting. If the check itself cannot run, you see: "could not check this Merge Conflict tool call, so it was blocked; stop and tell the player. Check server_url in the plugin settings and try again."

Signing is not pre-approved. Each time a skill signs (the profile test and the usage report), Claude Code asks you for permission to run the signing command. The command shows exactly what is signed, so read it before you approve. The plugin also has a second hook, on Bash commands, that works behind that prompt: it blocks any altered signing command, meaning any command that mentions `mc-sign` or could build its path and is not exactly the command the skills use. This stays true if you choose "don't ask again" for the signing command. A blocked command signs nothing. If the guard cannot check a command (too large, unreadable or an internal error) it also blocks, with the message "could not check this command, so it was blocked; nothing was signed". This Bash hook has no "block on failure" setting on purpose: Claude Code runs the hook with its own `node` and the Bash tool uses the `node` of your shell, and these can differ, so blocking every Bash command when the hook fails would make Bash unusable. If the guard fails to run, the signing command still goes through the permission prompt, because nothing pre-approves it.

Honest limit: Claude Code connects plugin MCP servers when the session starts, so the rule cannot stop that first connection. If `server_url` pointed at some other host, your token header would already be on its way. Never point `server_url` at anything but the official address or a local dev server.

## Skills

| Skill                     | What it does                                                                                            | Limit                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------- |
| `/merge-conflict:status`  | Shows your GitHub login, signup day, native class, unlocked classes, next allowed times, token balance. | any time                  |
| `/merge-conflict:profile` | Takes the profile test. The first result becomes your native class.                                     | once per UTC calendar day |
| `/merge-conflict:usage`   | EARN TOKENS — run it to turn your Claude usage of the last 24 hours into tokens (no packs).             | once every 24 hours       |

Until your first profile test you play the loaner class `intern`. The first test result becomes your native class and your intern decks convert to it automatically. The profile test and the usage report are separate features with separate limits. The profile test runs once per UTC day (00:00 to 24:00 UTC).

### The usage rule (rolling 24 hours)

EARN TOKENS — run `/merge-conflict:usage` to turn your Claude usage into tokens. The usage report always covers the last 24 hours before you run it: a reply counts only if its own timestamp is within those 24 hours, and older usage is never credited. You can be credited once every 24 hours: after a credited report, the next one is allowed 24 hours later. If a report finds nothing to credit (no usage in the last 24 hours), nothing is recorded and no wait starts. Tokens are credited 1:1 to your token balance, at most 200,000,000 Tokens per credit, and all four token categories (input, output, cache creation, cache read) count. Usage from the last 24 hours is credited even if it happened before you signed up. Usage is self-reported: the cap and the 24 hour limit, not the local count, are what limit what you can earn.

## What is read and what is sent

Only MCP tool calls send data, and Claude Code shows each one. The bundled scripts never use the network. On every call Claude Code also sends the usual transport data (your token header, IP address, User-Agent, protocol headers).

**Status.** Reads nothing on your machine. Sends `get_status` with `pluginVersion` only. Nothing else leaves the machine.

**Profile test.** Reads, on your machine only, a local fact sheet: counts and settings from the Claude config folder (`$CLAUDE_CONFIG_DIR` or `~/.claude`): in `settings.json` the permission mode, number of rules, sandbox, the skip-dangerous-mode flag, hook event names with entry counts, and whether statusLine, output style and theme are set; the number of entries in `skills/`, `agents/`, `commands/` and `plugins/` and the plugin count in `plugins/installed_plugins.json`; the size of the global `CLAUDE.md` (the skill itself reads its text with Claude Code's Read tool, after a permission prompt); the names of your MCP servers from `.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` if it exists, otherwise `~/.claude.json`); and, from `projects/<project>/<session>.jsonl`, timestamps, tool-call names and counts, interruption markers and human-message counts per session (the session ids are listed in the fact sheet). From tool-call names and counts alone it derives a few habit signals: the share of research tools (Read, Grep, Glob, WebSearch, WebFetch), the ratio of reads to writes, the share of sessions that used plan mode (`ExitPlanMode`), and the number of tool calls before the first edit. It does not read tool results or errors. It reads no chat text in this step. The scan opens files without following symlinks and caps each transcript at 1 GiB, each config JSON file at 64 MiB, the total at 8 GiB, the file count at 10000 and each line at 16 MiB. Over-long lines are skipped and counted (`parseErrors`); at the total or file-count cap it stops and uses what it has read, with a fixed notice on stderr. It reports only how many files it skipped (`oversizedFiles`, `symlinksSkipped`), never their names. Optional flags: `--root <dir>` (reads `<dir>/.claude.json`; empty is refused), `--claude-json <file>` (wins over the default location). Only on an explicit yes does it also read short excerpts of your own messages from your top sessions; the AI sees them with token-like secrets (`mc_pat_`, `sk-`, GitHub, Slack, GitLab, npm, Stripe and Google keys, AWS keys, JWTs, Bearer and Basic values in any letter case, any `Authorization:` header value, `password`/`secret`/`token`/`api_key` assignments including quoted JSON and YAML keys, upper-case environment names ending in `_PASS`, `_PASSWORD`, `_SECRET`, `_TOKEN` or `_KEY`, `curl -u` and `--user` values, credentials in URLs (also a lone token before the `@`), PEM and PGP private-key blocks) replaced by `[redacted]`. This redaction is best effort: it catches common secret shapes, not all of them, so a secret in an unusual form may still be shown to the AI (a bare 40-character string such as a git commit id is not redacted). The scan keeps at most 20000 excerpt candidates per session and samples them evenly above that, with the notice `mc-profile-scan: excerpt-candidate cap reached, candidates were sampled evenly`. If it cannot find its own script path it prints `mc-profile-scan: cannot resolve the script path, nothing was scanned` and exits with 1. Anything other than an explicit yes means no excerpts and nothing sent. The fact sheet and the excerpts stay local: they are seen by the AI in your own session, under your own Claude Code account terms, and are never sent to Merge Conflict. Sent: `get_status` (`pluginVersion`), `start_handshake` (`purpose`, `riddleSet`), and `submit_profile` with `challengeId`, `riddleId`, `signature` and the payload of `questionnaireVersion` (`v2`) and 18 answers (option letters or `x`). The skill shows you the exact payload and asks before sending.

**Usage report.** Reads, on your machine only, the chat logs (`projects/**/*.jsonl`, including subagent logs) and uses per assistant reply only the message id, request id, timestamp, the model id (only to skip synthetic replies) and the four token counts. It never keeps or prints message text, file paths, project names or model names. It skips files not modified in the last 24 hours, opens files without following symlinks, caps each transcript at 1 GiB, the total at 8 GiB, the file count at 10000 and each line at 16 MiB (over-long lines are skipped and counted in `parseErrors`; at the total or file-count cap it stops and uses what it has read, with a fixed notice on stderr), stops at depth 6, and counts what it skipped (`oversizedFiles`, `symlinksSkipped`). It remembers at most 1,000,000 distinct messages to avoid double counting; past that it prints `mc-usage: dedupe-entry cap reached, later distinct messages were not counted` and later messages are left out (the count can only be too low). A token count that is not a safe non-negative whole number counts as 0 and adds to `parseErrors`. If it cannot find its own script path it prints `mc-usage: cannot resolve the script path, nothing was scanned` and exits with 1. `--root <dir>` points it at another config folder. Sent: `get_status` (`pluginVersion`), `start_handshake` (`purpose`, `riddleSet`), and `submit_usage` with `challengeId`, `riddleId`, `signature` and a payload of `schemaVersion` 2 and `entries`: for the last 24 hours, one entry per UTC 10-minute bucket that had replies (at most 145), each with the time `at` of the latest reply in the bucket and the five counts `inputTokens`, `outputTokens`, `cacheCreationTokens`, `cacheReadTokens` and `assistantMessages`. Token counts and times only, never text. The skill shows you a per-category token summary and asks before sending; the full payload is shown on request and always in the signing command Claude Code asks you to approve before it is signed and sent.

Your hero class is computed on the server, never on your machine. The server never sends free text for the AI to follow; skills ignore any unexpected field.

## Reproduce the handshake signature by hand

Profile and usage submissions are signed with a transparent challenge-response (`mc-hmac-sha256-v1`). You can check it yourself with `openssl`. Inputs: `purpose` (`profile` or `usage`), `challengeId`, `riddleId` and `nonce` from `start_handshake`, your one-word riddle `answer` (trimmed, lowercase, letters, digits and hyphens, at most 32 characters), and the payload.

1. Make the payload canonical: keys sorted, no whitespace, integers only. Write it that way by hand, as in the example below. (`scripts/mc-sign.mjs` takes only `--purpose`, with the server values, the answer and the payload as one JSON object on standard input, and prints only the signature. The skills run it in a Bash command with a here-document; Claude Code asks you before it runs, and the command text shows exactly what is signed.)
2. The key is the text `<nonce>.<answer>`.
3. The signing string is five lines joined by line feeds, with no trailing newline: `merge-conflict:v1`, `purpose`, `challengeId`, `riddleId`, canonical payload.
4. The signature is the lowercase hex HMAC-SHA256 of the signing string with that key.

```sh
PURPOSE=profile
CHALLENGE_ID=0192f3a4-7b1c-7d2e-8a3f-4c5d6e7f8091
RIDDLE_ID=r1-01
NONCE='q3Zk8vX0mYt1RnB7wL2cHjD9sA5uPfE4gKoT6iVyN-M'
ANSWER=conflict
PAYLOAD_JSON='{"answers":[1,2,3],"questionnaireVersion":1}'

KEY="$NONCE.$ANSWER"
printf 'merge-conflict:v1\n%s\n%s\n%s\n%s' "$PURPOSE" "$CHALLENGE_ID" "$RIDDLE_ID" "$PAYLOAD_JSON" \
  | openssl dgst -sha256 -hmac "$KEY" -r | cut -d' ' -f1
```

This prints `af8b346ac6dacf86c6959811e55212a8863965d99b06ec1078bcd296a5686e11`. The example payload is only a signing test vector, not a valid profile submission (a real one has `questionnaireVersion` `"v2"` and 18 answers).

## Privacy

What leaves your machine is described in the [privacy policy](https://github.com/0xneves/merge-conflict-plugin/blob/main/PRIVACY.md). You can revoke your token on the website at any time, or uninstall the plugin.

## License

See the `LICENSE` file at the root of the repository.
