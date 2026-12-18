# OpenMix – StageMix-style remote for Yamaha DM3 / DM5 / DM7 / CL / QL Allen & Heath SQ / CQ / Qu / Avantis / dLive / GLD DiGiCo SD / Quantum and Midas M32 / MR18 / MR12 and QSC TouchMix-16

Browser UI -> small Node bridge -> mixer.
- DM3 / DM5 / DM7: OSC over UDP 49900 (official Yamaha specs).
- CL / QL: RCP text protocol over TCP 49280 (community-documented; Yamaha publishes no spec for these).

## Run
In the menu, pick the **brand** first, then the **console**.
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

## Allen & Heath consoles (MIDI over TCP, port 51325)

Pick the console in the menu, enter its IP, and set the **MIDI channel** to the one configured on the desk
(SQ: Utility > General > MIDI; Avantis/dLive: Utility > Control > MIDI; Qu/GLD: Setup > Control > MIDI). CQ is fixed to channel 1.
Built from Allen & Heath's published MIDI protocol PDFs. **None of it has been tested on a real console.**

| Console | Faders / mute | Pan | Sends to mixes | Names / colours | Scenes | Reads state back |
|---|---|---|---|---|---|---|
| SQ-5/6/7 | yes | inputs, FX return | level + assign (Aux 1-12) | no (kept in OpenMix only) | no | yes |
| CQ | yes | inputs, ST IN | level (Out 1-6) | no | no | yes (reply format undocumented) |
| Qu-16/24/32 | yes | inputs, ST IN, FX | level + assign (7 mixes) | names only | no | state dump on connect |
| Avantis | yes | no | level + assign | names + colours | yes | yes |
| dLive | yes | no | level + assign | names + colours | yes | yes |
| GLD | yes | no | level only | names + colours (unconfirmed layout) | yes | **no, write-only** |

