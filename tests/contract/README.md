# Checks for both versions

Two sets of checks that look at Tagvico only from the outside.

- `contract.test.mjs` sends the same HTTP requests to whatever version answers at
  `CONTRACT_BASE_URL`. It needs a fresh Tagvico that is not set up yet, started with
  `ALLOW_REMOTE_SETUP=yes`.
- `switch.test.mjs` starts both versions itself. It takes one data folder from the current version
  to Blood and back, and checks that the two never run at the same time. Build both first:
  `pnpm build` and `blood/target/tagvico` (or set `CONTRACT_BLOOD_BIN`).

They use the throwaway Paperless of `docker-compose.e2e.yml` and **delete everything in it**. They
refuse to work with a Paperless that does not have its test account. The AI endpoint is a fake one
in `fake-ai.mjs`; no key and no request leaves the machine.

```bash
docker compose -f docker-compose.e2e.yml up -d --wait paperless-ngx
CONTRACT_BASE_URL=http://localhost:3000 node --test tests/contract/contract.test.mjs
node --test tests/contract/switch.test.mjs
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `CONTRACT_BASE_URL` | Tagvico, as the checks see it | `http://localhost:4310` |
| `CONTRACT_PAPERLESS_URL` | Paperless, as the checks see it | `http://localhost:4311` |
| `CONTRACT_APP_PAPERLESS_URL` | Paperless, as Tagvico sees it | same |
| `CONTRACT_AI_PORT` | Port of the fake AI | `4399` |
| `CONTRACT_APP_AI_URL` | Fake AI, as Tagvico sees it | `http://localhost:4399/v1` |
