# SokoSkool — School Student Trading & Social Marketplace

`index.html` is the deliverable: one self-contained file that runs in a modern browser with no
network requests and no build step needed to use it.

## Use it

Open `index.html` in any modern browser.

- Permanent admin account: username **ADELTE**, password **MAB.2010**
- Students create their own account from the **Sign up** tab; every new account automatically
  follows ADELTE.
- A new installation is empty: the admin account and nothing else. There is no sample content
  and no way to add any; everything in the app was created by its users.
- Every device starts **private**: it talks to no other device and sees no students, games or
  messages from anywhere else — also in incognito. Sharing is switched on per device (see below).

What is inside: a marketplace feed with photos and ratings, stories, Shorts (vertical videos with
likes and comments), a direct-message inbox, a Games shelf, a 1,000 FRW "Get Verified" flow with an
admin review panel, and direct device-to-device transfer of files and whole game folders.

## Using it on more than one device

The app works on its own, but two features need a second device that is online at the same time:
sending files and sharing games.

1. Start the signaling relay on a computer on the same network (or a public server):

   ```bash
   node server/relay.js            # listens on 0.0.0.0:8080
   node server/relay.js --port 9000 --quiet
   node server/relay.js --cert cert.pem --key key.pem   # HTTPS/WSS
   ```

   It needs Node 18 or newer and no `npm install`.

2. In the app, open **Inbox → Details** (the connection panel) and turn on **Connect to other
   students**. This is off on every new device and stays off in incognito windows, so nothing
   from other devices is visible until the person using this device switches it on. While it is
   off the inbox shows "Private · this device only", the app opens no connection, and sending,
   downloading and game requests ask to connect first.

3. In the same panel, type the relay address (`ws://<host>:8080/ws`, or `wss://…` behind HTTPS)
   and save. Each student does this once. Without a relay, tabs in the same browser still find
   each other through a `BroadcastChannel`.

4. **Send a file:** Inbox → pick a classmate → **Send file**. The recipient taps **Download** on
   the card. The bytes travel straight between the two browsers over WebRTC; the relay only
   introduces the two devices and queues the message cards.

5. **Share a game:** Games → **Add a game** → choose the game folder on this computer and set a
   price (0 = free). The whole folder is sent — every file in it, sub-folders included. Nothing
   is copied or uploaded; the browser only remembers where the folder is. Students who are
   online and have games appear under "Shared by students who are online".

   - A free game: the buyer taps **Request download**, the owner gets a prompt and sends the
     folder, and the card becomes a live transfer.
   - A paid game: the buyer taps **Pay** and enters the payment reference. The order goes to the
     admin, who approves it under **Admin Panel → Game payments**. Only then can the owner send
     the folder.

### Where a download goes

| What | Browser with the picker | Other browsers |
| --- | --- | --- |
| A file | The recipient chooses the file; bytes are written straight to it | Written to the browser's private storage, then saved as a normal download |
| A game folder | The recipient chooses a folder; a folder named after the game is created inside it and the whole tree is written there | Received as one ZIP, `<folder>.zip`, with the folder as its top-level entry |

A cancelled or failed download leaves nothing behind: only what that download created is removed.

### Relay limits

256 KB per WebSocket message, 64 KB per message card, 500 queued cards per user (oldest dropped),
7-day card lifetime, 150 messages/s per connection (burst 400), a ping every 20 s and a drop after
60 s idle. File bytes never pass through the relay.

### Transfer limits and speed

Chunks of up to 256 KB (64 KB if the connection allows no more), 16 MB of unacknowledged data in
flight, 4 MB of send buffer, up to 20,000 files per folder, folder paths up to 400 characters.
A 30 s connect timeout, 15 s to respond and 60 s before a stalled transfer is dropped. In-memory
transfer is the last resort and is limited to 256 MB; the ZIP fallback to 3.5 GB.

Reading, writing and checksumming run in a Web Worker, so the pages stay responsive. Measured in
the test sandbox (2 cores, loopback network): 10–17 MB/s for a file between two separate browser
profiles, about 24 MB/s for the built-in loopback self-test, 30–38 MB/s on a bare data channel.
Real-world speed is set by the network between the two devices.

## Project layout

| Path | Purpose |
| --- | --- |
| `index.html` | Built single-file app |
| `src/index.template.html`, `src/styles.css` | Page shell and styles |
| `src/js/core.js` | App core: accounts, routes, marketplace, stories, admin panel |
| `src/js/media.js` | Photo/video storage (IndexedDB) and media hydration |
| `src/js/shorts.js` | Shorts feed, upload, likes, comments |
| `src/js/games.js` | Games shelf, folder linking, requests, payments, admin orders |
| `src/js/inbox.js` | Messages, transfer cards, connection panel |
| `src/js/p2p.js`, `src/js/p2p-worker.js` | Signaling client, WebRTC transfer engine, worker |
| `src/js/boot.js` | Global listeners and the `?debug=1` hook |
| `src/build.py` | Inlines the sources into `index.html` and checks the script with `node --check` |
| `server/relay.js` | Dependency-free signaling relay (HTTP + WebSocket) |
| `tests/` | Playwright end-to-end suites |
| `tests/fixtures/` | Upload fixtures and the test-only world used by `functional.mjs` |
| `tests/scratch/` | Speed probes (loopback, bare data channel, disk, cross-device) |

## Rebuild

```bash
python3 src/build.py      # writes index.html
```

## Test

```bash
cd tests
npm install
npx playwright install chromium
npx playwright install-deps chromium   # Linux only, needs sudo

node smoke.mjs        # the page loads with no console errors; screenshots into tests/out/
node functional.mjs   # 135 checks: accounts, marketplace, stories, admin, reset
node features.mjs     # 69 checks: Shorts, game folders, inbox, privacy switch, self-test
node p2p.mjs          # 74 checks across two devices, starts its own relay
```

`p2p.mjs` starts `server/relay.js` on a free port between 8200 and 8599 and drives two browser
contexts plus an admin one, so run it on its own. It needs about 1.5 GB of memory.

## Debug hook

Opening `index.html?debug=1` exposes `window.sokoskoolDebug` with `transfers`, `signal`,
`state()`, `ui` and `currentUser`. From the console, `sokoskoolDebug.transfers.selfTest()` sends
8 MB to the same browser over a real loopback WebRTC connection.

## Notes

- Account and marketplace data live in `localStorage` (about 5 MB per browser); uploaded photos
  are downscaled automatically. Stories and Shorts media are kept in IndexedDB.
- The app is client-side only. Passwords are lightly hashed, which is not a substitute for a
  server. The relay trusts the identity a client claims, so treat it as a school-network tool.
- "Connect to other students" protects a device from showing other devices' data by default. It
  is not a login: once a device is connected, a person who knows another account's user id can
  claim it and read that account's queued message cards. File bytes are never stored on the relay.
- Game folders stay on the owner's computer. After a reload the browser may no longer have
  permission to read them, so the game shows "Folder not linked in this tab" with a **Link
  folder** button until the owner picks the folder again. The same folder (same file count and
  total size) has to be picked.
- Saved data from the earlier version, which contained sample students and single-file games,
  is cleaned up once on the first load of this version.
- User uploads play in whatever formats the browser supports.
