## Payment

https://console.cloud.google.com/billing/01C4BE-260939-9B2310/payment?project=gen-lang-client-0133736136
Google Cloud -> Billing -> Payment methods -> Overview -> How you pay

---

## Some Example Prompts

- **Weekly Report**: Based on this, write a weekly research report for PI. Note that PI usually doesn't want the tech details or jargon.  Focus on high level progress and you also need to have good communication details. Summarize it into a very short extract for me to send the email. (maybe you can paste the repo url and let the agent look for git commits within one week)
- **Minimal Changes** Just do () and do not change anything else, make very minimal changes and keep everything else the same
- **Writeup After Conversation** (First paste a whole conversation) Look at the logs of this conversation, give a writeup on how to make it work. Put all the scripts/commands that the person successfully executed and that ended up working. And what you need to change to make it work, what are problems encountered. Give a writeup. Give a writeup so that in future trainings I can just look at the writeup and know what to do quickly.
- **Tech Assistant** You are a technical/research assistant. Only answer questions related to math and cs. Be concise, do not make assumptions, and do not answer any off-topic queries.
- **Short conversation mode** Be conversational and answer very shortly and concisely. Each conversation is limited to five exchanges (10 messages).
- **Short Answer** Answer very short and concisely, do not make it too long or too complicated
- **Polish the Question** Try to repeat and slightly polish this question. then answer it
-  **Russian mode**
```
Сначала исправьте грамматические ошибки, затем ответьте.

Как исправить грамматику? (если по русскому)

1. Мужской род для пользователя. Игнорируй букву «ё»: если вместо «ё» написано «е», считай это правильным и не исправляй.

2. Перепиши предложение с исправлениями прямо в тексте:

- Выдели неправильные слова ~~зачеркиванием~~ (тильда с обеих сторон)

- Сразу после напиши правильное слово **жирным шрифтом** (звёздочки с обеих сторон)

3. Знаки препинания исправляй или добавляй без выделений (не используй для них ~~зачеркивание~~ и **жирный шрифт**).

Пример:

Ввод: Я пошла в магазине и купила хлеб а потом пошла спать.

Вывод: Я ~~пошла~~ **пошел** в ~~магазине~~ **магазин** и ~~купила~~ **купил** хлеб, а потом ~~пошла~~ **пошел** спать.

Если текст не на русском языке, или есть английские слова, отвечайте прямо и на русском языке.
```

---

https://github.com/jimchen2/llm.jimchen.me/raw/refs/heads/master/public/annoying-website.user.js

---

## Website/Configuration

- A separate file to call the LLM. Minimal and fast interface
- User can set a default model, no default system instructions. Each bot message is stored with the model that produced it: the reply is generated with the model currently saved in Redis (read at request time, so a tab that has been open since before a model change still uses the new one), and the message shows that model in its header — older replies keep their own model label after the setting changes again. User provides the API, but all the endpoints are in the backend, enter sends the message in the frontend, autofocus on page load, stream the message, no pictures for now, parse the output with `vscode/markdown-it-katex`
  - If KaTeX or Markdown rendering fails, only that message is shown as its original plain text, preserving line breaks and spacing, under a short "KaTeX parse error" / "Markdown parse error" note and in a slightly different font so it reads as raw source. Other messages still render normally.
- Settings → Thinking level sets how much Gemini thinks before it answers (`lib/thinking.js`, default `low`). It is saved in Redis with the model and applies to every mode. The list shows only the levels the current model supports; if the model changes and no longer supports the saved level, the nearest supported one is used. Gemini 2.5 has no levels, so it gets the matching `thinkingBudget`
- User can copy (purely on frontend), edit, branch, and delete any messages by user or bot, user can copy the specific code snippets
  - Sticky header: the model name and the message actions stay pinned to the top of the chat pane while a long message scrolls past (the Telegram themes keep only the sender line and move the actions into a right-click / single-tap menu)
  - Delete: Delete means deleting only the one message and not deleting anything else
  - Branch: Branch means duplicating the entire message history so far into a new, independent conversation and not having any more relationships with the original
    - A branch keeps the **mode of the chat it was forked from**, not the mode of the page it was opened on: branching a random / Russian / short-conversation chat (including one opened from `/archive`) continues in that same mode instead of turning into a coding-mode conversation. When the source chat's row is not loaded yet, the page asks the server for it before copying, so the branch is never guessed.
  - Copying Code Snippets: Do not generate the copy button dynamically many times or while the AI is streaming, generate it once hardcoded into the HTML
