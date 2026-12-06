# SokoSkool — School Student Trading & Social Marketplace

`index.html` is the deliverable: one self-contained file. It needs an internet connection:
accounts, profiles, listings, stories, Shorts, ratings, games, game orders, likes, comments,
notifications and chat messages all live in a Supabase project (Authentication, Postgres,
Storage and Realtime). Nothing is kept in `localStorage` and nothing is kept "in this tab
only" any more — what one student posts is a row in the database, so every other student sees
it at once and it is still there tomorrow.

## Use it

Open `index.html` in a modern browser, or put the file on any web host (GitHub Pages, Netlify,
a static site on Render…). No server code is needed.

- Permanent admin account: username **ADELTE**, password **MAB.2010**. It is created the first
  time somebody tries to log in as ADELTE; opening the page never signs in to anything.
- Students create their account from the **Sign up** tab with a username and a password. The
  username becomes `username@sokoskool.app` in Supabase Auth. Every student follows ADELTE.
- **Continue with Google**: the student signs in with a Google account, then chooses the
  username, full name and class other students will see. The username has to be free.
- **Sign in with an email code**: the student types their own email address, opens the link in
  the message (or types the code when the message shows one), then chooses a username as above.
- Google and the email link only work when the app is opened from a web address, not from a
  file on the computer, and that address has to be allowed in Supabase (items 5–7 below).
- A new installation is empty: the admin account and nothing else.

### One login per tab

The login belongs to the browser tab, not to the browser:

- a new tab, a duplicated tab and an Incognito window always open on the login screen;
- two tabs can be two different students on the same computer;
- **Log out** ends the session of that tab only. It never touches the other tabs and never
  deletes anything from the database.

Nothing is stored in `localStorage`. The session is kept in `sessionStorage` (in memory when the
browser blocks it).

### What is shared, live

| Everything | Where it is stored |
| --- | --- |
| Accounts and profiles: name, class, photo, verified badge, who they follow, online status | `profiles` |
| Listings with photo, price, discount, likes and comments | `products`, `likes`, `comments` |
| Stories (photos and videos, and who watched them) | `stories` |
| Shorts with their likes and comments | `shorts`, `likes`, `comments` |
| Seller ratings | `ratings` |
| Games shelf: the ZIP in the `files` bucket **or** shared peer-to-peer, prices and payment orders | `games`, `game_orders` |
| Notifications (like, comment, rating, follow, listing, story, Short, order, verification) | `notifications` |
| Chat messages, attachments, "… is typing", Sent → Seen | `messages`, `typing_status` |
| The admin's payment instructions | `settings` |

Every table is in the realtime publication and every change is also announced on the app's own
channel, so an open tab updates itself even if the database stream is delayed.

### Everyone, online

The **People** page (sidebar, or the people icon in the top bar) lists every account in the
project — not five suggestions — with the live presence of each one: the dot turns green within
a second of somebody opening SokoSkool, and off seven minutes after their last heartbeat, or at
once when their tab is hidden. The rail on the right shows the same list, online students first.

### Notifications, comments, likes

- Every listing card has a heart and a comment counter. Tapping the heart stores a row in
  `likes`; the counter and the heart update on every other device immediately.
- Comments are rows in `comments`, shared by listings and Shorts; the poster gets a notification.
- The bell in the top bar (and **Notifications** in the sidebar) shows the unread count and the
  list. Opening the list marks the notifications read.

### Stories — the page and the bar

Two ways to see what was shared, so nothing can hide:

- the **story bar** at the top of Home (a ring per student, your own first);
- the **Stories page** (sidebar → *Stories*): every story as a card with the author, how long
  ago it was posted and how many items that student has. Tapping a card opens the same
  full-screen viewer.

Stories stay until their owner deletes them: there is no 24-hour rule anywhere in the code.

### The video editor (with Story-or-Short)

Picking a video — from *Add a story* or from *Upload a short* — opens the editor instead of
posting straight away:

| Tool | What it does |
| --- | --- |
| **Auto edit** | measures the clip on the device (how dark, how flat, how sharp) and applies the corrections, then keeps the sharpest frame as the cover |
| Trim start / Trim end | keeps only the part between the two handles |
| Rotate 90° | turns a sideways phone clip the right way up |
| Speed 0.5× / 1× / 1.5× / 2× | slows the clip down or speeds it up |
| Sound on / Muted | keeps or drops the audio track |
| Brightness / Contrast / Colour | three sliders, live on the preview |
| Presets | Original, Auto, Warm, Cool, Vivid, Mono |
| Cover | the frame a student sees before pressing play (the sharpest frame, or the one on screen) |

The footer offers **Post as Story** and **Post as Short**: the same clip can go either way, and
the student can still change their mind. "Apply" re-writes the video in the browser (canvas +
MediaRecorder, at most 1280 px on the long side), so what is stored is already the edited clip
and every other student sees exactly the edit — nothing to interpret later, no second app.

Nothing is sent to an AI service: the smart part runs on the phone and the bytes never leave
it until the finished clip is uploaded.

### Games without Supabase storage: peer to peer

A game can be added in three ways now:

1. **Choose a folder** — zipped here and uploaded in 12 MB pieces (stored by Supabase).
2. **Paste a link** — the row points at a file hosted anywhere (Google Drive, Mega,
   archive.org…), no storage used.
3. **Share it from my device** — peer to peer. Nothing is uploaded at all: the folder is zipped
   into the browser's own file system (OPFS) and, while the owner has SokoSkool open, another
   student can copy the game straight from their device over WebRTC.

How the peer-to-peer transfer works:

```
owner (tab open)                         student
├ OPFS copy of the ZIP                   ├ save dialog (File System Access, or one download)
└ RTCDataChannel  ══ 16 KB pieces ══►    └ written straight to disk, no size limit
        ▲                                        ▲
        └──── Supabase Realtime broadcast (a few KB of text: hello / offer / answer / ICE) ────┘
```

- Supabase only carries the handshake, never the file: no storage, no upload limit, so a game
  of 100 GB or 1000 GB works as long as both students are online and the disks can hold it.
- The owner's card says *owner online* or *owner offline*; downloading an offline owner's game
  says so instead of pretending.
- The student's copy is written piece by piece to disk (no memory limit); when the browser has no
  save dialog, the pieces are collected and handed over as one download.
- Deleting the game removes the copy kept on the owner's device as well.

The one rule to explain to students: a peer-to-peer game can only be copied while its owner has
SokoSkool open in a tab. For a game that must always be downloadable, use *Choose a folder*
(small, stored) or *paste a link*.

### Large files

There is no size limit in the app any more. Uploads are cut into 12 MB pieces, because the
storage bucket of Supabase refuses a single object bigger than 50 MB on the free plan; each
piece is uploaded on its own and the row keeps the list of pieces. A download fetches the
pieces one by one and puts the file back together, so a very big game ZIP still arrives.

What the free plan still limits is **space, not file size**: 1 GB for the whole project
(Pro, at $25/month, raises it a lot). When the project is full, an upload fails with a readable
message. Options if the school needs more than that:

1. delete old game ZIPs (the admin panel deletes a game and its stored copy),
2. upgrade the Supabase project (Storage add-ons on top of Pro),
3. host the big game files on a free file host and keep SokoSkool for everything else.

### Logo and type

`assets/logo.svg` (app icon), `assets/logo-512.png`, `assets/logo-192.png`,
`assets/logo-email.svg` and `assets/logo-email.png` (the horizontal lockup with the tagline, for
transactional emails). The mark is a school bag whose handle is an opened book, with a coin for
trade and the "S" of SokoSkool inside; the inline SVG in `src/js/core.js` is the same drawing,
so the app, the favicon and the emails match.

The page carries its own typeface: Inter (Latin, 36 KB) is embedded in `index.html` as a data
URI, and Apple devices still render their own SF font first, which is the closest thing to the
iPhone look. No font is requested from a CDN, so the page looks the same offline and inside a
sandboxed preview.

## Supabase setup

The app talks to the project named in `SOKOSKOOL_CONFIG` at the top of `index.html`:

```js
window.SOKOSKOOL_CONFIG = {
  SUPABASE_URL: 'https://<project>.supabase.co',
  SUPABASE_KEY: 'sb_publishable_…'        // the publishable key, never the secret key
};
```

