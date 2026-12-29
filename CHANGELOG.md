# Changelog

What changes for you in each version of Rommancer. The update page in Administration shows the entries between
your version and the newest one.

## 0.2.3 (2026-12-29)

- Games are titled after their rom from the USA, then World, Europe and Japan: "Lufia - The Ruins of Lore" instead
  of "Chinmoku no Iseki - Estpolis Gaiden". Administration > Server > Game titles changes the order. Titles you
  changed by hand stay as they are. After updating, the titles change in the background within a few minutes.

## 0.2.2 (2026-12-29)

- Disc images (PSP, PS1, PS2, Saturn, Mega-CD, GameCube, Wii; also in CSO, ZSO, CHD and RVZ) are named by the game
  code written inside them within seconds of a scan starting, instead of after their whole disc is read. The full read
  still follows, smallest files first, and confirms them.
- Reading and checking files uses several processor cores, and the server stays responsive while it scans.
  `ROMMANCER_HASH_THREADS` sets how many (one less than the cores by default, at most 8; 0 turns it off).
- The search finds a game by any of its roms' names: "Lufia" finds the GBA game listed under its Japanese title.
- A console asking which game a CSO or ZSO file is gets an answer again (broken in 0.2.1).

## 0.2.1 (2026-12-29)

- Scanning a large collection is much faster to show results. Every new file is added to the library in a few minutes,
  before it is read: one named and sized like a known dump (No-Intro, Redump) already appears as that game. Then the
  files are read and identified in the background, three at a time. Administration > Files marks the ones not read yet.
- A scan that stops halfway, or a server restart, no longer loses work: the next scan carries on with the files left.
- PSP games in CSO or ZSO are read many times faster.
- `ROMMANCER_SCAN_WORKERS` sets how many files are read at once (3 by default; 1 suits a single hard disk best).

## 0.2.0 (2026-12-29)

- Rommancer's version numbers start again at 0.2.0, which is newer than every 1.x before it.
- A list's page has filters over its games: system, region, type, in your collection or missing, and with
  RetroAchievements. The search takes several words in any order, with or without accents.

## 1.120.0 (2026-12-29)

- Many more consoles can be tried in the browser: PlayStation, PSP, Nintendo 64, Nintendo DS, arcade (FBNeo), MSX, MSX2,
  Saturn, SG-1000, Sega Pico, SuperGrafx, Atari 5200, Jaguar, Commodore 64, VIC-20, Plus/4 and ZX Spectrum. As before,
  it is just to try a game: nothing you do there is kept.
- Games over 50 MB tell their size first and show the download's progress. PlayStation, PSP and Saturn are only offered
  on computers. PSP also needs Rommancer opened over HTTPS.
