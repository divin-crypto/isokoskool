# SokoSkool — what changed today (6 December 2026, second cooking)

Everything below was tested against the **live** Supabase project with **two real accounts**,
not on a mock. Test results at the bottom.

---

## 1. Download and push — one command block

**a. Get the file onto your computer.** In this workspace, click `sokoskool.zip` (1 958 252 B,
`sha256 5c482743edbd48d70ab34b1f2df2431063d9201a5dad86c5e611e4a3a0cefe13`) and download it.

**b. Unzip it over your repo and push:**

```bash
cd ~/OneDrive/Desktop/ADELTE
unzip -o ~/Downloads/sokoskool.zip -d .
git pull
git add -A
git commit -m "SokoSkool: Stories page, video editor with auto edit, peer-to-peer games"
git push origin main
```

**c. Put the site online (only once).** Your repo answers 200, but
`https://divin-crypto.github.io/isokoskool/` was still **404** this morning, which means Pages
was never switched on:

1. <https://github.com/divin-crypto/isokoskool/settings/pages>
2. Source: **Deploy from a branch** → **main** → **/ (root)** → **Save**
3. one minute later the app is live at <https://divin-crypto.github.io/isokoskool/>

Then, on every computer: open that address, sign in — that is the app everybody uses.

---

## 2. "I cannot see the stories and the products"

I could not reproduce it on the new build: with two fresh accounts the listing and the story
appeared on **both** screens, the story photo really painted (not a black box), and both were
still there after a reload. What *did* exist was a discoverability problem and an older build.

So the new build has, in addition:

- a **Stories page** in the sidebar (and in the phone bottom bar): every story as a card with the
  author, how long ago, and how many items — tap to watch full screen. Nothing can hide in the
  top bar any more.
- the story bar on Home still lists everyone, your own story first.
- no 24-hour rule anywhere: a story stays until its owner deletes it.

Live proof (two accounts, real project) — `node scratch/live-story.mjs`:

```
ok   the listing shows on the seller screen
ok   the listing shows on the other student screen
ok   the photo of the listing loads
ok   my own story appears in the story bar
ok   the other student sees my story in the story bar
ok   the story opens and its photo really loads
ok   the listing is still there after a reload
ok   the story is still there after a reload
all ok
```

If the stories are still missing for you **after** the push, send me one screenshot of the Home
screen with `?debug=1` added to the address — the debug panel tells me in one line whether the
rows are arriving or the screen is not painting them.

---

## 3. Videos: edit them, let the app fix them, choose Story or Short

Picking a video — from *Add a story* **or** from *Upload a short* — now opens an editor instead of
posting blindly:

| Tool | What it does |
| --- | --- |
| **Auto edit** | measures the clip on the device (dark? flat? sharp?) and sets brightness, contrast and colour, then keeps the sharpest frame as the cover |
| Trim start / Trim end | keep only the part between two handles |
| Rotate 90° | fix a sideways phone clip |
| 0.5× / 1× / 1.5× / 2× | slow motion or sped up |
| Sound on / Muted | keep or drop the audio |
| Brightness / Contrast / Colour | three sliders, live on the preview |
| Original · Auto · Warm · Cool · Vivid · Mono | one-tap looks |
| Cover | the frame students see before pressing play |

The footer gives **Post as Story** and **Post as Short** — the same clip can go either way and you
can still change your mind.

"Apply" re-writes the clip **in the browser** (canvas + MediaRecorder, max 1280 px), so what is
stored is already the edited video and every other student sees your edit. No AI service is
called: the smart part runs on the phone itself, the video never leaves it until it is posted.

---

## 4. Games no longer use Supabase storage — peer to peer

Three ways to add a game now:

1. **Choose a folder** — zipped here, uploaded in 12 MB pieces (Supabase storage).
2. **Paste a link** — points at Drive/Mega/archive.org; no storage used.
3. **Share it from my device** — **new, peer to peer**: nothing is uploaded at all.

How the peer-to-peer one works:

```
owner (tab open)                                student
├ copy of the ZIP kept in the browser           ├ save dialog (or one normal download)
└ RTCDataChannel  ═══ 16 KB pieces ═══►         └ written straight to disk
        ▲                                              ▲
        └──── Supabase Realtime: a few KB of text (hello / offer / answer / ICE) ────┘
```

- The file itself **never** goes to Supabase — only the handshake does, so there is no storage
  cost and **no size limit**: 10 GB or 1000 GB works as long as both of you are online and the
  disks can hold it.
- The student's copy is written piece by piece to disk, so it does not have to fit in memory.
- The card shows *owner online* / *owner offline*. If the owner is offline the app says so
  instead of pretending.
- The owner's copy survives a reload (kept in the browser's private file system, OPFS); deleting
  the game removes that copy too.
- One rule to tell students: a peer-to-peer game can be copied **while its owner has SokoSkool
  open in a tab**. For a game that must always be downloadable, use *paste a link*.

Live proof (two accounts, real project, nothing uploaded) — `node scratch/live-p2p.mjs`:

```
ok   the folder is prepared for sharing
ok   the game is listed as peer-to-peer
ok   nothing was uploaded to storage
ok   a copy is kept on the owner's device
ok   the other student sees the game
ok   the download starts without any upload
ok   the whole file arrived
ok   it is a real ZIP
ok   the files inside survived the transfer
all ok
```

---

## 5. What the two accounts can do, checked live today

`node scratch/live-two.mjs` (real project, two real sign-ups, all 21 checks green):

both see each other online in **People**; A's listing reached B in **1.0 s** without reload; B's
like and comment reached A; the bell counted and said "testsee5 liked your listing" and
"testsee5 commented…"; A's story and chat message reached B; B saw A's linked game; the run
deleted everything it created and no unexpected request failed.

---

## 6. Test totals

| Suite | Result |
| --- | --- |
| `node supabase.mjs` (stand-in backend, 15 sections) | **168 passed, 0 failed** (~108 s) |
| `node scratch/live-two.mjs` (real project, 2 accounts) | **all ok** (21 checks) |
| `node scratch/live-story.mjs` (real project, stories + products) | **all ok** |
| `node scratch/live-p2p.mjs` (real project, peer-to-peer game) | **all ok** |
| `node scratch/live-check.mjs` (real project, admin) | all ok |

The live database is clean again: 4 accounts (`ADELTE`, `test1`, `test2`, `test`), no test
games, no test stories. Two new columns were added to `games` for peer sharing
(`p2p`, `peer_key`); the migration file in `supabase/migrations/` now contains them.

---

## 7. Still in your hands (2 minutes, dashboard only)

1. Push the zip and switch **Pages** on (section 1).
2. Optional: Supabase → Authentication → **Magic link/OTP** (needs SMTP: Brevo
   `smtp-relay.brevo.com:587` or Resend `smtp.resend.com:465`, user `resend`) and **Google**
   (client id/secret + callback `https://dcpxafpdyclafbmlvztw.supabase.co/auth/v1/callback`).
   Email + password, which everybody uses today, needs nothing.

Screenshots of the new screens are in `screenshots/`: `ui-stories.png`, `ui-editor.png`,
`ui-games-p2p.png`.