### The tables

Run `supabase/migrations/20261205_shared_content.sql` once in the SQL editor. It is idempotent
and it creates and grants everything a new project needs. (It was applied to the live project on
2026-12-06.)

| Table | Columns |
| --- | --- |
| `profiles` | id, username, full_name, avatar_url, class_name, verified, following, verification, is_online, last_seen, created_at |
| `games` | id, title, description, author_name, file_url, file_name, file_size, file_parts, price, cover, folder_name, file_count, p2p, peer_key, created_at |
| `messages` | id, room_id, sender_name, receiver_name, content, file_url, file_name, file_size, file_parts, seen, created_at |
| `typing_status` | room_id, username, is_typing, updated_at |
| `products` | id, seller_id, seller_name, title, price, discount, photo, photo_path, created_at |
| `stories` | id, user_id, author_name, media, media_path, kind, viewed_by, created_at |
| `shorts` | id, user_id, author_name, media, media_path, poster, caption, created_at |
| `ratings` | id, seller_id, seller_name, rater_id, rater_name, stars, created_at |
| `game_orders` | id, game_id, buyer_id, buyer_name, owner_id, owner_name, status, method, reference, note, game, decided_at, updated_at, created_at |
| `likes` | id, target_type, target_id, user_id, user_name, created_at |
| `comments` | id, target_type, target_id, user_id, user_name, text, created_at |
| `notifications` | id, recipient_id, recipient_name, actor_name, type, text, target_type, target_id, read, created_at |
| `settings` | key, value, updated_at |

Storage bucket: `files` (public), with the folders `media/…` (photos, videos, story media),
`chat/…` (attachments) and `games/…` (game ZIPs). Big files are stored as `…part0001`,
`…part0002`, …

Two ways to add a game:

* **Choose a folder** — zipped in the browser, uploaded in 12 MB pieces, so the 50 MB
  single-request limit of the free plan never applies. The only wall left is the total
  storage of the project (1 GB on the free plan, 100 GB on Pro).
* **Paste a link** — nothing is uploaded: the row stores the outside link (Google Drive,
  Mega, archive.org, MediaFire…), the card shows “Linked” and *Download* opens the link.
  No storage is used at all, so the game can be any size.

What the project also has to allow:

1. **Authentication → Sign In / Providers → Email**: enabled, and **Confirm email switched
   off**. Students sign in with a username; with confirmation on, a new account cannot log in.
2. **Database**: a logged-in user (the `authenticated` role) must be able to read, insert,
   update and delete rows in all thirteen tables. If row-level security is switched on for a
   table, its policies must allow those four operations. The migration does this; without it the
   app shows "Your profile could not be loaded" right after login.
3. **Storage → `files`**: a logged-in user must be able to upload, replace and delete objects.
   Downloads use the public link of the bucket.
4. **Database → Replication** (the `supabase_realtime` publication): all thirteen tables, so a
   change made anywhere arrives everywhere at once. The migration adds them.
5. **Authentication → URL Configuration**: set **Site URL** to the address the app is opened
   from and add the same address to **Redirect URLs**. With GitHub Pages that is
   `https://<user>.github.io/<repo>/` and `https://<user>.github.io/<repo>/**`. Without this,
   Google and the email link send the student to the Site URL instead of back to the app.
6. **Authentication → Sign In / Providers → Google** (for *Continue with Google*): switch it
   on with a Google OAuth client ID and secret. The callback URL to paste into the Google
   client is `https://<project>.supabase.co/auth/v1/callback`.
7. **Authentication → Emails** (for email codes): the built-in mailer sends only a couple of
   messages per hour and then refuses. For a class, connect an SMTP service under
   **SMTP Settings**. The **Magic Link** template sends a link; add `{{ .Token }}` to it if the
   message should also show a code to type. Use `assets/logo-email.png` in the template header.

## Project layout

