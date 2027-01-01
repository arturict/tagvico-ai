# Project status

**Status:** stable v3. The latest stable release is `3.6.0`.

## Stable v3 contract

Tagvico AI v3.0.0 established the accountable action and approval layer for the
stable, reviewable Paperless-ngx workflow. The v3.4.0 release repositioned the
product around the Action Center, added the Discord companion bot, made both
family bots proactive and hardened, and pinned the Paperless-ngx REST API
version. v3.4.1 was a dependency-security patch (a critical Next.js remote code
execution advisory and other high/critical `npm audit` findings). v3.5.0 added
Sign in with ChatGPT (ChatGPT plan provider), a chat-first start page with a
Needs you page and per-person pages, a Channels settings tab, and a redesigned
interface. v3.5.1 was a security and maintenance patch with a
faster chat start and clearer setup errors. The current v3.6.0 release makes
scans and the idle server leaner, updates the AI models, and ties a data folder
to one Paperless. It adds two small tables and keeps the schema version, so
v3.5.1 still starts on the same folder. All of them keep the v3 compatibility
contract. A rewrite in the Blood language ships in the repository as a
pre-alpha; it is not part of this contract. The following are commitments for the complete v3
release line:

- Existing v2 and v3 data volumes are upgraded with versioned, idempotent SQLite
  migrations and a pre-migration database backup.
- Canonical `TAGVICO_*` environment variables, port `3000`, `/app/data`, and
  the documented setup, login, health, review, history, and settings workflows
  remain supported throughout v3.
- Stable upgrades do not intentionally discard the local admin account,
  settings, processing history, review queue, or original metadata snapshots.
- Paperless data is accessed only through the official Paperless REST API.
  Since v3.4.0 every request pins REST API version 9, which Paperless-ngx
  2.16 through 3.x serve; the supported minimum is therefore Paperless-ngx
  2.16.0. Setup reports older instances explicitly.

The household, Action Case, checklist, approval, and encrypted member-token
records introduced by schema v5 are also preserved through compatible v3
upgrades. Breaking changes to these contracts require a new major version.

As of v3.4.0 (unchanged through v3.5.0), OCR rescue, the ChatGPT-via-Codex (legacy) adapter, the
GitHub Copilot adapter, and OpenAI Flex/Batch modes are in **maintenance
mode**: they remain fully supported and receive bug and security fixes for
the entire v3 line, but gain no new capabilities and are removal candidates
for v4. See [`v4-plan.md`](v4-plan.md).
Provider model names, prices, quotas, and account entitlements remain controlled
by the provider and can change independently of Tagvico.

## Recommended deployment policy

- Check the [GitHub releases page](https://github.com/arturict/tagvico-ai/releases)
  before installing or upgrading. The current recommendation is to pin
  `ghcr.io/arturict/tagvico-ai:3.6.0` rather than `latest` for explicit change
  control and unambiguous rollback.
- Back up the complete `tagvico_ai_data` volume before every upgrade.
- Start in **Review first** and test representative, non-sensitive documents
  before enabling Automatic mode.
- ChatGPT plan access (Sign in with ChatGPT) is an OpenAI preview: it counts
  toward the plan's usage limits and is not an API SLA. The older Codex adapter
  remains experimental and account-specific.
- Keep anonymous installation analytics disabled unless you explicitly choose
  to share the locally previewed aggregate heartbeat.

## Security and support

Report reproducible bugs through the
[issue tracker](https://github.com/arturict/tagvico-ai/issues) after removing
credentials, private URLs, document contents, and personal information.
Security issues must not be filed publicly; follow
[`SECURITY.md`](../SECURITY.md).

Release-specific upgrade and rollback instructions are available on the
[GitHub releases page](https://github.com/arturict/tagvico-ai/releases) and in
the [versioned v3 documentation](https://tagvico.arturf.ch/docs/).
