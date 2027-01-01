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
| Automatic mode; what the model is not sure of waits for review | works | both for sure values; Blood for the rest |
| Lost answers, incomplete lists, unreadable model answers, a change to Review first or to another Paperless during the analysis, unclear amounts and dates, edits by a person at the same moment, sign-ins at the same time | handled as described below | both |
| History, details, undo, rescan, failed and ignored documents | works | both |
| Actions with steps, assignment, sync with Paperless fields | works | both |
| Household profiles, roles, own Paperless tokens | works | both |
| Chat with 13 tools, changes only after approval | works, answer arrives in one piece | both (2 of the tools) |
| OpenAI-compatible endpoints | works | both |
| OpenRouter, OpenAI, Ollama, Ollama Cloud, OpenCode Go | written, same protocol | never tried against the real services. Filing with Ollama: both, with a fake Ollama |
| Health, thumbnails, scripts with `x-api-key` | works | both (key: Blood by hand) |
| One version at a time per data folder, with and without file locks | works | both, in both directions, and 120 starts at the same moment |
| One Paperless per data folder: with another address everything stops until the owner answers | works | both, and one answer counts for both |
| A change says for which Paperless it was made; old pages, approvals and late answers get 409 | works | both |
| After "a different Paperless": old API key and tokens stay refused, a new key is shown once | works | both, and after changing the version in either direction |
| While the question is open: tokens of people are not checked, sent or stored, and the list of Paperless users is not loaded | works | both |
| Ignore and trigger tags of any owner, tags nobody can see | works | both |
| One Blood version at a time per Paperless; reads only until confirmed | works; a current version with another folder cannot be seen | two Blood versions on one Paperless |
| Changing between versions with the same data | works | node to Blood to node, and the script on real containers with failures |
| Anthropic, Azure, ChatGPT, Codex, Copilot, TypeSafe | missing | |
| Telegram and Discord bots, action reminders | missing; their account lists are kept, without tokens of an earlier Paperless | lists: node to Blood to node |
| OCR rescue | missing; its queue is kept | |
| Webhook | missing, always answers 501; so its `url` is not compared with the Paperless address either | both (different answers) |
| Manual processing, tag clean-up, dashboard | missing | |
| Owner suggestions, external API lookup, flex and batch modes | missing | |
| Choosing a model per conversation | missing | |
| Telemetry, bundled documentation, API description | missing | |
| General limit of 1000 API requests per 15 minutes | missing; only sign-in is limited | |

## Careful by design

Rules that both versions follow since pull request #85. The same checks run against both.

- One data folder belongs to one Paperless, written down in the table `paperless_identity` of
  `documents.db` with a random connection id. With another address in Settings nothing is read from
  Paperless, sent to a model or changed; the API answers 409 until the owner has answered whether it
  is the same Paperless. If the entry got lost, the owner is asked too. If it cannot be read, the API
  answers 503.
- Every answer makes a new connection id. Work that started before stops: it is asked before every
  single request and in the same database statement that stores a record.
- A connection id is exactly 32 characters, `0-9` and `a-f`. If the header and the body of a request
  name different ones, it gets 409.
- After "a different Paperless", digests of the old API key and tokens stay in the table
  `retired_credentials`. They are refused wherever they come from, also from the container's settings. A token
  works again only when a person enters it again and the new Paperless accepts it.
- Numbers of suggestions and tag exceptions are random and never given twice.
- A change is sent to Paperless once. Without a clear answer the document is read again: the change
  is there, or the suggestion waits for a person.
- The address, the write mode and the ignore tags are read again after the model has answered.
- Names are looked up and created first. Then the document is read again, and the change goes out at
  once. What a person changed since the analysis stays; tags and fields are added to what is there.
- Filing with Ollama asks for a context that holds the whole request, up to `TOKEN_LIMIT`, and turns
  thinking off. The chat uses the context that Ollama is set to, 4,096 tokens by default; to change
  that, start Ollama with `OLLAMA_CONTEXT_LENGTH`.
- With a fixed list of tags, names outside it are kept in the table `tag_exceptions` when a document is
  filed in automatic mode. They are not kept with Review first, or when the model is not sure of the tags.
- In automatic mode, fields the model is not sure of wait in the inbox. No confidence, an empty one
  and zero mean the same, also for the date. If nothing is sure, the document counts as waiting,
  not as filed.
- Values that can be read in two ways are shown to a person as text and never stored: `1.234`,
  ranges, two currencies, `125 kWh`, `03/04/2026`, a month without a day.
- If the provider refuses the key or the model, the scan stops with a message and the document stays
  open. If it is away for three documents in a row, the scan stops too.
- Documents with an ignore tag never go to a model, neither from a scan nor from the chat, and no
  suggestion or approval changes them. The names of the document's own tags count, whoever owns them.
  A document with a tag that the Paperless account of Tagvico cannot see is left alone as well.
- Error messages say what went wrong in Tagvico's own words, never the text of the provider.
- A list that Paperless returned in a form nobody can read stops the scan.
- `RESTRICT_TO_…` settings hold for every value except empty, `no`, `false`, `0` and `off`. An old
  `DRY_RUN` means automatic mode only with `false`, `0`, `no` or `off`.

Where the Blood version still behaves differently:

- After an uncertain change the suggestion always waits for a person, also when Paperless shows
  that nothing arrived.
- `/api/scan/now` always waits until the scan is finished; there is no `wait=false`, and
  `/api/processing-status` has no `scan`. Settings have no `ai.modelNotice`.
- While the question about the Paperless is open, stored records cannot be looked at either. The
  current version still shows them and lets people open an empty chat; it refuses changes and requests
  like Blood does.
- A list with fewer entries than Paperless says stops the scan. The current version checks the number only before it
  deletes local records, which Blood never does.
- The history filters are not sorted.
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
