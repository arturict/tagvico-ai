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

The script builds the image on your machine (about two minutes), stops Tagvico, copies your data
into a `tagvico-backup-…` folder and compares the copy with the original. Then it starts the Blood
version and waits until it answers. It finds the real volume through Docker, also when the
container was removed. If anything goes wrong on the way, the version that ran before runs again
and the script says what happened. `.env` is changed only at the very end and in one step, so it
is always either the old or the new one.

The copy contains your keys, so keep it private and delete it when you no longer need it.

**One more step:** sign in to Tagvico and confirm that no other Tagvico works on the same
Paperless. Until then the Blood version only reads. After that, and after every start, it checks
for a little over a minute before it writes; the page says so.

## Change back

```bash
/path/to/tagvico-source/scripts/switch-version.sh node
```

That is all. Everything you did in the Blood version is there. If the current version does not
answer, the Blood version runs again. `status` instead of `node` shows which version is set.

There is one case in which the script refuses. If you changed the Paperless address and nobody has
said yet whether it is the same Paperless, only a current version newer than 3.5.1 waits for that
answer. An older one would write to the new Paperless with the records of the old one. Then nothing
is changed, and you have three ways on: answer the question in Tagvico, set the old address again, or
update the current version first.

To go back to a copy, run this in the same folder. It replaces everything Tagvico has stored
since:

```bash
docker compose stop tagvico-ai
docker compose run --rm -T --no-deps --entrypoint sh tagvico-ai \
  -c 'find /app/data -mindepth 1 -delete && tar -x -C /app' < tagvico-backup-…/data.tar
docker compose up -d
```

Without the script: put `COMPOSE_FILE=docker-compose.yml:docker-compose.blood.yml` in `.env` and run
`docker compose up -d --build`. To go back, remove the line and run `docker compose up -d`, but not
while Tagvico asks whether the Paperless is the same one; only the script checks that for you. If your
Compose file is somewhere else, copy `docker-compose.blood.yml` next to it and also set
`TAGVICO_SOURCE` to the checkout.

## Only one version may write

**The data folder** is locked by the operating system. The current version and the Blood version
use the same lock file, `.tagvico.lock`, and the second one refuses to start. This covers the
normal case, where you change between the versions with one folder. Releases up to 3.5.1 do not
know the lock. The Blood version notices them when it starts, because they keep the database open;
if you start such a release later on the same folder, nothing stops it.

The current version has to start everywhere, also on systems without file locks. There, two small
files take the place of the lock. The Blood version leaves `.tagvico-blood.running` while it runs, and
a current version without a lock leaves `.tagvico-no-lock` for good. Each one writes its own file
first, then looks for the other one, and does not start if it is there. After a crash or a change of
system you may have to delete one of them; the message at the start says which, and that you should
first make sure that the other version is stopped.

**One data folder belongs to one Paperless.** What Tagvico stores names documents by number, and the
same number is another document in another archive. If you change the Paperless address, both versions
stop all work with documents and ask the owner whether this is the same Paperless as before.

- *Same Paperless, new address:* everything stays.
- *A different Paperless:* Tagvico first saves and checks a copy of its database,
  `documents.db.before-new-paperless-….bak` in the data folder. Then everything about documents starts
  empty. Users, settings and prompts stay. The page says how to go back to the copy.

Every answer ends what is still open from before: a page or a program that was loaded earlier gets
409 instead of changing a document. Scripts send the `X-Tagvico-Connection` header they got with a
record back with every change (or `connection` in the JSON body). `/api/scan/now` works without it.

While the question is open, the Blood version sends nothing to Paperless or to a model, and changes no
record because of a request. Only its start still tidies up its own unfinished work, in the database:

- suggestions that were being prepared (`staging`) become `failed`, and those that were being applied
  (`applying`) are `pending` again;
- `processing_status` entries that say `processing` become `failed`;
- tables that are missing are created: `paperless_identity`, `tag_exceptions` and
  `tag_ai_assignments`.

**Paperless** can be shared by installations with different folders. Here the rules are:

- The current version does nothing about this. It never creates, renames or deletes anything in
  Paperless for it, and it starts as it always did.
- **The Blood version cannot see a current version with another folder.** Nobody can from the
  outside. That is why it asks you once, and only reads until you confirm. It asks again when
  the folder is copied. If your answer is wrong, or you start another
  Tagvico later, both will write.
- Blood versions can see each other. Before it writes, each one creates an empty tag in Paperless,
  `tagvico-blood-lease <32 characters> <time>`, waits 75 seconds, and writes only if no other such
  tag is valid. The second one goes on reading and takes over when the first one stops.
- It looks at its tag every 10 seconds. If it cannot, or cannot renew it, it stops writing within
  30 seconds at the latest, and goes on when it can prove its claim again. A request that is
  already on its way at that moment is finished.
- It changes or deletes only tags with a number it made itself and wrote down in this data folder,
  and never one that is on a document. Other tags stay as they are, whatever their name.
- After a crash the tag stays, but is valid for 5 more minutes at most. The next start from the
  same folder removes it.

The Paperless user of the Blood version has to be allowed to see, create, change and delete tags.
A copy of a whole disk or virtual machine looks like the same folder and keeps your confirmation,
so do not start it while the original still works.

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
