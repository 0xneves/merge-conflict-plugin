# Privacy policy: Merge Conflict plugin for Claude Code

This policy covers the Merge Conflict plugin in this repository (`plugins/merge-conflict/`). It says what the plugin's scripts read on your machine, what leaves it, and what the Merge Conflict server keeps. The plugin is open source: you can check every statement below against the files in this repository before you install.

## In short

- The scripts in the plugin run only on your machine and never use the network.
- Only Claude Code's MCP tool calls send data, each is visible in your Claude Code session, and each skill asks you before it sends game data.
- What is sent is limited to: the plugin version, handshake fields, a signature, closed questionnaire answers (option letters) and token counts with timestamps. No chat text, prompts, AI replies, file paths, project or repository names, MCP server names, settings values, model names or environment variables.
- Your personal token travels as the `Authorization: Bearer` header of the MCP connection, starting when Claude Code starts. It is never part of a tool argument.

## What the scripts read on your machine

Everything in this section is read and kept on your machine. None of it is sent.

Paths are under the Claude config folder (`$CLAUDE_CONFIG_DIR`, otherwise `~/.claude`). MCP server names come from `.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` if that exists, otherwise `~/.claude.json`).

| Skill and script | What is read | Used for |
| --- | --- | --- |
| Status | nothing | nothing |
| Profile test, `mc-profile-scan.mjs` | in `settings.json`: permission mode, number of allow, deny and ask rules, sandbox on or off, the skip-dangerous-mode flag, hook event names with entry counts, whether `statusLine`, `outputStyle` and `theme` are set | the settings questions |
| | number of entries in `skills/`, `agents/`, `commands/` and `plugins/`, and the plugin count in `plugins/installed_plugins.json` | the extensions question |
| | the size of the global `CLAUDE.md` (its text is read by the AI with Claude Code's Read tool only after the skill tells you, and Claude Code asks you for permission) | one question |
| | names of your MCP servers from `.claude.json` | one question |
| | from `projects/<project>/<session>.jsonl`: timestamps, tool-call names and counts, interruption markers, human-message counts per session, session ids | the habit questions |
| | only after your explicit yes: short excerpts of your own messages (never tool output, AI replies or web content) from your most active sessions | the voice questions |
| Usage report, `mc-usage.mjs` | from `projects/**/*.jsonl` (including subagent logs): per assistant reply, the message id, request id, timestamp, the model id (only to skip synthetic replies) and the four token counts | the token counts of the last 24 hours |

Both scripts open files without following symlinks, cap file and total sizes, and report skipped files only as counts, never by name. They never print message text, file paths, project names or model names in their output for the usage report.

### Excerpts and the AI model

The profile test's fact sheet, the global `CLAUDE.md` and (with your yes) chat excerpts enter the context of your own Claude Code session. They are processed by your model provider under your own account terms, like anything else Claude Code reads. They are not sent to Merge Conflict. Before the AI sees an excerpt, the scan replaces common secret shapes (API keys, tokens, passwords, `Authorization` values, credentials in URLs, private-key blocks) with `[redacted]`. This is best effort: a secret in an unusual form may still be shown to the AI.

## What leaves your machine

Every call carries the usual transport data: your personal token header, your IP address, the User-Agent, the MCP protocol headers and the request time.

The tool inputs are exactly these:

- `get_status`: `pluginVersion`.
- `start_handshake`: `purpose` (`"profile"` or `"usage"`) and `riddleSet` (`"r1"`, the riddle set bundled in the plugin).
- `submit_profile`: `challengeId`, `riddleId`, `signature` and a payload of `questionnaireVersion` and 16 answers (option letters or `x`).
- `submit_usage`: `challengeId`, `riddleId`, `signature` and a payload of `schemaVersion` (2) and `entries`. The entries cover only the last 24 hours: one per UTC 10-minute bucket that had replies (at most 145), each with a timestamp and five counts (input, output, cache creation and cache read tokens, and the number of assistant replies). Token counts and timestamps only, never text.

The signature is an HMAC-SHA256 computed locally by `mc-sign.mjs` from the riddle answer, the server's nonce and the payload. The signing script sends nothing by itself. The plugin's README shows how to reproduce the signature by hand.

The skills show you the exact payload and ask before it is sent. Anything other than an explicit yes sends nothing.

## What the server keeps

The Merge Conflict server is not part of this repository, so the statements below describe how the service is designed to work and cannot be checked against this repository's files.

- Your account and token: a hash of your personal token (never the token itself) with its label and its created, last-used and expiry times. Tokens expire after 90 days and you can revoke one at any time on the website.
- Your profile results: the questionnaire version, your answers (option letters), the resulting class and your native and unlocked classes.
- Your usage credits: the amounts credited and when, needed to enforce one credit per 24 hours and the cap per credit.
- Handshake challenges (nonce, riddle id, purpose): valid for 10 minutes.
- Short-lived rate-limit and cooldown counters.
- Server request logs: IP address, path and status, never request bodies.

Usage is self-reported: the server cannot verify your token counts against any record, so it limits credits with a cap per credit and one credit per 24 hours.

## Your choices

- Read the plugin source before you install it. Claude Code shows a trust warning and its documentation advises reviewing `.mcp.json`, hooks and bundled scripts first.
- Decline chat excerpts: the profile test then uses settings and counts only.
- Review each payload before it is sent; answer no and nothing is sent.
- Revoke your token on the website at any time, or uninstall the plugin.

## Contact

Questions or concerns about this policy: open an issue at https://github.com/0xneves/merge-conflict-plugin/issues.
