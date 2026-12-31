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
| Automatic mode (apply without review) | works | not tested end to end |
| History, details, undo, rescan, failed and ignored documents | works | both |
| Actions with steps, assignment, sync with Paperless fields | works | both |
| Household profiles, roles, own Paperless tokens | works | both |
| Chat with 13 tools, changes only after approval | works, answer arrives in one piece | both (2 of the tools) |
| OpenAI-compatible endpoints | works | both |
| OpenRouter, OpenAI, Ollama, Ollama Cloud, OpenCode Go | written, same protocol | never tried against the real services |
| Health, thumbnails, scripts with `x-api-key` | works | both (key: Blood by hand) |
| One version at a time per data folder and per Paperless | works | both, in both directions |
| Changing between versions with the same data | works | node to Blood to node |
| Anthropic, Azure, ChatGPT, Codex, Copilot, TypeSafe | missing | |
| Telegram and Discord bots, action reminders | missing | |
| OCR rescue | missing; its queue is kept | |
| Manual processing, tag clean-up, webhook, dashboard | missing | |
| Owner suggestions, external API lookup, flex and batch modes | missing | |
| Choosing a model per conversation | missing | |
| Telemetry, bundled documentation, API description | missing | |
| General limit of 1000 API requests per 15 minutes | missing; only sign-in is limited | |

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
