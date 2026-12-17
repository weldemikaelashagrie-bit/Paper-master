# Paper Master – Local Group Competition Server

Runs on the host phone (Termux). About 50 students join over the host's Wi-Fi hotspot using a room code. No internet is needed during the competition.

STATUS: The code passed a syntax check only. It has NOT been run against real Express 5 yet. Run `npm test` on your phone first (step 5 below). Do not trust it until that passes.

## 1. Which files to replace and which to keep
REPLACE: `index.js`, `package.json`
ADD (new): `public/` (3 files), `test/`, `papers/`, `README.md`
KEEP UNTOUCHED: `node_modules/`, `package-lock.json` (npm updates the lock file itself)

## 2. Install (Termux, one time)
```
pkg update -y && pkg upgrade -y
pkg install -y nodejs unzip
termux-setup-storage
```
Download `paper-master-server.zip` from the chat (it lands in Downloads), then:
```
cd ~
cp ~/paper-master-server/index.js ~/index.js.OLD
cp ~/paper-master-server/package.json ~/package.json.OLD
unzip -o ~/storage/downloads/paper-master-server.zip -d ~/pm-new
cp -r ~/pm-new/paper-master-server/index.js ~/pm-new/paper-master-server/package.json ~/pm-new/paper-master-server/public ~/pm-new/paper-master-server/test ~/pm-new/paper-master-server/papers ~/pm-new/paper-master-server/README.md ~/paper-master-server/
cd ~/paper-master-server
npm install
```
(The two `.OLD` files are your old versions, in case you want to go back.)

## 3. Start
```
cd ~/paper-master-server
termux-wake-lock
npm start
```
The screen shows the HOST KEY (a 10-character password) and the address students use. Keep Termux open. Stop with Ctrl+C.
The host key is also saved in `data/admin.key`.

## 4. Network address
1. Turn on the phone's Wi-Fi hotspot. Students connect to it.
2. Students open `http://<host-phone-IP>:3000` (printed at start-up).
3. If no address is printed (Android sometimes blocks it): run `pkg install -y net-tools` then `ifconfig`. Look for `ap0`, `swlan0` or `wlan0` and its `inet` number. Common hotspot values are `192.168.43.1` or `192.168.x.1`. Your hotspot settings screen may also show it.
4. Host page: open `http://localhost:3000/host` in Chrome ON THE HOST PHONE and enter the host key.

## 5. Testing
Automatic (run first, takes about 15 seconds, uses a temporary folder, not your real data):
```
cd ~/paper-master-server
npm test
```
Every line must say PASS and the last line must say `0 failed`. If anything fails, send me the output.

Manual with 2+ phones:
1. Start the server, open `/host` on the host phone, enter the key.
2. Create a room: pick a PDF (upload, or put PDFs in `~/paper-master-server/papers` first), 20 questions, 5 minutes, answer key like `A,B,C,D,...` (optional).
3. Phone 2 and 3: connect to the hotspot, open the address, enter the room code and different names. The host sees them as connected.
4. Host presses Start. Both phones should show nearly the same countdown. Tap "Open question paper" to check the PDF opens.
5. Answer a few questions on phone 2, turn its Wi-Fi off for 10 seconds, turn it on: answers are still there.
6. Submit on phone 2. It shows "Submitted". Phone 3 should show "ended because ... submitted first". Try submitting on phone 3: refused.
7. On the host page check the results; tap Download CSV.
8. Restart test: press Ctrl+C in Termux, run `npm start` again, reopen the host page: the room and results are still there.

## 6. Backup and recovery
All data lives in `~/paper-master-server/data/` (rooms, PDFs, one file per submission, host key).
Backup: `cd ~/paper-master-server && npm run backup` creates `~/paper-master-backup-DATE.tar.gz`.
Copy it off the phone: `cp ~/paper-master-backup-*.tar.gz ~/storage/downloads/`
Restore (server stopped): `cd ~/paper-master-server && tar xzf ~/paper-master-backup-DATE.tar.gz` then `npm start`.
Late/rejected attempts are logged in `data/rooms/<CODE>/rejected.jsonl`.

## 7. Rules implemented
- Server clock only. The phones' timers follow the server's end time. The server rejects submissions after the end, whatever the phone's timer shows.
- DEFAULT: the first valid submission ends the competition, so exactly one submission is accepted. Untick "First valid submission ends the competition" when creating a room to let everyone submit until time is up or the host ends it.
- A student can submit only once. A repeat (for example after a lost reply) returns the original and never overwrites it.
- Submissions are written as separate files that cannot be overwritten, so simultaneous submissions are safe.
- Names must be unique in a room (case-insensitive). Up to 500 participants (change with `MAX_PARTICIPANTS`).
- Students reconnect automatically on the same browser. If a student clears browser data or uses another phone, they cannot rejoin under the same name; they must join with a new name.

## 8. Limitations (read these)
- NOT secure against determined attackers. Traffic is plain HTTP on a local network. Anyone on the hotspot who knows the room code can join, and anyone can try to guess the host key. Use a hotspot password and share the room code only with students.
- Student identity is just the name typed. Nothing stops someone entering another student's name before they do.
- Students cannot be prevented from using other apps, other phones or other tabs.
- The PDF opens in the phone's own PDF viewer or downloads. Android Chrome cannot show PDFs inside a page, and no internet means no pdf.js from a CDN. Bundling pdf.js into the project is possible later.
- If the host phone sleeps, loses power, or Termux is killed by Android, the server stops. Data is kept and a running timer continues from real clock time when you restart.
- Not tested with 50 real phones. Test with as many phones as you can.

## 9. Existing EXAM app
Not inspected, so NOT integrated. This server is a separate project with its own web pages; the existing PWA, its IndexedDB and localStorage are unaffected. For later integration: a PWA hosted on GitHub Pages is HTTPS, and browsers block it from calling this plain-HTTP local server (mixed content). The practical way is for the EXAM app to be served by this server or opened from it. To plan that I would need to see the EXAM app's source and its data format. The JSON API in `index.js` is the integration point.
