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
is always either the old or the new one. Other files in the folder stay as they are, whatever their
name.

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

The script refuses to go back to version 3.5.1 or older in two cases, because only newer ones know
about them. Nothing is changed then, and updating the current version first always helps.

- You changed the Paperless address and nobody has said yet whether it is the same Paperless. 3.5.1
  would write to the new Paperless with the records of the old one. Answer the question in Tagvico, or
  set the old address again.
- You said that it is a different Paperless, and your Compose file or `.env` still sets an API key or a
  bot account from before. 3.5.1 would accept it again. Set a new one.

To go back to a copy, run this in the same folder. It replaces everything Tagvico has stored
since:

```bash
docker compose stop tagvico-ai
docker compose run --rm -T --no-deps --entrypoint sh tagvico-ai \
  -c 'find /app/data -mindepth 1 -delete && tar -x -C /app' < tagvico-backup-…/data.tar
docker compose up -d
```

Files that the script makes: a folder `tagvico-backup-…` for each change to Blood, the image
`tagvico-ai:local-blood`, and for a moment a copy of `.env` beside it under a new name.

Without the script: put `COMPOSE_FILE=docker-compose.yml:docker-compose.blood.yml` in `.env` and run
`docker compose up -d --build`. To go back, remove the line and run `docker compose up -d`, but not in
the two cases above; only the script checks them for you. If your
Compose file is somewhere else, copy `docker-compose.blood.yml` next to it and also set
`TAGVICO_SOURCE` to the checkout.

## Only one version may write

**The data folder** is locked by the operating system. The current version and the Blood version
use the same lock file, `.tagvico.lock`, and the second one refuses to start. This covers the
normal case, where you change between the versions with one folder. Releases up to 3.5.1 do not
know the lock. The Blood version notices them when it starts, because they keep the database open;
if you start such a release later on the same folder, nothing stops it.

It does not matter how the folder is written in `TAGVICO_DATA_DIR`: spaces at the ends, a relative
path, a slash at the end, a symbolic link and an empty value lead to the same lock. If the variable
is set in an `.env` file instead of the container's settings, the current version locks that folder as
well. The Blood version refuses to start when `data/.env` names another folder, and says so.

Three things the lock cannot see: `documents.db` itself being a link or a mount into another folder,
a copy of the folder, and a current version started without `scripts/start-production.js` (as
`pnpm dev` does) after the Blood version. None of them happens with the containers from the guide.

The current version has to start everywhere, also on systems without file locks. There, two small
files take the place of the lock. The Blood version leaves `.tagvico-blood.running` while it runs, and
a current version without a lock leaves `.tagvico-no-lock` for good. Each one writes its own file
first, then looks for the other one, and does not start if it is there. After a crash or a change of
system you may have to delete one of them; the message at the start says which, and that you should
first make sure that the other version is stopped.

One gap is left, at the very first start of the Blood version on a folder. If the current version can
neither lock that folder nor create a file in it, the Blood version can only notice it by its open
database. When both start at the same moment, before that database is open, both can run. So stop the
current version before you start the Blood version for the first time; the script does that for you.

**One data folder belongs to one Paperless.** What Tagvico stores names documents by number, and the
same number is another document in another archive. If you change the Paperless address, both versions
stop all work with documents and ask the owner whether this is the same Paperless as before.

- *Same Paperless, new address:* everything stays.
- *A different Paperless:* Tagvico first saves and checks a copy of its database,
  `documents.db.before-new-paperless-….bak` in the data folder. Then everything about documents starts
  empty. Users, settings and prompts stay. The page says how to go back to the copy.

After "a different Paperless", the API key and the Paperless tokens of people and bots from before are
refused for good, in both versions. The page shows a new API key once. If the key comes from the
settings of your container, set a new one there. People add their token again under Household. The
Blood version has no bots, but it also takes the old tokens out of their lists, so that they do not work
again after you change back.

Every answer ends what is still open from before: a page or a program that was loaded earlier gets
409 instead of changing a document. Scripts send the `X-Tagvico-Connection` header they got with a
record back with every change (or `connection` in the JSON body). `/api/scan/now` works without it.

While the question is open, the Blood version sends nothing to Paperless or to a model, and changes no
record because of a request. Only its start still tidies up its own unfinished work, in the database:

- suggestions that were being prepared (`staging`) become `failed`, and those that were being applied
  (`applying`) are `pending` again;
- `processing_status` entries that say `processing` become `failed`;
- tables that are missing are created: `paperless_identity`, `retired_credentials`, `tag_exceptions`
  and `tag_ai_assignments`.

Tagvico finds a changed address by itself, and it also asks when the entry in the table
`paperless_identity` is gone. It cannot notice when somebody deletes the whole table by hand. Then it
makes a new one for the address that is set, so do not do that.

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
