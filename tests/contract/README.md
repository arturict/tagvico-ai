# Checks for both versions

Three sets of checks that look at Tagvico only from the outside.

- `contract.test.mjs` sends the same HTTP requests to whatever version answers at
  `CONTRACT_BASE_URL`. It needs a fresh Tagvico that is not set up yet, started with
  `ALLOW_REMOTE_SETUP=yes` and `IGNORE_TAGS="Contract private"`. Tagvico reaches Paperless through a small relay in `archive.mjs`,
  which counts the changes and can lose an answer or shorten a list.
- `switch.test.mjs` starts both versions itself. It takes one data folder from the current version
  to Blood and back, checks that only one of them gets the folder, with and without file locks, that
  one answer about the Paperless counts for both, and tries the rules by which Blood may write. Build both first: `pnpm build` and `blood/target/tagvico` (or set
  `CONTRACT_BLOOD_BIN`).
- `switch-script.test.mjs` runs `scripts/switch-version.sh` on real containers, in both directions
  and with failures on the way. It needs Docker and an image of the current version in
  `SWITCH_NODE_IMAGE`, and no Paperless. For the way back to an old version it pulls the released
  image 3.5.1, or uses `SWITCH_OLD_IMAGE`.

The first two use the throwaway Paperless of `docker-compose.e2e.yml` and **delete everything in
it**. They refuse to work with a Paperless that does not have its test account. The AI endpoint is
a fake one in `fake-ai.mjs`; no key and no request leaves the machine.

The checks need a current version with pull request #85. Until that is in `main`, CI merges it into
its checkout first; do the same on your machine:
`git merge 74018dd85643344e82e2c56d57ce47f8744bdb37` on a branch you throw away.

```bash
docker compose -f docker-compose.e2e.yml up -d --wait paperless-ngx
CONTRACT_BASE_URL=http://localhost:3000 node --test tests/contract/contract.test.mjs
node --test tests/contract/switch.test.mjs
docker build -t tagvico-switch-node . && node --test tests/contract/switch-script.test.mjs
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `CONTRACT_BASE_URL` | Tagvico, as the checks see it | `http://localhost:4310` |
| `CONTRACT_PAPERLESS_URL` | Paperless, as the checks see it | `http://localhost:4311` |
| `CONTRACT_AI_PORT` | Port of the fake AI; the relay uses the next two | `4399` |
| `CONTRACT_APP_HOST` | The machine of the checks, as Tagvico sees it | `localhost` |