| Path | Purpose |
| --- | --- |
| `index.html` | Built single-file app |
| `src/index.template.html`, `src/styles.css` | Page shell, styles and the embedded font |
| `src/assets/inter-latin.woff2` | The typeface that is inlined into the page |
| `src/js/cloud.js` | Supabase layer: per-tab login, all thirteen tables, realtime, storage in pieces, typing, presence, notifications |
| `src/js/core.js` | App core: accounts, routes, marketplace, likes and comments, notifications, People page, stories, admin panel, logo |
| `src/js/files.js`, `src/js/media.js` | File pickers, ZIP, downloads, media helpers |
| `src/js/shorts.js` | Shorts feed (shared likes and comments) |
| `src/js/games.js` | Games shelf, paid downloads, payment orders |
| `src/js/inbox.js` | Chat, file cards, typing, seen |
| `src/js/boot.js` | Global listeners, start-up and the `?debug=1` hook |
| `src/build.py` | Inlines the sources and the font into `index.html`, checks the script with `node --check` |
| `supabase/migrations/20261205_shared_content.sql` | The database: tables, policies, grants, realtime |
| `assets/` | The logo: app icon (SVG/PNG) and email lockup (SVG/PNG) |
| `tests/supabase.mjs`, `tests/lib/` | End-to-end suite and its stand-in Supabase backend |
| `tests/live-smoke.mjs`, `tests/scratch/live-check.mjs` | Checks against the real project |
| `src/js/p2p.js`, `src/js/p2p-worker.js`, `server/relay.js`, `tests/{functional,features,p2p,smoke}.mjs` | Left over from the earlier device-to-device version; not part of the build and no longer maintained |

## Rebuild

```bash
python3 src/build.py      # writes index.html
```

## Test

```bash
cd tests
npm install
npx playwright install chromium

node supabase.mjs         # 168 checks: login per tab, admin account, presence, games (folder
                          # upload and outside link), chat, typing, seen, downloads, a shared
                          # listing, likes, comments, notifications, stories, ratings, the People
                          # page, a 13 MB file in two pieces, logout, refused access, numeric ids,
                          # the Stories page, the video editor (auto edit, rotate, preset,
                          # Story-or-Short), Continue with Google, email codes,
                          # "Confirm email" still on
node live-smoke.mjs       # the real page: SDK from jsDelivr, one refused login on the real project
node scratch/live-check.mjs     # the real project, admin login, one listing + like + comment,
                                # then deletes them again
node scratch/live-two.mjs       # the real project with TWO real accounts: both see each other
                                # online, a listing/like/comment/story/message/linked game reach
                                # the other window live, then everything is deleted again
node scratch/live-story.mjs     # the real project: a listing and a story must show up on both
                                # screens, with a really painted photo, and survive a reload
node scratch/live-p2p.mjs       # the real project: A shares a game folder from the device, B
                                # receives the whole ZIP over WebRTC and nothing is uploaded
node scratch/live-clean.mjs <uid>…   # removes the files of the test accounts before their rows
                                     # and auth users are deleted in SQL
node scratch/make-video.mjs     # rebuilds tests/fixtures/tiny.webm (the video the suite edits)
```

`supabase.mjs` runs against `tests/lib/mock-supabase.mjs`, a stand-in for Supabase that answers
the same requests and mirrors all thirteen tables. It never touches the real project.

## Debug hook

`index.html?debug=1` exposes `window.sokoskoolDebug` with `state()`, `ui`, `currentUser()`,
`cloud`, `phase()`, `authUser()`, `isOnline()`, `typingPeers()`, `fileUploads` and `openChat()`.

## Notes

- The publishable key is meant to be public. Access is decided by the policies of the tables
  and the bucket; row-level security is what keeps one student from changing another student's
  rows.
- A game folder is zipped in the browser and uploaded in pieces. The download button puts the
  pieces back together, so the sender does not have to be online.
- A student counts as online for 7 minutes after the last heartbeat, and a hidden tab goes
  offline at once.
- The first insert of each table in a tab is sent twice: the app first offers its own id, the
  database answers `invalid input syntax for type uuid` (`22P02`), and the second attempt
  succeeds. The red line in the browser console is harmless.
- The class of a student is stored in `profiles.class_name` (so everybody sees it) and also in
  the login metadata, which is where an outside account's first choice comes from.
- The username an outside account chose is kept with the login metadata as well.
