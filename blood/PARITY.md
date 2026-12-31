# What the Blood version can do

Compared with Tagvico 3.5.1. "Both" means the same black-box check in `tests/contract` passes
against both versions, with a real throwaway Paperless-ngx 2.20.15 and a fake AI endpoint. Anything
that is missing answers HTTP 501 with "… is not available in the Blood version yet", or 404 for
pages.

| Area | State | Tested |
| --- | --- | --- |
| Setup, once, with checks of Paperless and the AI model | works | both |
| Sign-in, protected cookie, limit on guesses, sign-out | works | both |
| Sign-in with a six-digit code (MFA) | works for accounts that have it; cannot be turned on here | Blood unit test only |
| Settings: Paperless, provider, automation, tags, API key | works | both |
| Settings: tag groups, custom fields, system prompt | respected and accepted by the API, no form in the page | partly |
| Scan now, review queue, apply, reject | works | both |
| Scheduled scans | works, schedule in UTC | Blood unit test only |
| Automatic mode (apply without review) | works | both |
| Lost answers, incomplete lists, unreadable model answers, a change to Review first or to another Paperless during the analysis, unclear amounts and dates, sign-ins at the same time | handled as described below | Blood; the same checks wait for #85 in the current version |
| History, details, undo, rescan, failed and ignored documents | works | both |
| Actions with steps, assignment, sync with Paperless fields | works | both |
| Household profiles, roles, own Paperless tokens | works | both |
| Chat with 13 tools, changes only after approval | works, answer arrives in one piece | both (2 of the tools) |
| OpenAI-compatible endpoints | works | both |
| OpenRouter, OpenAI, Ollama, Ollama Cloud, OpenCode Go | written, same protocol | never tried against the real services |
| Health, thumbnails, scripts with `x-api-key` | works | both (key: Blood by hand) |
| One version at a time per data folder | works | both, in both directions |
| One Blood version at a time per Paperless; reads only until confirmed | works; a current version with another folder cannot be seen | two Blood versions on one Paperless |
| Changing between versions with the same data | works | node to Blood to node, and the script on real containers with failures |
| Anthropic, Azure, ChatGPT, Codex, Copilot, TypeSafe | missing | |
| Telegram and Discord bots, action reminders | missing | |
| OCR rescue | missing; its queue is kept | |
| Manual processing, tag clean-up, webhook, dashboard | missing | |
| Owner suggestions, external API lookup, flex and batch modes | missing | |
| Choosing a model per conversation | missing | |
| Telemetry, bundled documentation, API description | missing | |
| General limit of 1000 API requests per 15 minutes | missing; only sign-in is limited | |

## Careful by design

Rules that the pull request for the current version, #85, also brings. The same checks run against
both; until #85 is merged they do not count for the current version.

- A change is sent to Paperless once. Without a clear answer the document is read again: the change
  is there, or the document is marked as failed and a person looks at it.
- The connection, the write mode and the ignore list are read again after the model has answered.
- Error messages say what went wrong in Tagvico's own words, never the text of the provider.
- A list that Paperless returned only in part stops the scan.
- Only fields with a confidence between the threshold and 1 are written in automatic mode.
- Amounts and dates are stored only when the whole text is one amount or one date.
- `RESTRICT_TO_…` settings hold for every value except empty, `no`, `false`, `0` and `off`. An old
  `DRY_RUN` means automatic mode only with `false`, `0`, `no` or `off`.

Where the Blood version still behaves differently:

- Suggestions, approvals, actions and undo from before belong to the Paperless they were made with.
  After a change to a different archive they answer 409.
- Ignore tags also hold for documents a person asked to analyse again.
- Dates with a month name or with slashes are not stored; `31.12.2026` and `2026-12-31` are.
- API requests without a sign-in always get 401 as JSON, never a redirect to the sign-in page.
- `/api/scan/now` always waits until the scan is finished.
- At most eight passwords are checked at the same time; further sign-ins get 429.
- While writing to Paperless is paused, a scan answers 503 and nothing is analysed, so nothing is
  paid for.

## Measured

Both images on the same laptop (i7-1185G7, Linux), same data, one at a time, 31 December 2026.
Start time is the middle of five starts until `/health` answers and includes about a quarter second
of measuring. Response times are the middle of 100 requests, one after another.

| | Current version | Blood version |
| --- | --- | --- |
| Start | 4.5 s | 0.3 s |
| Memory after 90 s without use | 193 MiB | 12 MiB |
| Memory after about 1000 requests | 269 MiB | 23 MiB |
| Image, unpacked / compressed | 2.82 GB / 680 MB | 151 MB / 39 MB |
| `/health` | 6.8 ms | 1.5 ms |
| List of actions | 5.6 ms | 4.3 ms |
| Settings | 6.8 ms | 3.9 ms |
| Review queue | 8.8 ms | 2.8 ms |
| Sign-in | 3.1 s | 2.0 s |

This is not a contest between languages. The current version does much more, and its image also
contains the documentation, PDF tools and the Codex and Copilot clients. Sign-in is slow on
purpose in both: the password check is made to be expensive.
