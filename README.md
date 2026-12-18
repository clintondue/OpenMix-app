# OpenMix – StageMix-style remote for Yamaha DM3 / DM5 / DM7 / CL / QL

Browser UI -> small Node bridge -> mixer.
- DM3 / DM5 / DM7: OSC over UDP 49900 (official Yamaha specs).
- CL / QL: RCP text protocol over TCP 49280 (community-documented; Yamaha publishes no spec for these).

## Run
    npm install
    node server.js                       # simulator, no mixer needed
    MIXER_IP=192.168.1.50 node server.js # or connect at startup
Open http://<computer-ip>:3000 on a phone/tablet on the same network.
You can also switch to "Real mixer" and enter the IP via the ☰ menu.

## Mixer setup
SETUP > NETWORK > "For Mixer Control": static IP, same subnet as the computer.

## Console model
Pick the console in the menu (or start with MODEL=QL5 node server.js): DM3, DM5, DM5 Compact, DM7, DM7 Compact, CL5, CL3, CL1, QL5, QL1.
DM5/DM7 follow Yamaha's "DM Series OSC Specifications" v2.0.0; DM3 follows its v1.0.0 spec.
DM5/DM7 have no stereo-input, FX-return or FX channels in that spec, so those are hidden.
Scene recall differs: DM3 uses an integer, DM5/DM7 a string like "4.00" (0-499), CL/QL `ssrecall_ex MIXER:Lib/Scene N` (1-based).

### CL / QL (RCP over TCP)
- Faders, on/mute, names, colors, pan, and sends to mixes (including mix/matrix/stereo masters) and scene recall.
- Counts: CL5 72+8, CL3 64+8, CL1 48+8, QL5 64+8, QL1 32+8 (mono+stereo inputs). CL3/CL1/QL1 bus counts were blank on
  Yamaha's pages; assumed equal to CL5/QL5 (CL 24 mix, QL 16 mix, 8 matrix).
- EQ is EXPERIMENTAL on CL/QL. Yamaha documents no CL/QL EQ commands, so the app tries the DM7/RIVAGE-style EQ
  addresses on connect. If the console answers, the EQ editor works (a green note says so). If it rejects them, a red
  note says changes will not reach the console, and nothing is sent. HPF, 4 bands, shelf and on/off are used; bank A/B and
  type are hidden on CL/QL. Bands are numbered from 0 on the wire.
- NOT available: mute groups (address unverified), meters.
- Channel numbers count from 0 on the wire; stereo inputs are written as an L/R pair; the ST bus is L, R and MONO.
- Command syntax comes from community documentation (BrenekH/yamaha-rcp-docs, QLMix), mostly tested on TF/QL5.
  Label colour names on CL/QL are unverified; the colour list is limited to the common names.

## Notes
- Channel counts come from the MODELS table at the top of server.js; add your console there.
- DM3 spec writes addresses as .../<X>/<Y> (Y=1 when unused). If your console wants a single index, run with OSC_APPEND_Y=0.
- Verified against fake mixers and published/community docs only; not yet tested on real hardware.
- EQ (tap the EQ button on any input strip): HPF/LPF with slope, 4 parametric bands, shelf on bands 1 and 4,
  type (PRECISE/AGGRESSIVE/SMOOTH/LEGACY), bank A/B, EQ on/off. Drag the numbered dots; mouse wheel changes Q.
  EQ is in the DM5/DM7 spec. The DM3 v1.0.0 spec lists no EQ parameters, so a DM3 may ignore them
  (check the traffic log in the menu for replies; newer DM3 firmware/specs may add them).
- Unconfirmed spec details: band "Bypass" is treated as 1 = bypassed; gain is read as dB/100 (+/-18 dB).
- Not included: dynamics, HA gain, solo/cue, real meters.

## Download the ready-made apps (in the `installers/` folder)
GitHub does not accept single files over 100 MB, so each app is stored in two parts. Download both parts of the one you need
(open the file on GitHub and click the download icon), put them in one folder, then join them:

**Mac (Apple Silicon M1-M4, `uname -m` shows arm64)**

    cat OpenMix-1.0.0-arm64-mac.zip.part1 OpenMix-1.0.0-arm64-mac.zip.part2 > OpenMix-1.0.0-arm64-mac.zip

**Mac (Intel, `uname -m` shows x86_64)**

    cat OpenMix-1.0.0-mac.zip.part1 OpenMix-1.0.0-mac.zip.part2 > OpenMix-1.0.0-mac.zip

**Windows (64-bit)**, in Command Prompt:

    copy /b OpenMix-1.0.0-win.zip.part1+OpenMix-1.0.0-win.zip.part2 OpenMix-1.0.0-win.zip

Then unzip. Optional check: `shasum -a 256 <file>.zip` (Mac) or `certutil -hashfile <file>.zip SHA256` (Windows) should match `installers/SHA256SUMS.txt`.
First-run steps (unsigned apps) are below.

## Installers (Mac and Windows)
GitHub builds the apps for you (`.github/workflows/build.yml`), so you do not need a Mac or a Windows PC to make them.
- **Make a release:** `git tag v1.0.0` then `git push origin v1.0.0`. After a few minutes the installers appear under
  the repository's **Releases** page (a `.dmg` for Mac, a setup `.exe` for Windows, plus zips).
- **Just test a build:** Actions tab > "Build installers" > Run workflow, then download the files from the finished run.

### Mac
Apple Silicon (M1-M4): the `arm64` dmg/zip. Intel: the one without `arm64`. Check yours with `uname -m`.
The app is not signed by Apple, so after dragging it to Applications run once in Terminal:

    xattr -cr /Applications/OpenMix.app
    codesign --force --deep --sign - /Applications/OpenMix.app

Open it and allow "local network" access when macOS asks.

### Windows
Run the setup `.exe` (or unzip the zip and run OpenMix.exe). If SmartScreen says "Windows protected your PC", click
"More info" then "Run anyway". Allow **Private networks** when Windows Firewall asks.

The menu item **OpenMix > Phone / tablet address** shows what to open on an iPad or phone.
Build locally: `npm install`, then `npm run dist:mac` (on a Mac) or `npm run dist:win` (on Windows). Run unpackaged: `npm run app`.
