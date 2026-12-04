# Friction

Friction is a case where something went wrong for the owner while using Alfred: a correction, the same question asked again, a run that failed, a card refused. Once a day Alfred's code has a model read what the owner and Alfred said since the last reading and records each case in a private ledger. **Nothing acts on the ledger**: nothing in Alfred's behaviour changes because of it, and only the owner's tools in Alfred's chat show it ([below](#the-owners-tools)). Code: `src/friction/` (`store.ts`, `read.ts`, `generate.ts`, `schedule.ts`, `summary.ts`), `readFriction` in `src/agent/handler.ts`, the clock in `src/daily.ts`.

## What is read

- **The window.** The events after `readTo` (how far the log was read) are new; without a `readTo`, those of the last 24 hours. The 24 hours before the new part are added as context, marked as already read. The times are the events' own.
- **What is in it.** The owner's messages with time and bot (each cut to 2000 characters; the new ones numbered 1, 2, … in the order shown, the context ones with their id); Alfred's messages that have a `runId` (cut to 500, context only); and facts: runs that ended `failed`, `stopped` or `lost` (not Alfred's upkeep runs of kind `scan` or `ideas`), cancelled questions, declined cards with the card's text (an answer equal to the confirmation card's decline label), rejected ideas with reason and note. Each fact counts once, where its first event is.
- **What is not.** No tool call, tool result, fetched page or file, and no message of Alfred's code that belongs to no run: a watcher's hit carries fetched text, and a notice or a slash command's reply is not conversation. Nothing but messages and those facts is read from the log.
- **The cap.** At most 40,000 characters, so that a full reading stays well under its spend cap: one that hits the cap fails and leaves the same events to the next day. Past it the oldest context goes first, then the oldest new messages, then the oldest new facts; the log line says how many were cut. A cut new message is not read again: `readTo` still moves past it.
- **Text in the data** cannot open or close one of the prompt's tags (its `<` becomes `‹`), and the model is told that everything inside the tags is data.

## What may start a record

A record starts only from the owner's own words or from a fact in the log, never from a web page, a tool's result or Alfred's own text, which can repeat a page. The signals are `corrected`, `repeated`, `stopped`, `failed`, `declined`, `cancelled`, `rejected`, `cannot` (Alfred said he cannot; the record quotes the owner's request), `checked`, `broken-off`, `complained`, `gap` and `other`. A `gap` is something Alfred or the app cannot do yet or has built wrong (a missing ability, a design that gets in the way, a defect of the product), named in the owner's own words; it points at what to add or rebuild, while the other signals point at what Alfred should do better in a turn. A bare wish for something new is not friction unless Alfred failed at it, and none is the right answer on a good day.

## What the code checks

The call is one model call (Sonnet, no tools, no workspace, no saved session, capped at `FRICTION_BUDGET_USD`, 0.5) that returns at most 10 records. The model is also given the records of the last 30 days as id and `what`, so that it names `sameAs` instead of repeating one. Then Alfred's code decides what is kept, and the model's word is never enough:

- A record that does not fit the schema (`what` and `wanted` at most 200 characters, at most 3 quotes, at most 3 facts) is dropped; the others are kept.
- A quote names one of the **new** owner messages by its number (1, 2, … in the order shown; nothing else in the prompt is numbered that way) and the model does not copy words: Alfred's code takes them from the message. With an `excerpt` that is found in that message, whitespace collapsed, the stored quote is that stretch of the owner's message; an excerpt not found as it stands is looked for again with both sides folded by Unicode compatibility (NFKC, one code point at a time, so a match maps back to whole characters of the message), which makes a full-width mark and its ASCII form, or an ellipsis and three dots (the model often writes one for the other), equal and changes no word (curly against straight quotation marks, and the marks Unicode gives no compatibility form, such as 。 and 、, are not equated). With no excerpt, a blank one or one not found, the stored quote is the head of the message: the whole message with whitespace collapsed when it is at most 300 characters, else its first 300, which is where a reaction usually starts. The record is kept either way, and every stored quote is of at most 300 characters and a stretch of the owner's message it names, never text of the model's (`src/friction/quote.ts`). An entry whose number is not one of the new owner messages (out of range, not an integer, a message of the context) is removed, and two entries that end in the same text of the same message are one quote. The reading's log counts the entries removed (`numbers removed`), the excerpts not found (`excerpts not found`, stored as the head instead) and the excerpts found only by folding (`quotes folded`).
- A record stays only with at least one quote left or one fact among the **new** facts. A fact id that was not given is removed, and so is a `sameAs` that names no record of the last 30 days.
- The bot is taken from the message or the fact the record rests on, not from the model.
- The store writes a `sameAs` as the first record of that friction.

## Where it lives, and when it moves

`$STATE_DIR/friction.json` holds the records, kept for good, and `readTo`, and `FrictionStore` is its only writer (mode 600, written atomically). It is outside the workspace, so no agent run can read it with its file tools, and outside `workbench/`, so the workbench never serves it. The ledger quotes private conversations: no log line, error, run record, issue, PR or test holds a record, only counts and ids. Its schema is not part of the app's contract (`src/api/schema.ts`), and it appends no events. A file that cannot be read stops Alfred starting rather than being written over, as the idea store does.

`readTo` moves only in the write that stores the records, so a failed call, a shutdown or a crash leaves the same events to the next reading. With no new owner message and no new fact there is no call and no run: `readTo` moves on and the day is done.

## The daily reading

`ALFRED_FRICTION_AT` (`HH:MM`; unset or empty is off) sets the time. It is not one of the app's settings, so the owner's overrides do not change it. The clock is the idea generation's (`src/daily.ts`): checked at startup and every minute, a reading at most 6 hours late starts once and a later one is skipped, a refusal (a spend cap, a reading under way, a shutdown) leaves the day open for the next check, and the finished day is kept in `$STATE_DIR/friction-schedule.json`. `scripts/app-dev.ts` reads only with `--friction-at`.

The reading is a run of kind `scan` titled `摩擦账本`, recorded like the memory scan's, charged to the owner's day and total with the other spend, refused like an idea generation, and run beside any other run: it takes no lock. A shutdown ends it `lost`.

`node src/cli.ts friction` prints counts only (records in all, by signal, by verdict, by week, how many name an earlier one, by source, by day and by week against the runs of Alfred's chat, a record's day being that of the owner's message it quotes) and works while Alfred runs: it only reads the ledger, the run log and the event log. `node scripts/handler-smoke.ts friction` reads an invented day with the real model.

## The owner's tools

In Alfred's attended chat, and only there (never a bot's chat, a task, a revision or a subagent), two tools work on the ledger (`src/agent/friction-tools.ts`):

- `friction_review` asks the owner about up to four unmarked records, newest first, one question each, with the owner's own words the record rests on. 对 and 不对 set the verdict; 先跳过 leaves the record unmarked, and the run does not ask about it again. A typed answer marks nothing and goes back to the agent as what the owner wrote. Its result gives counts and ids only.
- `friction_add` records a case the owner names, with a required `signal` chosen by the agent from the list (`gap` for something missing or built wrong, the others for what went wrong in a turn, `other` only for what fits none): the tool's schema lists it as required with the allowed values, a call without a valid one is refused by the SDK's input validation before the handler (so before any card), and neither the tool nor the store fills one in, since an optional parameter was left out in every call made. The store's `OwnedDraft` requires it too; records already stored load as they are. Its quote must be the owner's words, whitespace collapsed and with marks folded as above, from one of their messages of the last 24 hours in Alfred's own chat (a bot's chat is not searched: an answer says whether the words were found), and both the quote and the draft's schema are checked before any card; the card and the record carry the owner's own stretch, not the agent's copy. The tool does not number messages as the reading does: the agent sees the owner's messages as conversation turns without ids, and the tool must not show it more of the owner's text than it sees today. The owner is then asked with a `新摩擦记录` card written by Alfred's code from the draft, with a line `类别：<the signal's Chinese name>` (for a gap the line `做错了：…` reads `缺的是：…`), and only a tap on 确认 stores it, with that signal: as the owner's record, counted as right, with `readTo` where it was. 不要, a typed answer and a stop store nothing.

The agent is never given a record's text, by either tool or any other: the ledger quotes private conversations, and the agent reads pages from the web.

Alfred's `start` calls one one-off step after opening the ledger (never the constructor or the `friction` command): the owner's additions stored as `other` before 2026-12-04T12:00:00Z, when an addition could not yet carry a signal, become `gap`. It writes nothing when none matches.

A verdict comes only from the owner's tap, on a review's question or on the card of a new case: no prompt and no reading sets one.
