# Tagvico in Blood (pre-alpha)

This folder holds a rewrite of Tagvico in [Blood](https://github.com/anomalyco/blood), the
language from Anomaly. It is a pre-alpha: use it to try things out, not for your only copy of
anything. The TypeScript version stays the default and the only one that is released.

It uses the same data folder, settings, port and address as the current version, so you can change
between the two at any time. [PARITY.md](PARITY.md) lists what works and what is missing.

## Change to the Blood version

You need Docker Compose, a checkout of this repository, and a Tagvico service called
`tagvico-ai`, as in the installation guide.

```bash
git clone https://github.com/arturict/tagvico-ai.git tagvico-source
cd /path/to/the/folder/with/your/docker-compose.yml
/path/to/tagvico-source/scripts/switch-version.sh blood
```

The script stops Tagvico, copies your data into a `tagvico-backup-…` folder, builds the image on
your machine (about two minutes) and starts it. The copy contains your keys, so keep it private and
delete it when you no longer need it. After a start, Tagvico waits a little over a minute before it
writes to Paperless; the page says so.

## Change back

```bash
/path/to/tagvico-source/scripts/switch-version.sh node
```

That is all. Everything you did in the Blood version is there. `status` instead of `node` shows
which version is set.

Without the script: put `COMPOSE_FILE=docker-compose.yml:docker-compose.blood.yml` in `.env` and run
`docker compose up -d --build`. To go back, remove the line and run `docker compose up -d`. If your
Compose file is somewhere else, copy `docker-compose.blood.yml` next to it and also set
`TAGVICO_SOURCE` to the checkout.

## Only one version may write

- **Data folder.** Each version locks `.tagvico.lock` in the data folder. The second one refuses to
  start.
- **Paperless.** Two installations with separate folders can still share one Paperless. The Blood
  version therefore leaves a small tag there, `tagvico-blood-lease …`, and removes it when it stops.
  The current version refuses to start while it sees a valid one. If the current version was there
  first, the Blood version stops before it writes anything.
- A Blood version that crashes leaves its tag behind. The tag runs out after 12 minutes.

**Limit:** releases up to 3.5.1 do not know about this. They cannot be warned about, so do not
point one at the same Paperless while the Blood version runs. `switch-version.sh` stops the old
container first, so a normal switch is not affected.

## What is different

- The interface is a small page of its own (`web/`), without Node.js.
- Chat answers appear when they are complete, not word by word.
- Schedules use UTC.
- HTTPS addresses must support TLS 1.3 and IPv4; that is all the official Blood library offers
  today. Plain HTTP in your own network works.
- Blood calls its own cryptography and TLS unaudited. A crash inside the language stops the whole
  process; Docker starts it again.

## Work on it

The compiler version is pinned in `package.blood` and, with checksums, in `Dockerfile`. Only the
official compiler, its standard library and its `http` and `tls` packages are used, plus the
system's `libsqlite3` (storage) and `libcrypt` (bcrypt passwords).

```bash
docker build -f blood/Dockerfile .                       # from the repository root
docker build -f blood/Dockerfile --target build -t tagvico-blood-build .
docker run --rm tagvico-blood-build /opt/blood/blood test
```

The checks that run against both versions are in [`tests/contract`](../tests/contract/README.md).
