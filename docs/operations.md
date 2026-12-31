# Operations and recovery

The `/operations` page combines OCR rescue, terminal failures, and graceful scan cancellation.

## OCR configuration

```dotenv
OCR_ENABLED=yes
OCR_PROVIDER=mistral # mistral, compatible, or ollama
OCR_API_URL=https://api.mistral.ai/v1
OCR_API_KEY=replace-me
OCR_MODEL=mistral-ocr-latest
OCR_MAX_PAGES=20
OCR_TIMEOUT_MS=120000
```

For local providers, set `OCR_PROVIDER=ollama` for `/api/chat` or `OCR_PROVIDER=compatible` for `/v1/chat/completions`. PDF pages are rendered inside the container with Poppler and processed sequentially.

Additional controls:

```dotenv
MIN_CONTENT_LENGTH=10
AI_MAX_RETRIES=3
IGNORE_TAGS=never-ai,private
TAG_CACHE_TTL_SECONDS=300
RECONCILIATION_ENABLED=yes
RECONCILIATION_INTERVAL=0 * * * *
ALLOW_REMOTE_SETUP=no
COOKIE_SECURE_MODE=auto # auto, always, or never
TRUST_PROXY=no
CORS_ORIGINS=https://tagvico.example.com
```

Interrupted OCR jobs return to `pending` at startup. Terminal failures require an explicit reset. Scheduled reconciliation removes local history, snapshots, metrics, and queue entries only after Paperless-ngx answered for that one document that it no longer exists. It does nothing when the document list is empty or incomplete.

One data folder belongs to one Paperless. Its address is stored in `documents.db` next to the records. When the configured address is another one, in Settings or in the environment, Tagvico starts but processes and writes nothing until the owner answers one question in the web UI. A signed-in owner can also answer with a request: `GET /api/paperless-connection` returns `stored`, `configured` and `connection`, and `POST /api/paperless-connection` takes `{"answer": "same" or "different", "stored": …, "address": <configured>, "connection": …}` with exactly these values; there is no default. When the entry in `documents.db` got lost, `stored` is `null` and the same question is asked. For `"different"` Tagvico first saves a checked copy as `data/documents.db.before-new-paperless-<time>.bak`. To go back, stop Tagvico, delete `documents.db`, `documents.db-wal` and `documents.db-shm`, rename the copy to `documents.db`, set the old address and start again. When the stored address cannot be read, every change is refused with HTTP 503; restore `documents.db` from a backup.

Every such answer makes a new random connection id. Pages and programs send it back with each change that names a record or carries document text, so a page from before cannot act on documents of the new Paperless. A program with the API key reads the id from the response header `X-Tagvico-Connection` of the request that gave it the record, and sends it as the same header or as `connection` in the JSON body. A missing or outdated id gets HTTP 409. The webhook, `POST /api/scan/now`, `/api/scan/stop`, `/api/reconciliation/run`, `/api/reset-all-documents`, `/api/settings/clear-tag-cache` and `/api/tag-groups` work without it, as do sign-in, settings and connection tests.

Run only one Tagvico on a data folder. Two at the same time are not supported: they do not share the scan lock.

Before schema upgrades, Tagvico checkpoints SQLite and creates a timestamped `data/documents.db.pre-migration-*.bak` file.
