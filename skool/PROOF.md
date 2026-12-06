# SokoSkool — proof sheet (6 December 2026)

Everything below was measured today against the **live** Supabase project, not a mock.
The two-account run is a real browser run: two Chromium windows, two real sign-ups,
two real passwords, the real database.

---

## 1. The push command (copy this on your computer)

```bash
cd ~/OneDrive/Desktop/ADELTE
unzip -o ~/Downloads/sokoskool.zip -d .
git pull
git add -A
git commit -m "SokoSkool: live users, comments/likes/notifications, link games, Inter font, logo"
git push origin main
```

The zip is `/home/user/sokoskool.zip` — **72 files, 1 304 115 bytes**,
`sha256 4211141fbc53a896f5273a117ae294e5079fb3dc602c77cc296689b69b2aae79`.
`index.html` inside it is the new build: **448 029 bytes, 7 279 lines**.
(If the zip unpacks into a folder `sokoskool/`, move its contents to the repo root first.)

### After the push: switch the live site on (one click, only once)

The repository `https://github.com/divin-crypto/isokoskool` answers **200** and already
holds an older `index.html` (355 726 B, already Supabase-connected, no Firebase) — the push replaces it with the new one.
The public address `https://divin-crypto.github.io/isokoskool/` answers **404 right now**,
which means Pages has not been switched on yet:

1. open <https://github.com/divin-crypto/isokoskool/settings/pages>
2. Source: **Deploy from a branch** → Branch: **main** → folder **/ (root)** → **Save**
3. wait ~1 minute, then the app is live at <https://divin-crypto.github.io/isokoskool/>

Nothing else is needed: the page carries its own key and points at the live project.

---

## 2. Two accounts, online at the same time — 21 checks, all green

Command: `cd /home/user/tests && node scratch/live-two.mjs`
Output today (2026-12-06, real project `dcpxafpdyclafbmlvztw`):

```
ok   student one signs up in the app
ok   student two signs up at the same time
     A = testsee4 | B = testsee5
ok   A sees B in the list of everybody
ok   A sees B online
ok   B sees A in the list of everybody
ok   the two accounts see the same number of people
ok   A sees its own listing
ok   B sees the listing A added, without reloading        live in 3.8 s
ok   B sees who posted it, with the class
ok   A sees the like arrive
ok   A sees the comment counter move
ok   A gets a notification badge
ok   the notification says B liked the listing
ok   the notification says B commented
ok   B receives the story A posted
ok   B receives the message live
ok   A adds a game from a link
ok   B sees the linked game with no upload
ok   the run cleaned up after itself
ok   no unexpected request failed
all ok
```

What that proves, in the words of your requirement:

| Your requirement | Evidence |
| --- | --- |
| every user visible to every other user, online at the same time | both accounts appear in *People*, both marked **online**, same count on both screens |
| what one posts is seen by the other, live | listing appeared on B's screen **3.8 s** after A pressed *Post* (earlier run: 0.9 s, 1.2 s), no reload |
| likes, comments, notifications | like and comment land on A's post, counter moves, bell badge appears, texts read "testsee5 liked your listing." / "testsee5 commented…" |
| stories / Shorts reach the other account | A's story appears in B's story bar |
| chat between accounts | message arrives on B's screen while both are open |
| games, any size | linked game visible to B, nothing uploaded |

The run deletes everything it created (rows **and** uploaded files) and then checks that
it is gone. It also fails if any request returns an unexpected 4xx/5xx — none did.

---

## 3. Proof it is online and stays there

Live project: `https://dcpxafpdyclafbmlvztw.supabase.co` (reachable, answers auth + REST).

* **3 real accounts only** after the test clean-up:
  `adelte@sokoskool.app` (admin **ADELTE** / `MAB.2010`), `test1@…`, `test2@…`.
* **13 public tables**, all with realtime on, permissive RLS, grants for `authenticated`.
* A file uploaded yesterday, **2026-12-05 10:49 UTC**, is still served today
  (24 MB video in the `files` bucket) — a full day later.
* No post ever expires: the source has no 24-hour rule at all. The only timers in the
  code are the typing notice (6 s) and the "online" badge (7 min). Products, stories,
  Shorts, comments, likes, ratings, verification requests and game orders are ordinary
  database rows and are never deleted by the app.
* A reload keeps the same session (`a reload keeps the tab logged in` in the 156-check
  suite), so nothing is lost by closing the app and coming back tomorrow.

---

## 4. About "100 GB free" — the honest numbers

I cannot make 100 GB free appear, because it is not a setting in the app — it is the
plan of the project. Measured today:

| Thing | Reality |
| --- | --- |
| one file in storage | **50 MB** is the wall; a 51 MB upload is refused with `413 object exceeded the maximum allowed size` |
| total storage, **free plan** | **1 GB per project** |
| total storage, **Pro** | **100 GB**, but it costs **$25 / month** |
| storage used right now | **~24 MB** (10 objects) |

So "100 GB at no cost" does not exist on Supabase. What I did instead, so that the size
you care about (the games) is never blocked:

1. **Uploads are cut into 12 MB pieces**, so the 50 MB single-request wall is gone. The
   only wall left is the 1 GB of the project, and the app now says exactly that instead
   of promising tens of gigabytes.
2. **Games can be added as a link** (new today). You paste a direct download link from
   Google Drive / Mega / archive.org / MediaFire, the game row points at it, and
   **nothing is uploaded and no storage is used** — so a 1000 GB game works, at zero cost.
   The card shows **Linked** instead of a size, and *Download* opens the link.
   This is proven by the two-account run above (`A adds a game from a link` →
   `B sees the linked game with no upload`).

If you want real 100 GB inside Supabase later, it is the Pro plan ($25/mo). Free
alternatives for the hosted games: Google Drive (15 GB free), Mega (20 GB free),
archive.org (free, very large files), Cloudflare R2 (10 GB free) — all of them plug into
the new *paste a link* field.

---

## 5. The other suite, for completeness

`cd /home/user/tests && node supabase.mjs` → **156 passed, 0 failed** (~105 s).
It covers: sign-up, login, wrong password, logout, password change, profiles, presence,
products, likes, comments, notifications, stories, Shorts, chat with typing/seen,
ratings, verification, admin approvals, games with real ZIP upload + download,
**games from a link**, Google button, email-code sign-in, admin login rules, and
"no page errors".

---

## 6. Two things only you can do (2 minutes)

1. Push the zip (section 1) and switch Pages on (section 1, step 2) → the app is online.
2. In Supabase → Authentication:
   * **Email provider**: confirm email is already off (sign-ups work instantly).
   * **Magic link / OTP**: still off — the email-code button is in the app but needs this
     switch plus SMTP (Brevo `smtp-relay.brevo.com:587` or Resend `smtp.resend.com:465`,
     user `resend`).
   * **Google**: still off — needs client id/secret and callback
     `https://dcpxafpdyclafbmlvztw.supabase.co/auth/v1/callback`.

Email + password, which is what the app uses today, needs nothing from you.