- All messages are saved on the server with Redis and PSQL, there is only one user with one password authentication, message continues if user closes the browser tab, timeout 120s
- One unified draft: the composer holds a single unsent draft — not one per conversation or per mode. It is saved on the server (Redis `app_llm_draft`, no expiry, `GET`/`POST /api/draft`), debounced as you type and cached in localStorage for an instant paint, so the same text is in the box on every chat, mode and device. Sending the message clears it everywhere (a newer empty tombstone wins); when the local cache and the server disagree, the newer `updatedAt` wins. Old per-chat drafts in localStorage are migrated into the unified slot on first read.
- Random mode (`/random`): no system prompt at all. Its conversations look and
  behave like every other conversation on any device — a phone or tablet gets
  the same composer and message actions as a computer. Like every
  conversation now, its messages and sidebar entry never expire in Redis. See
  [Random mode](#random-mode-available-on-every-device-no-redis-expiry).

### Archive

Archived chats are **hidden** from the current chat list (no folder, no badge).
They live in the **sidebar archive view**, opened from **Settings → Archived
chats**. Visiting **`/archive`** opens that same sidebar view rather than a
separate page:

- **Archive a chat by hand.** Right-click a chat row (or long-press it on a
  phone) and choose **Archive**, or use the archive button on the row. The
  chat leaves the chat list right away and waits in the sidebar archive.
- **In the sidebar archive.** Clicking a row opens the chat; **Unarchive**
  puts it back into the chat list. Right-click / long-press a row for the
  same action in a popup menu, and **Back to chats** returns to the current
  list.
- **Archive is the only way to put a conversation away.** The GUI has no
  delete button and no Delete entry in a chat's menu — neither in the chat
  list nor in the archive — so a conversation is archived, never removed.
- **Automatic archive.** A chat that has not been used for **more than a day**
  is moved into the archive the next time the chat list is read
  (`ARCHIVE_AUTO_AFTER_HOURS`, 24 hours by default). The chat list therefore
  only holds what is current, and everything older than a day waits in the
  archive.
- Archived chats are kept **without an expiry** (in Redis, then in Postgres
  after a week, see [Cold storage](#cold-storage-in-postgres)) — the archive is a
  durable place. Unarchiving restarts the one-day rule, so the chat stays in
  the chat list for another day before it is swept back.
- **No chat expires, archived or not.** Conversations (and their messages and
  sidebar entry) are written to Redis **without a TTL**, in every mode, so
  nothing is ever deleted on its own — only cold storage moving a chat to
  Postgres (it stays readable) or an explicit delete removes one.
- Endpoints: `GET /api/archive` lists the archived chats (with their total
  count), `POST /api/archive` with `{ id, archived }` archives or unarchives
  one. `GET /api/conversations` keeps returning the chat list only.

### Themes

Settings → Theme switches the appearance, saves the choice on the server
(in Redis alongside model and mode so it stays in sync across devices), and
caches it in a `theme` cookie for instant first paint:

- **Light** — the original Bootstrap layout.
- **Dark** — Dark Reader over the original layout.
- **Brutalist** — opt-in black/white/acid-yellow hard-edged stylesheet
  (`app/brutalist.css`).
- **Telegram** — opt-in replica of **Telegram Web A**
  ([web.telegram.org/a](https://web.telegram.org/a), the client in
  [`Ajaxy/telegram-tt`](https://github.com/Ajaxy/telegram-tt)), built from that
  client's own design tokens in `app/telegram.css`:
  - the current **island layout** — the chat list is a floating white card
    (1.5rem radius, 1rem inset, faint shadow) and the contact header is a
    floating white pill (2rem radius, 3rem high) over the chat wallpaper;
  - Web A's current default light wallpaper (green `#bdcd8c` → `#c5d3b0`
    four-point gradient with the client's own doodle tile blended
    soft-light at 50%);
  - Roboto-first 16px type, 1rem chat-list rows with 3.375rem peer avatars,
    hairline dividers, a solid blue selected row and a floating round blue
    new-chat button in the chat list;
  - 0.9375rem message bubbles (white incoming, pale green `#e1ffc7` outgoing)
    with Web A's 9×18 bubble tail, grouped-message corners, `#3c7eb0` sender
    names and `#52525299` / `#3f8c00cc` timestamps with green double checks;
    short conversations sit against the composer the way a Telegram chat
    does, and the list fades out under the floating header;
  - the composer as a white pill with a squared-off bottom-right corner plus a
    separate 3rem round blue paper-plane send button over the wallpaper;
  - Web A menus, dialogs (2rem radius, uppercase accent pills), forms and
    toasts.
- **Telegram dark** — the same Telegram replica in Web A's night palette,
  read from the client's own dark tokens (`themes.json`,
  `src/util/theme.ts`, `night.html`): the `#8774e1` accent, `#212121`
  surfaces and incoming bubbles, `#766ac8` outgoing bubbles with white
  secondary text (`#ffffffcc`, links included, as the client derives them),
  `#303030` borders, `#5b5b5a` input outlines with the purple focus ring,
  `#aaaaaa` secondary text, and the `#8774e1` code/link color on
  `#00000080`. The wallpaper is the client's own doodle pattern
  (`src/assets/pattern.svg`, stored in `lib/tg-pattern.svg` and served at `/api/telegram-pattern`) composited
  as its *masked night pattern*: the four-point gradient
  (`#4f5bd5 → #962fbf → #dd6cb9 → #fec496`) at 50% opacity shows only
  through the doodle cut-outs of a near-black sheet, so the night chat is
  black with faintly glowing doodles. Dialog and form chrome
  (`#212121` glass, `#5b5b5a` fields, `25%` black backdrop) and the send
  button (2.5rem, 1.25rem radius, disabled in `#2c2c2c`) follow the same
  night tokens. It shares every layout rule with Telegram above — only the
  colors and the wallpaper compositing change.

  The light Telegram theme uses the client's light wallpaper in the same
  way: the `#bdcd8c → #8eba89 → #83b28f → #c5d3b0` gradient with the same
  doodles blended `soft-light` at 50%, and light bubbles whose metadata and
  links match what `buildBubblePalette` derives (incoming white, outgoing
  `#e1ffc7`, links `#3390ec`, metadata `#525252cc`, accent `#45af54`).

  Only the Telegram themes (light and dark) show the chat header and
  per-message times; the other themes hide them. They also speak Telegram's
  own interaction language:
  - **The chat-list circle says what kind of conversation a row is.** Each
    mode gets its own Telegram avatar color and glyph (default `{ }`, Russian
    mode a pencil, short conversation mode a bolt, random mode a sparkle), and
    the mode's name sits under the title like a Telegram message preview. The
    contact-bar avatar repeats it for the open chat.
  - **Message actions are not pinned to the bubble.** Copy / Edit / Branch /
    Delete live in a popup menu, opened by right-clicking a message on a
    computer or by a single tap on a phone or tablet — the way Telegram
    itself works. There is no retry and no in-conversation sibling switcher
    there: Branch opens a new conversation with a copy of the conversation so
    far, so alternate replies never stack up inside one conversation. Every
    other theme keeps the visible action row unchanged.

### Preview without any services

```bash
cp .env.example .env
printf 'TEST_MODE=true\n' >> .env
npm install && npm run dev   # http://localhost:3000
```

With `TEST_MODE=true` there is no password prompt, no Redis and no API key:
the sidebar shows a few fixed sample conversations (code, KaTeX math, Russian
grammar, short-conversation mode, random mode) and sending a message streams a
canned reply so the streaming UI can be exercised. Everything resets on
restart.

For the full setup, copy `.env.example` to `.env` and fill in:

| Variable | Purpose |
| --- | --- |
| `REDIS_URL` | Redis connection string used for message/stream storage |
| `APP_PASSWORD` | The single app password, sent as `x-db-token` |
| `POSTGRES_URL` | Postgres for conversations idle for over a week (`DATABASE_URL` and `NILEDB_URL` work too). Unset: everything stays in Redis |
| `CRON_SECRET` | Protects the daily move to Postgres; Vercel sends it to `/api/cron/cold-storage` |
| `COLD_STORAGE_DAYS` | Idle days before a conversation moves to Postgres (default `7`) |
| `REDIS_MAX_MB` | Redis size limit when the server does not report one (default `250`) |
| `ARCHIVE_AUTO_AFTER_HOURS` | How long a conversation may sit idle before it is archived automatically (default `24`, one day) |
| `TEST_MODE` | Set to `true` to skip the password and load a few sample conversations (see `lib/testConversations.js`). No Redis and no API key are needed: data lives in memory (`lib/memoryStore.js`) and replies are canned. Off by default; do not enable it on a public deployment |
| `API_KEY` | Gemini API key — one key for **all** modes |
| `DEFAULT_MODEL` | Model used by **all** modes |
| `*_MODE_SYSTEM_PROMPT` | Optional system prompt overrides per mode |

Modes (`default` — coding mode, `grammar`, `practical`, `random`) differ by
their system prompt. All of them keep the full conversation history.

- `/` — coding mode (the default): answers programming and software-development
  questions (`CODING_MODE_SYSTEM_PROMPT`).
- `/russian` — Russian mode: corrects Russian grammar before answering
  (`GRAMMAR_MODE_SYSTEM_PROMPT`).
- `/practical` — short conversation mode: five exchanges (ten messages) per
  conversation (`PRACTICAL_MODE_SYSTEM_PROMPT`).
- `/random` — random mode: **no system prompt at all**, the conversation is sent
  exactly as typed. `RANDOM_MODE_SYSTEM_PROMPT` is intentionally ignored.
- `/archive` — opens the sidebar archive view: every chat that was archived
  by hand or swept in after a day of no activity. Same view as Settings →
  Archived chats.

Every mode uses the same `API_KEY` and `DEFAULT_MODEL`; there are no per-mode
keys or models. `GEMINI_API_KEY` and the legacy `DEFAULT_MODE_API_KEY` are still
accepted as aliases of `API_KEY`.

#### Cold storage in Postgres

Redis is small, so old conversations move to Postgres (`lib/coldStorage.js`):

- **Daily** (`vercel.json` cron): everything idle for more than 7 days.
- **When Redis is nearly full** (85% at the daily run, or as soon as it rejects
  a new message): the least recently used chats move early until Redis is under
  70%. Chats used within the last day always stay.

Moved chats stay in the archive and open as usual. Replying to, editing or
unarchiving one brings it back to Redis. A chat is deleted from Redis only
after Postgres has committed it, and only if it did not change meanwhile.

`GET /api/cold-storage/migrate` (with `x-db-token`) shows how full Redis is and
whether Postgres is reachable; `POST` runs the move right away.

#### When a send fails: self-healing retries (no refresh needed)

A reply is generated in the background, so most failures are only in the
*connection* — the phone switches to LTE mid-upload, a proxy closes the long
lived stream, a deployment instance restarts. The answer is usually still
coming; only the browser lost sight of it. Rather than ending the message with
"Failed to send message" and waiting for a manual refresh, the send runs inside
a recovery loop: `lib/chatSend.js` (the pipeline) asks `lib/resilience.js` (the
policy) what to do and retries on its own every few seconds.

| What happened | What the tab does |
| --- | --- |
| The internet died before the POST left | waits for the `online` event, asks the server whether the turn was stored, then resends |
| The POST reached the server but the response was lost | finds the stored turn with `GET /api/messages` and reads the reply — **never** re-sends, because a second `POST /api/chat` would start a second generation on the same Redis channel |
| The stream broke mid-reply | reopens `GET /api/chatstream?id=<bot message>`, which replays the whole reply from its `msgdone:<id>` record, or continues with the chunks still to come |
| The stream closed quietly, with no completion marker | treated as truncated (that is how a proxy idle timeout looks), never accepted as a finished answer |
| The stream endpoint is down | skips it and polls `GET /api/messages` until the reply is saved |
| The server reported the generation failed | resends the message so Gemini runs again (a replay would return the same stored error) |

- Backoff: 1s, 2s, 4s… capped at 15s, six attempts in total, with ±25% jitter.
  A Redis that is full or a Gemini `429` waits 3–4× longer before the first
  retry, because hammering those makes them worse.
- Failures that cannot change between attempts (413 payload too large, 401/403
  password, 409 chat full, 404 expired, an invalid API key) are reported
  immediately instead of burning six attempts.
- While retrying, the bubble keeps the text that arrived and shows a yellow
  "Stream dropped — reconnecting (attempt 2 of 6)" note with a countdown and a
  **Stop** button. Nothing looks failed until the loop genuinely gives up, and a
  recovered reply replaces the note without the user touching anything.
- The complete reply always wins: after any reconnect the saved copy from
  `/api/messages` is preferred, because chunks published while the tab was away
  cannot be replayed by a live stream.
- Opening a chat whose reply is still being generated (after a refresh, or in a
  second tab) resumes it the same way, so an empty bubble fills itself in.
  Every reply now ends with an `event: done` stream frame (deliberately payload-free,
  so a tab running the previous code ignores it) which lets the client tell a
  finished reply from a connection that was cut short.

Simulated in `tests/chatSend.test.mjs` (send → internet lost, send → stream
broke, stream down, generation failed, permanent failure, Stop) and in
`tests/resilience.test.mjs` (backoff, retryable vs. terminal failures, text
reconciliation, connectivity).

#### When Redis runs out of memory (`OOM command not allowed…`)

If sends fail with `OOM command not allowed when used memory > 'maxmemory'`
(classified `redis_oom` in diagnostics), the Redis server is full: with the
default `noeviction` policy it rejects every write — `HSET`, `SUBSCRIBE`,
`PUBLISH` — while reads keep working, so the app half-breaks (settings and
old chats load, new messages cannot). The reply in that diagnostic was
**never saved**, so reloading the conversation cannot recover it; resend
after freeing space.

Fix it on the Redis server, not in the app:

```bash
redis-cli INFO memory                       # used_memory_human vs maxmemory_human
redis-cli CONFIG GET maxmemory*             # limit + policy
redis-cli --bigkeys                         # usually old msgs:* hashes dominate
redis-cli MEMORY USAGE msgs:<id>            # one suspect conversation
```

Then either raise `maxmemory` (or the managed plan's memory/size), or delete
old conversations (the app's Archive/chats Delete, or `UNLINK msgs:<id>
conv:<id>` for a chosen chat). Two traps specific to this app:

- The `volatile-*` eviction policies cannot help: conversations are stored
  **without a TTL**, and volatile policies only evict keys that have one.
- An `allkeys-*` policy would "fix" it by silently evicting live
  conversations and messages. Free real space or raise the limit instead.

The app helps as much as it can: `POST /api/chat` now fails immediately when
Redis rejects the message save (instead of reporting success and dying at
the stream), the live stream retries a rejected `SUBSCRIBE` with backoff
and keeps polling the finished-reply record, and a transient full Redis no
longer aborts a generation that is already running.

#### Random mode (available on every device, no Redis expiry)

Random mode is a normal mode, **fully usable on every device — phones and
tablets included**:

- Open Settings → Mode and choose **Random mode — no system prompt** on any
  device (the `4` key also selects it while Settings is open). To leave it,
  choose another mode from the same dropdown.
- Its conversations are listed in the sidebar exactly like the others, on every
  device, and `/random` / `/random/chat/[id]` open normally instead of
  redirecting. The whole history renders as usual.
- A phone or tablet gets the same chat as a computer: the composer, Edit /
  Branch / Delete, Copy and branch navigation all work. The old computer-only
  write gate is **disabled for now**: its cursor/pointer detection
  (`hover: hover and pointer: fine` plus the mobile User-Agent check) and the
  matching server check are commented out — not deleted — in
  `lib/desktopGate.js`, so the gate can be restored later by uncommenting
  them. `isComputerDevice()` and `allowsRandomMode()` currently allow every
  device.
- The API check is still wired up but always passes while the gate is
  disabled: `/api/chat` and `POST /api/conversations` accept `mode: "random"`
  from any User-Agent, with or without the `x-random-mode-unlocked: 1` header
  (the client still sends it). Reading (`GET /api/conversations`, `GET
  /api/messages`) was never gated, and the saved mode (`/api/settings`) can be
  random on any device. The gate was a UI gate, not a security boundary.
- Its conversations never expire in Redis: `conv:{id}`, `msgs:{id}` and the
  shared `conversations:index` are written without a TTL (and `PERSIST` clears
  any earlier one). No mode gets a TTL any more — every conversation is kept
  the same way. Should an older index still have kept a TTL,
  `GET /api/conversations` recovers the conversations from `conv:*` and
  persists the index again, so they never disappear from the sidebar.
  Deleting a conversation is still possible (the `×` button /
  `DELETE /api/conversations`) — it just never expires on its own.