Things to know:
- **SQ / CQ**: set the fader law to **Audio Taper**, otherwise faders land at the wrong dB. SQ/CQ allow few network MIDI clients (CQ and Qu: only one), so close other apps (e.g. the manufacturer's app) first.
- **dLive / Avantis**: buses can be mono or stereo and are configured on the desk. OpenMix addresses mono buses 1..n for Mix (Aux), Grp and Mtx; strips for buses you did not create do nothing. The mixer's channel count varies, extra strips are harmless.
- **GLD** cannot report its state, so faders show what OpenMix last sent. No main-LR or matrix control exists in its protocol.
- **Qu**: Mix 5-7 are the stereo pairs 5/6, 7/8, 9/10. OpenMix sends a keep-alive every 5 s because the Qu drops idle connections after ~12 s.
- EQ for Allen & Heath: only the **dLive** (128 and 64 in) has EQ in its MIDI protocol: 4 parametric bands (freq, gain, width shown as Q) and a high-pass filter on input channels. It has no EQ on/off, shelf, bypass or low-pass, so those controls are hidden. Gain is limited to +-15 dB. SQ, CQ, Qu, GLD and Avantis have no EQ in their official MIDI documents, so there is no EQ button for them. Console replies to EQ requests are assumed to come back as the same NRPN messages (the document does not spell this out).
- Unconfirmed guesses (the PDFs are ambiguous): Qu send-assign and pan "other" byte, GLD name/colour layout, SQ matrix master addresses, mute polarity on the CQ. If something moves the wrong way, tell me what you see and the OSC traffic log (hex) in the menu.

## DiGiCo SD / Quantum (OSC over UDP)

On the console: Setup > External Control > Yes > add device **DiGiCo iPad**, enter the IP of the computer running OpenMix, and pick Send/Receive ports.
In OpenMix choose "DiGiCo SD / Quantum", enter the console IP, set **Console receive port** = the console's Receive port (default 8000) and **Listen port** = the console's Send port (default 9000). Only one OSC device may be active on the console.
Addresses come from the community command list (not an official DiGiCo spec) and were tested only against a fake console.
- Inputs: fader (dB), mute, name, pan, aux sends (level/on). Aux/Group: fader, mute, name. Matrix: fader, mute. Snapshots: recall (number box in the menu).
- EQ on input channels: 4 bands (freq, gain, Q, on, bell/shelf on bands 1 and 4) plus high-pass and low-pass filters (no slope). Q is limited to 0.1-0.85 as in the command list. Assumptions: filter "hi" = high-pass (start with `DIGICO_FILTER_SWAP=1` if yours is reversed) and eq_curve 4 = shelf, 1 = bell. No dynamics EQ.
- No master LR fader or colours. The list shows aux/group faders as 0-1 (inputs/matrix as dB), so their dB readout is approximate; start OpenMix with `DIGICO_BUS_DB=1` to send dB instead.
- Assumptions: mute 1 = muted, pan 0.5 = centre, snapshot recall via `/Snapshots/Recall_Snapshot/{n}`. Channel counts are presets (48/96/144 inputs); extra strips do nothing. The S-Series uses different channel numbers and is not covered.

## Midas M32 family and MR12 / MR18 (OSC over UDP)

Choose "Midas M32 / M32R / M32C / M32 Live" (UDP 10023) or "Midas MR18" / "MR12" (UDP 10024), enter the console IP. No console setup is needed beyond the network.
Faders, mute, names, colours, pan, sends (level/on), main LR and mono, matrix (M32), FX sends (MR), mute groups and scene/snapshot recall.
The port, /xremote keep-alive and snapshot recall of the X AIR protocol are confirmed from Music Tribe's document. The channel addresses and the fader law (0.75 = 0 dB, 1.0 = +10 dB) are from the widely used unofficial X32 protocol and were NOT re-checked against a document here. Tested only against fake consoles. Midas Pro / Heritage / Venice consoles are not covered (different protocols).
- EQ (input channels): 4 bands (freq, gain, Q, bell/shelf on bands 1 and 4), EQ on/off and the high-pass filter, using the X32 / X AIR OSC addresses (frequency 20 Hz-20 kHz, gain +-15 dB, Q 0.3-10, high-pass 20-400 Hz). No band bypass, low-pass or slope. The addresses and scaling are from memory of the unofficial X32 protocol, only the fake-console tests were run.

## QSC TouchMix-16 (unofficial, reverse-engineered)

QSC publishes no control API. This driver follows the community's Touchmix-Revive protocol notes (TouchMix-16, firmware 3.0.9551), implemented from scratch. It is unofficial, not tested on a real mixer, and a firmware update may break it.
1. Put the mixer on your Wi-Fi/router (network settings: join a network instead of creating one).
2. Pick "QSC TouchMix-16" and enter the mixer IP (or `IP:port`). The control port changes after every reboot and is found over mDNS.
3. **On the mixer, open the Wi-Fi device access settings and allow the client `OpenMix-<your computer name>` with access All.** A new client starts with no rights and the mixer silently ignores its changes.
- Works: input 1-16 fader, mute, pan, aux 1-6 sends and send mutes; aux 1-6 and main faders; live updates from the mixer.
- Not available: names, colours, bus/main mutes, stereo inputs, aux 7-10, FX, scenes, mute groups, meters (their addresses are not confirmed).
- EQ (inputs 1-16): 4 bands with freq, gain, Q and band on/off, using the parameter IDs and scalings from the Touchmix-Revive notes (freq 20 Hz-20 kHz, gain +-15 dB, Q 0.4-4). No shelf/type, high-pass or low-pass (those IDs are not documented there). The editor shows live changes made after you connect; the band values stored in the mixer at connect time are not read yet, so the curve starts flat until a band is moved.
- Initial state is read from the mixer's config file on connect; how that file marks values is not confirmed, so if it can't be read, faders show unknown until they move (see the traffic log).
- Only one session per computer is known to work; close other tools talking to the mixer.

## Not supported
- **QSC TouchMix-8 / TouchMix-30**: QSC states TouchMix has no API; only the TouchMix-16 is covered (below).


## Yamaha RIVAGE PM and TF, Behringer
- **RIVAGE PM10 / PM7 / PM5 / DSP-RX-EX**: Yamaha's official RIVAGE PM OSC spec (same addresses as the DM series, UDP 49900), including the EQ (4 bands, HPF/LPF). The spec only has "set", no query, so faders shown here may not follow the console.
- **TF5 / TF3 / TF1 / TF-RACK**: RCP over TCP like CL/QL. Only input-channel commands are documented (fader, on, name, pan, mix sends). EQ is probed on connect like CL/QL and may be rejected. TF-RACK counts are assumed equal to the TF5. No scenes.
- **Behringer X32 family and XR18 / XR16 / XR12 (X AIR)**: same OSC protocol as the Midas M32 / MR18 (UDP 10023 / 10024), including the EQ.
- **Not built**: Soundcraft (Ui / Si / Vi), PreSonus StudioLive and Avid VENUE S6L. Avid's OSC address list is not public, and I could not get a reliable protocol description for the Soundcraft and PreSonus network protocols. Send the protocol document and I can add them.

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

## Mac app
Prebuilt (unsigned): OpenMix-1.2.0-arm64-mac.zip (Apple Silicon: M1/M2/M3/M4) or OpenMix-1.2.0-mac.zip (Intel).
Check yours with:  uname -m   (arm64 = Apple Silicon, x86_64 = Intel)
1. Unzip, drag OpenMix.app to Applications.
2. The app is not signed by Apple, so run once in Terminal:
       xattr -cr /Applications/OpenMix.app
       codesign --force --deep --sign - /Applications/OpenMix.app
3. Open it. Allow "local network" access when macOS asks, or it cannot reach the mixer.
Menu: OpenMix > "Phone / tablet address..." shows the address to open on an iPad or phone.
Build it yourself on a Mac:  npm install  then  npm run dist   (output in dist/)
Run without packaging:       npm run app

## Windows app
Prebuilt (unsigned, 64-bit): OpenMix-1.2.0-win.zip
1. Right-click the zip > Extract All, put the folder anywhere (e.g. C:\OpenMix).
2. Double-click OpenMix.exe. Windows SmartScreen may say "Windows protected your PC": click "More info" then "Run anyway".
3. When Windows Firewall asks, tick "Private networks" and click Allow, otherwise it cannot reach the mixer or serve phones/tablets.
Menu: OpenMix > "Phone / tablet address..." (Ctrl+Shift+A).
Make a proper installer (.exe) on a Windows PC:  npm install  then  npm run dist:win   (output in dist/)

