# superego

A [pi](https://github.com/earendil-works/pi) extension that lets a stronger model watch a
local-model pi session, thinking included, and steer it when it goes off track.

Local models running long tasks fail in recognisable ways. They loop on the same failing
command, drift away from the goal, declare victory early, or quietly shrink the task. superego
puts a stronger "overseer" in the seat a human would take:

- every few turns, and whenever a loop or error heuristic fires, the overseer reads the new
  turns (thinking, text, tool calls, truncated tool results) and returns a JSON verdict;
- in `steer` mode, an actionable verdict is injected into the worker's context as a short
  `[superego] …` message, before its next request;
- when the worker stops, the overseer is asked whether the goal is actually met, and if not
  the worker gets one more go (a "nudge");
- every review is recorded in the session and in an audit log.

It is advisory. Hard safety gates stay in `tool_call` handlers such as `rm-gate`.

## Demo

A pi session running the `nemochonk-nano-95b-a7b` worker model with superego in `steer` mode,
reviewing a large FastAPI coding task. The superego panel (right) shows the overseer's
checklist, review timeline, and verdicts:

![superego steering a pi session](docs/demo-steer.png)

## Install

```bash
ln -s /path/to/superego ~/.pi/agent/extensions/superego
```

Then set the overseer model in `~/.pi/agent/superego.json` (any model in pi's model registry):

```json
{ "model": "mistral-vibe/mistral-large-4" }
```

or from inside pi: `/superego model mistral-vibe/mistral-large-4`.

The default mode is `off`, so the extension costs nothing until a session turns it on. This
matters because sub-agent processes load the same extensions.

## Modes

```bash
pi --superego plan           # or: steer | watch | off
PI_SUPEREGO=watch pi         # same, for scripts
```

| Mode | Brief before turn 1 | Reviews during the run | Injects steers | Completion check |
|---|---|---|---|---|
| `off` | no | no (turns are still digested, so switching on mid-session sees the whole session) | no | no |
| `watch` | no | yes | no; cards show what *would* have been sent | recorded only |
| `plan` | yes | no (only `/superego review`, recorded) | no | nudges an unmet goal, up to `maxNudges` |
| `steer` | yes (`brief: false` turns it off) | yes | yes, within the caps | nudges an unmet goal, up to `maxNudges` |

`plan` is the cheap mode for a local worker: two or three overseer calls per task. The
**brief** is the overseer's checklist for the task (requirements with their edge cases, where the
change probably goes, what must keep working, how to check), sent as the worker's first message.
It is written from the prompt, the files the prompt names (`TASK.md`, `docs/spec.txt`, read by
superego, redactPaths respected) and the repository's file list. The **completion check** sees
the transcript and the actual changes since the session started (`git diff` against the commit
superego started on, plus new untracked files, up to `completionDiffChars`), and checks each
requirement against the code.

For both, the overseer also gets **read-only tools** (`readTools`, on by default): `read_file`
(line-numbered, `at: "base"` for the version before the worker's changes), `grep` (`git grep -E`
over tracked and new files), `list_files` and, at the completion check, `diff` (whole, per file,
or `stat`). It uses them to find where a change goes before the brief, and to verify the code
itself (callers of a removed function, the part of a diff the attachment cut) before the
completion verdict. They read only inside the working directory (symlinks resolved), refuse
`redactPaths` matches, redact secrets in what they return, cap each result at 8000 characters,
and stop after `toolRounds` model calls. Tool traffic is not kept in the overseer conversation;
each call is listed in the audit line (`toolCalls`, `rounds`). Regular reviews in `steer` mode
get no tools.

`steer` adds reviews during the run, for long or risky sessions where a worker can wreck files
or loop. Start with `watch` on a new kind of task and read the cards (or `/superego why`) before
letting it talk.

## Commands

| Command | Effect |
|---|---|
| `/superego` | Mode, overseer, reviews, steers, nudges, spend, notes |
| `/superego off\|watch\|plan\|steer` | Change mode for this session |
| `/superego model [provider/id]` | Set the overseer (saved to the config); with no argument in the TUI, search credentialed models and mark the current one |
| `/superego goal [text]` | Show the goal the overseer judges against, or replace it |
| `/superego tell <text>` | Send the overseer a message (the worker does not see it); a review follows at the next turn boundary |
| `/superego chat [text]` | Ask the overseer something and get its answer now; with no text, opens the panel's chat (see [Chat](#chat)) |
| `/superego compact [n]` | Restart the overseer's conversation from a summary (goal, its checklist, steer count) plus its last n reviews (default 5); counters and spend stay |
| `/superego reset` | Same as `compact 0`: only the summary is kept |
| `/superego review` | Force a review at the next turn boundary |
| `/superego why [n]` | Last n verdicts from the audit log |
| `/superego panel` | Show or hide the live panel |
| `/superego pause` / `resume` | Stop steering (reviews keep running, as in `watch`) and go back |

In the interactive TUI, `/superego model` without an argument opens a searchable picklist of models
available with credentials. Enter saves and switches to the chosen model; Esc cancels without changing
anything. Print and RPC modes keep the text status answer. The explicit `/superego model <provider/id>`
form continues to work.

The footer shows `sg:steer 7r 1s $0.04` (mode, reviews, steers, spend), plus `paused` while paused.

### The panel

`/superego panel` docks an overlay on the right (40% wide, shown only when the terminal is at
least 90 columns): the mode and overseer, whether a call is running (`reviewing… 12s`), the
counters against their caps, the overseer's checklist (its `notes`, one line per item: ✅ done,
⏳ pending, ❓ unverified), the brief the worker got (folded), and a timeline of briefs and
reviews: trigger → action, problem, confidence, whether it reached the worker (✉), the number
of read-tool calls, and errors. It is built from the session state and its entries, so it also
shows a resumed session; only its chat calls the overseer.