- MSX runs on WebMSX, by Paulo Augusto Peccin (https://webmsx.org).
- Downloading a disc game stored as a CHD gives you the CHD.

## 1.119.0 (2026-12-29)

- Resting the mouse on a game shows a picture of it with its name, system, year, company and genre: in Games, in a
  list's page and when adding games to a list. Games without pictures show nothing.
- Games opens with "Only what I have" chosen. The whole catalog is one click away in the same menu.

## 1.118.0 (2026-12-29)

- A list's page has an "Add games" button: search the games on the server, add them with a click and go on to the next
  one without leaving the list. Those already in it are marked.
- The consoles that keep a list are now small cards with their picture, their model and how many of its games they have.
  They also say when a console is copying games or how many it still lacks.

## 1.117.1 (2026-12-29)

- Turning the deletion of games in no list on or off on a console now takes effect at once. The part that runs in the
  background kept the old choice until the console restarted: turned on, the server showed it off again; turned off, it
  could still delete.

## 1.117.0 (2026-12-29)

- A console's space shows as a bar in three colours, on its page, in Rommancer Sync and in the desktop app: the games
  of its lists, everything else, and what is free.
- Games on a console that are in none of its lists are shown with the space they take up, and you can delete them after
  confirming, all or only some. Saves stay, and a game the server does not have is uploaded before it is deleted. This
  only appears on consoles and computers that do not already delete those games when they sync. The Android app does
  not have it yet.

## 1.116.5 (2026-12-28)

Security fixes: update soon if other people have an account on your server.

- Only administrators can add devices that are a folder of the server or that the server reaches over SSH. Those that
  other users had added stop working; consoles with the app and the desktop app are not affected.
- The limit of failed logins counts attempts sent at the same time, and counts each visitor's address on its own: a
  stranger's failures no longer lock everyone out.
- When an administrator changes a user's password, that user's open sessions end.
- New passwords need at least 8 characters. Existing shorter ones still work.

## 1.116.4 (2026-12-28)

- Dialogs with long buttons, such as the one about the RetroAchievements Web API Key, no longer spill out of their box.

## 1.116.3 (2026-12-28)

- A zipped game the server already has no longer shows as missing on a device, and sending it again adds nothing to the
  catalog.
- A game sent from a device whose name is taken by another file on the server is stored with its hash in the name. The
  server used to answer that it had it already.

## 1.116.2 (2026-12-28)

- Desktop app 0.15.2: when a game cannot be sent to the server, the app says why (such as an account without permission
  to upload) instead of doing nothing.
- Desktop app: the scrollbar no longer covers the ticks of the games the server has.

## 1.116.1 (2026-12-28)

- Desktop app 0.15.1: when the server no longer has this PC among its devices (deleted, or a server made anew), signing
  in links it again with the folders it had, and the app says so with a button instead of asking to sign in again.

## 1.116.0 (2026-12-28)

- Android: a list given to the device in the web app, or games added to a list it has, download by themselves, as on
  the other consoles. The download gives way to a game and goes on after it. It needs the app's 0.32.0 and its save
  watcher on.
- The desktop app's tray icon is now in one colour, black or white after the system's theme. It comes with the app's
  0.15.0.
- BananaOS: Rommancer Sync is now among the console's Apps, with its icon, instead of in Ports. It moves by itself.
- A private list can no longer be marked as collaborative: nobody else could see it, let alone edit it.

## 1.115.1 (2026-12-28)

- Lists that download by themselves now go slower and are written to the card little by little, so that they do not
  hold up the console's menu. Sync now on the console still goes at full speed.

## 1.115.0 (2026-12-28)

- Give a list to a console in the web app, or add games to a list it has, and the console downloads them by itself in
  a few seconds: no need to open Rommancer Sync and choose Sync now. Saves keep syncing meanwhile, the download gives
  way to a game and goes on after it or after a power-off, and it can be stopped from the console. For Onion, Knulli,
  Batocera, ROCKNIX, ArkOS, NextUI, muOS and BananaOS; on Android, Sync now is still needed.
- Each game can be played as soon as it arrives, not when the whole list has.

## 1.114.0 (2026-12-28)

- BananaOS gets the Rommancer Sync screen that Knulli has: open Ports > Rommancer Sync to set the server, log in, sync,
  browse games, settle conflicts and change the settings with the buttons.
- On the consoles' Rommancer Sync screen, a wrong password asks for it again instead of going back to the menu. SELECT
  goes back to the username.
- BananaOS no longer needs a restart after installing: its menu reloads by itself when Rommancer Sync closes, and from
  then on each game fetches its save before it starts.
- If you installed the BananaOS package of 1.113.0, unzip the new one over it.

## 1.113.0 (2026-12-28)

- BananaOS (Anbernic RG DS and RG DS Plus) joins the consoles that run Rommancer Sync. Its package is in Guides &
  downloads: unzip it on the card's BANANA partition, open Ports > Rommancer Sync once and restart the console. From
  then on it syncs in the background and fetches each save before its game starts.
- DS saves sync whichever of its two emulators you play with, and so do GBA saves, which BananaOS keeps in folders of
  their own. Savestates of DS games stay on the console.
- Your WiFi networks and RetroAchievements account reach BananaOS too, and the lists' games go to its folders.
- BananaOS has no Rommancer screen: conflicts and settings are handled in the web app.
- Desktop app 0.14.0, which recognises a BananaOS card.

## 1.112.0 (2026-12-22)

- The Analogue Pocket syncs from the desktop app: plug its SD card into the computer and the app recognises it. Its
  roms in `Assets/<platform>/common` count as the console's games. Game Boy, Game Boy Color, Game Boy Advance, NES,
  SNES, Master System and Game Gear saves sync with your other consoles. Saves of the other cores, and savestates,
  are kept on the server with their history and go back to a Pocket only. Nothing on the card is deleted.
- Desktop app 0.13.0, needed for the Pocket.
- A game's Saves tab reads in three clear blocks: your saves, saves other users shared, and journeys. A rom chosen
  from the Roms tab shows as a filter you can clear, and empty blocks take one line instead of a large box.

## 1.111.0 (2026-12-22)

- A game's roms fit the page without a sideways scroll: the buttons of each rom no longer spill out of their column.

## 1.110.0 (2026-12-22)

- In a game's page, the name of a rom you have saves for is a link to them: it opens the Saves tab with that rom's
  saves.

## 1.109.0 (2026-12-22)

- Playing a save in the browser opens the rom it was made with. A save of a rom you uploaded (a translation, a hack)
  opened another version of the game instead, such as the Japanese original of a Spanish translation.

## 1.108.0 (2026-12-22)

- In a game's page, a rom you have saves for shows a save button in its row. It opens the Saves tab with that rom's
  saves only, and a link shows every save of the game again.

## 1.107.0 (2026-12-22)

- The search in Games works as you type, and finds every word you write in any order: "pokemon card" finds
  "Pokemon Trading Card Game".
- Linking a console again (after the server forgot it, or to another server) turns off "Delete games in no list" on
  it. The server has no lists for that console yet, so every game would have counted as in no list.

## 1.106.0 (2026-12-22)

- A console the server no longer knows (removed from Devices, or linked to a Rommancer installed again since) now
  says so: "log in again" on its home screen, in its game notes and in the app's name, instead of "no connection to
  the server". Rommancer Sync opens on the login screen, and once you log in the console syncs again without
  restarting. Its saves stay on it the whole time.

## 1.105.0 (2026-10-18)

- The roms folder you pick in the installer goes straight into your library and is scanned, so your games show up
  without visiting Storage setup. An install that has no library folders yet gets its roms folder added the same
  way on its next start.
- The installer in the browser asks whether Rommancer starts with the computer. The one command no longer turns it
  into a service by itself, and Administration > Update works either way.
- Keeping the current roms folder also stops showing the computer's other folders to Rommancer.
- The database step just says "Preparing the database…".

## 1.104.0 (2026-10-18)

- Installed with the one command, Rommancer asks for your roms folder in the browser, as the installer's last step:
  you browse your computer's folders and pick it, and Rommancer starts again with it in a few seconds. The command
  no longer needs to know where your roms are.
- The installer in the browser goes on by itself once the database is ready. Before, it could stay on the first step
  until the page was reloaded.

## 1.103.0 (2026-10-18)

- Rommancer installs with one command and finishes in the browser:
  `curl -fsSL https://github.com/doctor-utsugi/rommancer/releases/latest/download/get.sh | sh`. It asks nothing,
  starts Rommancer as a service and shows the address where the browser asks for the database and your account.
  Your roms go in `~/rommancer-roms` unless you choose another folder.
- Installing and updating no longer build Rommancer on your computer: each version comes ready-made, for x86_64 and
  ARM, and only what changed is downloaded. Updates take a minute or two instead of several.

## 1.102.0 (2026-10-18)

- The update screen has a progress bar that shows the step and the percentage done. It turns red if the update goes
  back to the previous version.
- The update log no longer scrolls sideways: long lines wrap.

## 1.101.0 (2026-10-18)

- When a new version of Rommancer is out, Update in the menu shows a "New" badge. Opening the Update page clears it
  until the next version comes out.

## 1.100.0 (2026-10-18)

- While Rommancer updates, the whole web app becomes one update page for everyone, so nothing can be changed half
  way. It shows each step, and at the end whether the update worked or went back to the previous version.
- Install asks for Rommancer's web address when it will be reachable from the internet, for example
  https://roms.example.com. Consoles and phones connect through it. On a home network it stays empty.
  `--public-url` gives it beforehand.
- The update page titles each version's notes "Changelog vX".
- The ScreenScraper notice explains in plainer words how to get a developer id.

## 1.99.0 (2026-10-18)

- Devices with no consoles yet asks first how the console will connect, then shows only that way's steps: the app
  on the console, the app on your computer, or SSH. The computer way is new on this page: put a console's SD card in
  your computer, or plug the console in by USB, and the Rommancer app there syncs it. One app looks after all your
  consoles.

## 1.98.0 (2026-10-18)

- Rommancer updates itself: Administration > Update shows the new versions and what each one changes, and its button
  updates. The database is backed up first, and if the new version doesn't start, Rommancer goes back to the
  previous one by itself. The button needs Rommancer installed as a service; `rommancer.sh update` does the same from
  the console, and `rommancer.sh rollback` goes back by hand.
- Devices marks a console whose app is newer than the one the server hands out. The Android and desktop apps say
  when their server is older than them.

## 1.97.0 (2026-10-18)

- Devices with no consoles yet explains the two ways to connect one: Rommancer Sync on the console, with the steps
  and download for each firmware, or SSH with nothing installed. A table compares them.

## 1.96.0 (2026-10-18)

- Install no longer asks who may open Rommancer: it always opens to the local network, where the consoles reach it.
  `--listen local` keeps it to the computer it runs on, for setups behind a reverse proxy.

## 1.95.0 (2026-10-18)

- Install asks for the web's port. It proposes 8096, or the next free one, and refuses a port that is taken.
- Rommancer is reachable from the local network by default. Before, it only answered on the computer it runs on.

## 1.94.0 (2026-10-17)

- Rommancer runs on Podman (the default) or Docker. Install asks when both are installed, or takes `--engine`.

## 1.93.0 (2026-10-17)

- The console installer's waiting boxes show their text, and its first box says what Rommancer runs in.

## 1.92.0 (2026-10-17)

- Rename and sort lists every file it left in place and why: a name taken, no permission, a full disk or a file
  that went missing. A rom that can't move keeps its companion files with it.

## 1.91.0 (2026-10-17)

- Install asks whether to run Rommancer as a service that starts with the computer. `rommancer.sh service on|off`
  changes it later. Without a service, the last step shows how to start and stop it.

## 1.90.0 (2026-10-17)

- Rommancer installs on Linux, macOS and Windows. `docs/install.md` has the guide for each.
- The installer no longer asks for an email, and a password only has to be non-empty.