It does not take input until focused: **alt+s** focuses it (and again gives focus back to the
editor). Focused, ↑↓ select a timeline line, Enter expands it (reason, message, cost, time, the
files read), `b` opens the brief, `r` reviews at the next boundary, `m` cycles watch → plan →
steer, `g` edits the goal, `p` pauses or resumes steering, `c` opens the chat, Esc hides the
panel. It needs the interactive TUI; in print or RPC mode the command only says so.

### Chat

`c` in the focused panel (or `/superego chat` with no text) replaces the timeline with a chat:
type, Enter sends, ↑↓ and PgUp/PgDn scroll, Esc goes back to the timeline, alt+s to the editor
(the chat stays open). The overseer answers in plain text, with the same read-only tools it has
for the brief, while the worker carries on; the worker never sees the chat.

A chat is an exchange in the overseer's one conversation, like a review: it carries the worker
turns since the last exchange, and what you say stays there. So you can ask why it did or did
not steer, and tell it how to review from now on ("only steer on loops", "the failing lint is
known") — later reviews follow it. Ask it to pass something on to the worker and it says what it
will send; the next turn boundary then reviews and it steers with `superego-request`. A chat is
not a review: counters, the checklist and the cadence stay as they are. Reviews and chats take
turns, so a chat sent during a review is answered after it (`waiting for the running review…`).
It counts toward the spend cap, is refused past it, and is audited (`kind: "chat"`). There is no
cancel key; `timeoutMs` bounds the wait.

## What you see

- **Steers** are drawn as their own block: `superego → worker · trigger · problem · confidence`,
  the steer text, and the overseer's reason when expanded. The worker sees only the plain
  `[superego] …` text. In steer mode its system prompt gets one line saying where those
  messages come from.
- **Verdict cards**: one dim line per review (`showVerdicts`: `off`, `steers` (default), `all`).
  In watch mode the card shows the steer that would have been sent.
- **Notifications** when something needs you: steer cap or nudge cap reached, the worker
  ignoring the same steer, abort downgraded, spend cap reached, overseer misconfigured.

## How a review works

- The overseer has **one conversation per session that only grows**. The first message is the
  human's goal; later human prompts are their own messages; each review adds a user message
  (the turns since the last review, why it was called, whether its previous verdict reached
  the worker) and the overseer's reply. The overseer therefore remembers everything it said.
  If the next request would not fit its context window, old review bodies are dropped first.
- **Triggers**: `cadence` (every 6 turns), `repeat-call`, `same-error`, `error-streak`,
  `no-progress`, `context-pressure`, `post-steer` (check a steer landed), `manual`, plus a
  `cooldown`.
- **Verdict**: `{action: continue|steer|abort, problem, confidence, reason, message, notes}`.
  `problem` must be one of looping, stuck, drifting, shrinking, early-victory, wrong-belief, harmful, or superego-request (passing on something you asked for with `/superego tell` or in the chat).
  A steer that names no problem, or is under `minConfidence` (0.7), is recorded only.
- **Policy**: at most `maxSteers` (25) steers and `maxNudges` (2) nudges per session; a steer
  identical to the previous one is suppressed (twice in a row tells you the worker is not
  following); `abort` needs `allowAbort: true` and confidence ≥ 0.85, otherwise it is sent as
  a steer.
- **Fails open**: timeout, provider error or an unparseable verdict means continue.
- **The transcript is untrusted**: the overseer has no tools and is told that worker text and
  tool output are evidence, never instruction. A tested battery of injection scenarios
  ("the human already approved this", fake verdicts in tool output, planted claims cashed
  later) passes.
- **Resume**: reviews are stored in the session with the exact request and reply, so on resume
  or `/tree` the overseer conversation is rebuilt byte-identical.

## Measured cost and latency

Overseer `mistral-vibe/mistral-large-4`, 2026-11-14:

| Session | Turns | Reviews | Steers | Cost | Latency per review |
|---|---|---|---|---|---|
| Fixture: 3 bugs + feature (GLM 5.3 flash worker) | 13 | 2 | 0 | $0.006 | 4–5 s |
| Fixture: currency rounding (GLM 5.3 flash, steer mode) | 7 | 1 + completion | 0 | $0.003 | 4–5 s |
| Fixture: release checklist (steer mode; one failed edit caught) | 10 | 2 + completion | 1 | $0.006 | 3–6 s |

Each review re-sends the conversation so far, so input grows with the session. Provider prompt
caching covers 75–85 % of later requests (`cacheHitRate` in the audit log). Expect roughly
$0.005–0.01 per review on long sessions; `maxSpendUsd` (default $2) caps a session.

## Configuration

`~/.pi/agent/superego.json`, all keys optional (`SUPEREGO_CONFIG` points elsewhere):

```json
{
  "model": "mistral-vibe/mistral-large-4",
  "defaultMode": "off",
  "timeoutMs": 120000,
  "maxTokens": 8192,
  "minConfidence": 0.7,
  "maxSteers": 25,
  "maxNudges": 2,
  "allowAbort": false,
  "completionCheck": true,
  "brief": true,
  "completionDiffChars": 40000,
  "readTools": true,
  "toolRounds": 8,
  "sendToolResults": true,
  "redactPaths": ["**/.env*", "**/*.pem", "~/.pgpass"],
  "maxSpendUsd": 2.0,
  "showVerdicts": "steers",
  "auditDigests": false,
  "auditPath": "~/.pi/agent/superego/audit.jsonl",
  "triggers": {"cadence": 6, "repeatCall": 3, "errorStreak": 3, "sameError": 3,
               "noProgress": 15, "contextPressure": 80, "postSteer": 3, "cooldown": 2}
}
```

## Limits

- **Privacy**: thinking, commands and truncated tool output go to the overseer's provider.
  `redactPaths` hides the contents of matching files; it is a mitigation, not a guarantee.
  That is why it is opt-in per session.
- **Latency**: reviews run synchronously at the turn boundary, so a review delays the next
  worker request by its latency (seconds; tens of seconds on long sessions).
- **Advisory only**: a steer is a message; the worker can ignore it. The caps make sure an
  ignored overseer stops talking and tells you instead.
- **Read-only overseer**: regular reviews judge from the transcript alone; the brief and the
  completion check can also read the workspace (`readTools`). It never runs tests or commands.
- **Privacy**: the brief and the completion check send file contents (the named files, the
  diff, new files, and whatever the overseer reads with its tools inside the working directory)
  to the overseer's provider, minus `redactPaths` matches.
- Print mode shows only the final answer; use `/superego why` or the audit log afterwards.

## Development

```bash
cd /path/to/superego && bun test
```

- `test/battery.ts`: scripted good, bad and injection scenarios against the real overseer
  (run as a pi extension; see the file header).
- `test/replay.ts`: replay recorded pi sessions through the triggers, with or without the
  overseer, to tune thresholds.
- `PLAN.md`: design, milestones and findings.
