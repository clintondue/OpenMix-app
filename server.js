// OpenMix bridge server
// Browser (WebSocket)  <->  this server  <->  Yamaha mixer
//   DM3 / DM5 / DM7 : OSC over UDP 49900
//   CL / QL         : RCP text protocol over TCP 49280 (community-documented, not an official Yamaha spec)
// Run:  node server.js            -> starts in simulator mode (no mixer needed)
//       MIXER_IP=192.168.1.50 node server.js  -> connects to a real mixer at startup
const http = require('http');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const net = require('net');
const { WebSocketServer } = require('ws');
const AH = require('./ah');
const DG = require('./digico');
const MX = require('./midas');
const TM = require('./tm');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const OSC_PORT = Number(process.env.OSC_PORT) || 49900;
const RCP_PORT = Number(process.env.RCP_PORT) || 49280;
// The DM3 OSC spec writes every address as .../<X>/<Y>, with Y = 1 when a parameter has no
// second index. The DM7 examples show a single index. Set OSC_APPEND_Y=0 if your console wants that.
const APPEND_Y = process.env.OSC_APPEND_Y !== '0';

// ---------- Mixer model (DM3 channel counts; edit for other consoles) ----------
// Channel counts per console.
// DM3: Yamaha DM3 OSC spec v1.0.0.  DM7 / DM5: Yamaha "DM Series OSC Specifications" v2.0.0 (Sep 30, 2026).
// DM5/DM7 have no stereo-input, FX-return or FX channels in that spec, so those are 0 (hidden).
// 'scene': DM3 recalls with an integer (ssrecall_ex), DM7/DM5 with a string like "4.00" (ssrecallt_ex).
const MODELS = {
  DM3:  { label: 'DM3 / DM3S',            inch: 16,  stin: 2, fxrtn: 4, mix: 6,  mtrx: 2,  fx: 2, st: 1, mg: 6,  scene: 'int', sceneMax: 99 },
  DM5:  { label: 'DM5 (60 ch)',           inch: 60,  stin: 0, fxrtn: 0, mix: 24, mtrx: 12, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 499 },
  DM5C: { label: 'DM5 Compact (48 ch)',   inch: 48,  stin: 0, fxrtn: 0, mix: 24, mtrx: 12, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 499 },
  DM7:  { label: 'DM7 (120 ch)',          inch: 120, stin: 0, fxrtn: 0, mix: 48, mtrx: 12, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 499 },
  DM7C: { label: 'DM7 Compact (72 ch)',   inch: 72,  stin: 0, fxrtn: 0, mix: 48, mtrx: 12, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 499 },
};
// RIVAGE PM: Yamaha "RIVAGE PM OSC Specifications" v1.02 (same OSC addresses as the DM series, UDP 49900). Counts from that spec.
// The spec lists only "set" (no query), so the console may not report its state back to OpenMix.
Object.assign(MODELS, {
  PM10: { label: 'RIVAGE PM10 (DSP-R10, 144 ch)',            inch: 144, stin: 0, fxrtn: 0, mix: 72, mtrx: 36, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 999, note: 'RIVAGE PM: OSC over UDP 49900; set the console\'s OSC/remote device to this computer. Yamaha\'s OSC spec only has "set", so fader positions shown here may not follow the console.' },
  PM7:  { label: 'RIVAGE PM7 (CSD-R7, 144 ch)',              inch: 144, stin: 0, fxrtn: 0, mix: 60, mtrx: 36, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 999 },
  PM5:  { label: 'RIVAGE PM5 / PM3 (DSP-RX, 120 ch)',        inch: 120, stin: 0, fxrtn: 0, mix: 48, mtrx: 24, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 999 },
  PMEX: { label: 'RIVAGE DSP-RX-EX (288 ch)',                inch: 288, stin: 0, fxrtn: 0, mix: 72, mtrx: 36, fx: 0, st: 2, mg: 12, scene: 'str', sceneMax: 999 },
});
for (const k of ['PM7', 'PM5', 'PMEX']) MODELS[k].note = MODELS.PM10.note;
// CL / QL: RCP over TCP. Counts from Yamaha's CL and QL specs pages (CL5 72+8, CL3 64+8, CL1 48+8, QL5 64+8, QL1 32+8).
// Yamaha's pages leave the CL3/CL1/QL1 bus counts blank; they are assumed equal to CL5/QL5 (CL: 24 mix, 8 matrix; QL: 16 mix, 8 matrix).
// 'st' = Stereo + Mono master. Mute groups: address unverified, so mg: 0.
// EQ over RCP on CL/QL is EXPERIMENTAL: the DM7/RIVAGE-style addresses are probed on connect (see eqProbe).
const RCP_COLORS = ['Blue', 'Green', 'Orange', 'Pink', 'Purple', 'Red', 'SkyBlue', 'Yellow', 'Off'];
const RCP = { proto: 'rcp', eq: 'experimental', colors: RCP_COLORS, scene: 'rcp', sceneMax: 300, stin: 8, fxrtn: 0, mtrx: 8, fx: 0, st: 2, mg: 0 };
Object.assign(MODELS, {
  CL5: { ...RCP, label: 'CL5 (72+8 ch)', inch: 72, mix: 24 },
  CL3: { ...RCP, label: 'CL3 (64+8 ch)', inch: 64, mix: 24 },
  CL1: { ...RCP, label: 'CL1 (48+8 ch)', inch: 48, mix: 24 },
  QL5: { ...RCP, label: 'QL5 (64+8 ch)', inch: 64, mix: 16 },
  QL1: { ...RCP, label: 'QL1 (32+8 ch)', inch: 32, mix: 16 },
});
// Yamaha TF: RCP over TCP like CL/QL. Channel counts from Yamaha's TF specs page (matrix, ST IN and FX return are not addressed here). TF-RACK counts are assumed equal to the TF5.
// Only the input channel paths are documented for TF (fader, on, label, pan, mix sends); EQ is probed on connect like CL/QL. Scenes are left out (unverified).
const TF = { proto: 'rcp', eq: 'experimental', colors: RCP_COLORS, scene: 'rcp', sceneMax: 0, stin: 0, fxrtn: 0, mtrx: 0, fx: 0, st: 1, mg: 0, mix: 20 };
Object.assign(MODELS, {
  TF5:    { ...TF, label: 'TF5 (40 ch)', inch: 40 },
  TF3:    { ...TF, label: 'TF3 (40 ch)', inch: 40 },
  TF1:    { ...TF, label: 'TF1 (32 ch)', inch: 32 },
  TFRACK: { ...TF, label: 'TF-RACK (40 ch)', inch: 40 },
});
function buildTypes(m) {
  const midi = ['midi', 'digico', 'xosc', 'tm'].includes(m.proto);
  const sp = (k) => midi ? (m.sendTypes || []).includes(k) : true;
  const pn = (k) => midi ? (m.panTypes || []).includes(k) : true;
  return [
    { key: 'InCh', label: 'CH', count: m.inch, sends: sp('InCh'), pan: pn('InCh') },
    { key: 'StInCh', label: 'ST IN', count: m.stin, sends: sp('StInCh'), pan: pn('StInCh') },
    { key: 'FxRtnCh', label: 'FX RTN', count: m.fxrtn, sends: sp('FxRtnCh'), pan: pn('FxRtnCh') },
    { key: 'Mix', label: 'MIX', count: m.mix },
    { key: 'Grp', label: 'GRP', count: m.grp || 0 },
    { key: 'Mtrx', label: 'MTX', count: m.mtrx },
    { key: 'Fx', label: 'FX', count: m.fx },
    { key: 'St', label: 'ST', count: m.st },
  ];
}
Object.assign(MODELS, AH.MODELS, DG.MODELS, MX.MODELS, TM.MODELS);
const BRANDS = {};                                     // model key -> brand name (shown in the first dropdown)
for (const k of Object.keys(MODELS)) BRANDS[k] = 'Yamaha';
for (const [brand, mod] of [['Allen & Heath', AH], ['DiGiCo', DG], ['Midas', MX], ['QSC', TM]]) for (const k of Object.keys(mod.MODELS)) BRANDS[k] = (brand === 'Midas' && k.startsWith('B_')) ? 'Behringer' : brand;
let modelName = (process.env.MODEL || 'DM3').toUpperCase();
if (!MODELS[modelName]) modelName = 'DM3';
let TYPES = buildTypes(MODELS[modelName]);
let MIXES = MODELS[modelName].mix;
let MUTE_GROUPS = MODELS[modelName].mg;
const COLORS = ['Blue', 'Green', 'Orange', 'Pink', 'Purple', 'Red', 'SkyBlue', 'Yellow', 'Cyan', 'Magenta', 'Off'];

const SIM_NAMES = ['Kick', 'Snare', 'HiHat', 'Tom 1', 'Tom 2', 'OH L', 'OH R', 'Bass', 'Gtr 1', 'Gtr 2', 'Keys L', 'Keys R', 'Vox 1', 'Vox 2', 'BV 1', 'BV 2'];
const SIM_COLORS = ['Red', 'Red', 'Red', 'Red', 'Red', 'Orange', 'Orange', 'Blue', 'Green', 'Green', 'Purple', 'Purple', 'Yellow', 'Yellow', 'Pink', 'Pink'];

const key = (type, ch) => `${type}:${ch}`;
const skey = (type, ch, mix) => `${type}:${ch}:${mix}`;

function initState(sim) {
  const s = { ch: {}, sends: {}, mg: Array(MUTE_GROUPS).fill(0), scene: null };
  for (const t of TYPES) {
    for (let c = 1; c <= t.count; c++) {
      let name = `${t.label}${t.count > 1 ? c : ''}`;
      let color = 'Blue';
      if (sim) {
        if (t.key === 'InCh') { name = SIM_NAMES[c - 1] || `CH${c}`; color = SIM_COLORS[c - 1] || 'Blue'; }
        else if (t.key === 'Mix') { name = `MIX${c}`; color = 'Green'; }
        else if (t.key === 'St') { name = `ST${t.count > 1 ? c : ''}`; color = 'Orange'; }
        else if (t.key === 'FxRtnCh') { name = `FXR${c}`; color = 'Cyan'; }
        else if (t.key === 'StInCh') { name = `ST IN${c}`; color = 'SkyBlue'; }
      }
      s.ch[key(t.key, c)] = { level: sim ? (t.key === 'St' ? 0 : -2000 + ((c * 337) % 1200)) : -32768, on: 1, name, color, pan: 0 };
      if (t.sends) for (let m = 1; m <= MIXES; m++) s.sends[skey(t.key, c, m)] = { level: -32768, on: MODELS[modelName].noSendOn ? 1 : 0 };
    }
  }
  s.eq = {};
  for (let c = 1; c <= TYPES[0].count; c++) s.eq[c] = defaultEq();
  return s;
}

// ---------- EQ model (DM7 OSC spec: HPF / LPF / PEQ on input channels) ----------
// Values are stored RAW as the mixer sends them: freq = Hz*10, gain = dB*100, q = Q*1000.
function defaultEq() {
  const e = { on: 1, type: 'PRECISE', bank: 0, lowShelf: 0, highShelf: 0,
    'hpf.on': 0, 'hpf.freq': 800, 'hpf.slope': 12, 'lpf.on': 0, 'lpf.freq': 200000, 'lpf.slope': 12 };
  const f = [1000, 4000, 25000, 80000];
  for (let b = 1; b <= 4; b++) { e[`b${b}.freq`] = f[b - 1]; e[`b${b}.gain`] = 0; e[`b${b}.q`] = 1000; e[`b${b}.bypass`] = 0; }
  return e;
}
const EQ_FIXED = {
  on: ['PEQ/On', 'i'], type: ['PEQ/Type', 's'], bank: ['PEQ/BankSelect', 'i'],
  lowShelf: ['PEQ/LowShelving/On', 'i'], highShelf: ['PEQ/HighShelving/On', 'i'],
  'hpf.on': ['HPF/On', 'i'], 'hpf.freq': ['HPF/Freq', 'i'], 'hpf.slope': ['HPF/Slope', 'i'],
  'lpf.on': ['LPF/On', 'i'], 'lpf.freq': ['LPF/Freq', 'i'], 'lpf.slope': ['LPF/Slope', 'i'],
};
const EQ_BAND = { freq: 'Freq', gain: 'Gain', q: 'Q', bypass: 'Bypass' };
const EQ_RANGE = { freq: [200, 200000], gain: [-1800, 1800], q: [100, 16000] };
const EQ_PATH_TO_KEY = {};
for (const k in EQ_FIXED) EQ_PATH_TO_KEY['MIXER:Current/InCh/' + EQ_FIXED[k][0]] = k;
// returns [path, tag, bandIndexOrUndefined] or null
function eqPath(k) {
  if (EQ_FIXED[k]) return ['MIXER:Current/InCh/' + EQ_FIXED[k][0], EQ_FIXED[k][1], undefined];
  const m = /^b([1-4])\.(freq|gain|q|bypass)$/.exec(k);
  if (m) return [`MIXER:Current/InCh/PEQ/Band/${EQ_BAND[m[2]]}`, 'i', Number(m[1])];
  return null;
}
function eqKeyFromPath(path, y) {
  const fixed = EQ_PATH_TO_KEY[path]; if (fixed) return fixed;
  const m = /^MIXER:Current\/InCh\/PEQ\/Band\/(Freq|Gain|Q|Bypass)$/.exec(path);
  if (m && y >= 1 && y <= 4) return `b${y}.${m[1].toLowerCase()}`;
  return null;
}
function applyEq(ch, k, value) {
  const e = state.eq[ch]; if (!e || !(k in e)) return;
  if (k === 'type') e[k] = String(value);
  else {
    let v = Number(value);
    const kind = /\.freq$/.test(k) ? 'freq' : /\.gain$/.test(k) ? 'gain' : /\.q$/.test(k) ? 'q' : null;
    if (kind) v = Math.max(EQ_RANGE[kind][0], Math.min(EQ_RANGE[kind][1], v));
    if (/\.slope$/.test(k)) v = k.startsWith('lpf') ? Math.max(6, Math.min(12, v)) : Math.max(6, Math.min(24, v));
    if (/(^on$|\.on$|bypass|bank|Shelf)/.test(k)) v = v ? 1 : 0;
    e[k] = v; value = v;
  }
  broadcast({ t: 'eq', ch, k, value: e[k] });
}
function setEq(ch, k, value) {
  const p = eqPath(k); if (!p || !state.eq[ch]) return;
  applyEq(ch, k, value);
  if (mode === 'real' && (isDigico() || isMidi()) && driver && driver.eqSet) { queueMidi(driver.eqSet(ch, k, state.eq[ch][k]), true); return; }
  if (mode === 'real' && !(isRcp() && eqProbe === 'unsupported')) {
    emit('set', p[0], ch, p[2], p[1], state.eq[ch][k]);
    if (k === 'bank') requestEq(ch); // bands differ per bank
  }
}
function requestEq(ch) {
  if ((isDigico() || isMidi()) && driver && driver.eqGet) { queueMidi(driver.eqGet(ch), false); return; }
  for (const k in state.eq[ch]) { const p = eqPath(k); if (p) emit('get', p[0], ch, p[2]); }
}

// ---------- Parameter addressing ----------
function paramPath(type, param) {
  const b = `MIXER:Current/${type}/`;
  switch (param) {
    case 'level': return [b + 'Fader/Level', 'i'];
    case 'on': return [b + 'Fader/On', 'i'];
    case 'name': return [b + 'Label/Name', 's'];
    case 'color': return [b + 'Label/Color', 's'];
    case 'pan': return [b + 'ToSt/Pan', 'i'];
    case 'sendLevel': return [b + 'ToMix/Level', 'i'];
    case 'sendOn': return [b + 'ToMix/On', 'i'];
  }
  return null;
}
const MG_PATH = 'MIXER:Current/MuteGrpCtrl/On';

// reverse lookup: path -> {type, param}
const REVERSE = {};
for (const t of TYPES) for (const p of ['level', 'on', 'name', 'color', 'pan', 'sendLevel', 'sendOn']) {
  if ((p === 'pan' || p.startsWith('send')) && !(t.sends)) continue;
  REVERSE[paramPath(t.key, p)[0]] = { type: t.key, param: p };
}

// ---------- OSC encode / decode ----------
const pad4 = (n) => (n + 3) & ~3;
function oscString(str) {
  const b = Buffer.from(str + '\0');
  return Buffer.concat([b, Buffer.alloc(pad4(b.length) - b.length)]);
}
function oscEncode(address, tag, value) {
  const parts = [oscString(address)];
  if (tag) {
    parts.push(oscString(',' + tag));
    if (tag === 'f') { const b = Buffer.alloc(4); b.writeFloatBE(Number(value)); parts.push(b); }
    else if (tag === 'i') { const b = Buffer.alloc(4); b.writeInt32BE(value | 0); parts.push(b); }
    else if (tag === 's') parts.push(oscString(String(value)));
  } else parts.push(oscString(','));
  return Buffer.concat(parts);
}
function readString(buf, off) {
  let end = off; while (end < buf.length && buf[end] !== 0) end++;
  return [buf.toString('utf8', off, end), pad4(end + 1)];
}
function oscDecode(buf) {
  try {
    let [address, off] = readString(buf, 0);
    if (off >= buf.length) return { address, args: [] };
    let [tags, o2] = readString(buf, off); off = o2;
    const args = [];
    for (const t of tags.slice(1)) {
      if (t === 'i') { args.push(buf.readInt32BE(off)); off += 4; }
      else if (t === 'f') { args.push(buf.readFloatBE(off)); off += 4; }
      else if (t === 's') { const [s, n] = readString(buf, off); args.push(s); off = n; }
      else break;
    }
    return { address, args };
  } catch (e) { return null; }
}

// ---------- Server state ----------
let mode = 'sim';             // 'sim' | 'real'
let host = null;
let state = initState(true);
let udp = null;
let rx = 0, tx = 0, lastRx = 0;
const sendQueue = [];
const clients = new Set();
const oscLog = [];

function logOsc(dir, text) {
  const line = { dir, text, ts: Date.now() };
  oscLog.push(line); if (oscLog.length > 80) oscLog.shift();
  broadcast({ t: 'log', line });
}
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(data);
}

// ---------- Real mixer I/O ----------
const isRcp = () => MODELS[modelName].proto === 'rcp';
const isMidi = () => ['midi', 'tm'].includes(MODELS[modelName].proto);
let tmPort = null;
const isDigico = () => ['digico', 'xosc'].includes(MODELS[modelName].proto);   // driver-based OSC over UDP
let oscSendPort = OSC_PORT, dgSend = 8000, dgListen = 9000;
let driver = null, midiBase = 1, midiFeed = null;
function queueMidi(bufs, prio) { for (const b of bufs) (prio ? prioQueue : sendQueue).push(b); }
// Two lanes: user changes ("set") go first, the bulk startup "get" requests fill in behind them.
const prioQueue = [];
function queueOsc(address, tag, value) { (/\/set\//.test(address) ? prioQueue : sendQueue).push([address, tag, value]); }
function queueRcp(line) { (/^set /.test(line) || /^ssrecall/.test(line) ? prioQueue : sendQueue).push(line); }
let lastTx = 0;
setInterval(() => {
  const lane = prioQueue.length ? prioQueue : sendQueue;
  const item = lane[0];
  if (!item) return;
  if (Buffer.isBuffer(item)) {                          // raw MIDI bytes (Allen & Heath), TCP
    if (!tcp || !tcpReady || Date.now() - lastTx < 5) return;
    lane.shift(); lastTx = Date.now();
    tcp.write(item); tx++;
    if (item[0] !== 0xFE) logOsc('out', [...item.subarray(0, 26)].map((b) => b.toString(16).padStart(2, '0')).join(' ') + (item.length > 26 ? ' …' : ''));
    return;
  }
  if (typeof item === 'string') {                       // RCP text line (TCP). Paced: consoles dislike bursts.
    if (!tcp || !tcpReady || Date.now() - lastTx < 8) return;
    lane.shift(); lastTx = Date.now();
    tcp.write(item + '\n'); tx++;
    if (!item.startsWith('devstatus')) logOsc('out', item);
    return;
  }
  lane.shift();
  if (!udp || !host) return;
  const [address, tag, value] = item;
  udp.send(oscEncode(address, tag, value), oscSendPort, host, (err) => { if (err) logOsc('err', err.message); });
  tx++;
  logOsc('out', tag ? `${address} ${value}` : address);
}, 3);

function oscAddr(action, path, x, y) {
  return `/yosc:req/${action}/${path}/${x}` + (y !== undefined ? `/${y}` : APPEND_Y ? '/1' : '');
}

// One entry point for "get/set a parameter" that works for both protocols.
// x = channel (1-based), y = second index (1-based, e.g. the mix number) or undefined.
function emit(action, path, x, y, tag, value) {
  if (isMidi() || isDigico()) return;
  if (!isRcp()) return queueOsc(oscAddr(action, path, x, y), tag, value);
  const type = (/^MIXER:Current\/([A-Za-z]+)\//.exec(path) || [])[1];
  if (path === MG_PATH) return;                                          // address unverified on CL/QL
  if (/\/(PEQ|HPF|LPF)\//.test(path) && (MODELS[modelName].eq === false || eqProbe === 'unsupported')) return;
  const y0 = y === undefined ? 0 : y - 1;                               // RCP counts from 0
  const xs = action === 'get' ? [rcpIdx(type, x)[0]] : rcpIdx(type, x);
  for (const xi of xs) {
    let line = `${action} ${path} ${xi} ${y0}`;
    if (action === 'set') line += ' ' + (tag === 's' ? JSON.stringify(String(value)) : (Number(value) | 0));
    queueRcp(line);
  }
}
// Strip number -> RCP channel index(es). Stereo inputs are 2 entries each (L = 2n, R = 2n+1);
// the St bus is ST L (0), ST R (1) and MONO (2).
function rcpIdx(type, ch) {
  if (type === 'StInCh') return [2 * (ch - 1), 2 * (ch - 1) + 1];
  if (type === 'St') return ch === 1 ? [0, 1] : [2];
  return [ch - 1];
}
function rcpChFromIdx(type, x) {
  if (type === 'StInCh') return x % 2 === 0 ? Math.floor(x / 2) + 1 : null;   // follow the L side
  if (type === 'St') return x === 0 ? 1 : x === 2 ? 2 : null;
  return x + 1;
}

// ---- RCP (TCP) connection ----
let eqProbe = 'unknown', probePending = 0, probeOk = 0;   // CL/QL EQ capability: 'unknown' | 'ok' | 'unsupported'
let tcp = null, tcpReady = false, tcpBuf = '', wantTcp = false, keepTimer = null;
function connectTcp(ip) {
  wantTcp = true; tcpBuf = '';
  const midi = isMidi();
  const sock = net.createConnection({ host: ip, port: midi ? (tmPort || MODELS[modelName].port) : RCP_PORT });
  tcp = sock; sock.setNoDelay(true);
  sock.on('connect', () => {
    tcpReady = true; logOsc('in', `TCP connected to ${ip}:${midi ? (tmPort || MODELS[modelName].port) : RCP_PORT}`);
    requestAll();
    if (MODELS[modelName].eq === 'experimental') {          // probe: first replies tell us whether EQ is reachable
      eqProbe = 'unknown'; probePending = 3; probeOk = 0; broadcast({ t: 'eqStatus', status: eqProbe });
      for (const [pth, y] of [['MIXER:Current/InCh/HPF/On', 0], ['MIXER:Current/InCh/PEQ/On', 0], ['MIXER:Current/InCh/PEQ/Band/Freq', 0]])
        prioQueue.push(`get ${pth} 0 ${y}`);
    }
    clearInterval(keepTimer);
    if (midi) { if (driver && driver.keepalive) keepTimer = setInterval(() => queueMidi([driver.keepalive], true), 5000); }
    else keepTimer = setInterval(() => queueRcp('devstatus runmode'), 5000);
  });
  sock.on('data', (d) => {
    if (midi) { rx++; lastRx = Date.now(); if (midiFeed) midiFeed(d); return; }
    tcpBuf += d.toString('utf8'); let i;
    while ((i = tcpBuf.indexOf('\n')) >= 0) { const line = tcpBuf.slice(0, i).replace(/\r$/, ''); tcpBuf = tcpBuf.slice(i + 1); if (line) onRcpLine(line); }
  });
  sock.on('error', (e) => logOsc('err', e.message));
  sock.on('close', () => {
    tcpReady = false; clearInterval(keepTimer);
    if (tcp === sock) tcp = null;
    if (wantTcp && mode === 'real') setTimeout(() => { if (wantTcp && mode === 'real' && !tcp) { logOsc('err', 'reconnecting…'); if (MODELS[modelName].proto === 'tm') TM.discoverPort(ip).then((p) => { if (p) tmPort = p; if (wantTcp && mode === 'real' && !tcp) connectTcp(ip); }); else connectTcp(ip); } }, 2000);
  });
}
function tokenizeRcp(line) {
  const out = []; const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g; let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
  return out;
}
function onRcpLine(line) {
  rx++; lastRx = Date.now();
  if (/devstatus/.test(line)) return;
  logOsc(/^ERROR/.test(line) ? 'err' : 'in', line);
  const t = tokenizeRcp(line);
  if (probePending > 0 && t[0] !== 'NOTIFY') {            // replies arrive in order, and the 3 probes were sent first
    probePending--; if (t[0] !== 'ERROR') probeOk++;
    if (probePending === 0) { eqProbe = probeOk > 0 ? 'ok' : 'unsupported'; broadcast({ t: 'eqStatus', status: eqProbe }); }
  }
  if (/\/InCh\/(PEQ|HPF|LPF)\//.test(t[2] || '') && ['OK', 'OKm', 'NOTIFY'].includes(t[0]) && t[5] !== undefined) {
    const k = eqKeyFromPath(t[2], Number(t[4]) + 1), ch = Number(t[3]) + 1;
    if (k && state.eq[ch]) applyEq(ch, k, k === 'type' ? t[5] : Number(t[5]));
    return;
  }
  if (!['OK', 'OKm', 'NOTIFY'].includes(t[0]) || !['get', 'set'].includes(t[1])) return;
  const r = REVERSE[t[2]]; if (!r) return;
  const ch = rcpChFromIdx(r.type, Number(t[3])); if (ch === null || !state.ch[key(r.type, ch)]) return;
  const mix = r.param.startsWith('send') ? Number(t[4]) + 1 : undefined;
  if (t[5] === undefined) return;
  const v = (r.param === 'name' || r.param === 'color') ? t[5] : Number(t[5]);
  applyLocal(r.type, ch, r.param, mix, v, true);
}

function requestParam(type, param, ch, mix) {
  if (isMidi() || isDigico()) { if (driver) queueMidi(driver.get(type, ch, param, mix), false); return; }
  const [path] = paramPath(type, param);
  emit('get', path, ch, param.startsWith('send') ? mix : undefined);
}
function requestAll() {
  if ((isMidi() || isDigico()) && driver) queueMidi(driver.initGets(), false);
  if (isDigico() && driver && driver.keepaliveOsc) queueMidi(driver.keepaliveOsc.map((k) => k.slice()), true);
  for (const t of TYPES) for (let c = 1; c <= t.count; c++) {
    for (const p of ['level', 'on', 'name', 'color']) requestParam(t.key, p, c);
    if (t.pan) requestParam(t.key, 'pan', c);
  }
  if (isMidi() || isDigico()) { if (driver) { for (let g = 1; g <= MUTE_GROUPS; g++) queueMidi(driver.muteGroupGet(g), false); } return; }
  for (let g = 1; g <= MUTE_GROUPS; g++) emit('get', MG_PATH, g);
}
function requestSends(mix) {
  for (const t of TYPES) if (t.sends) for (let c = 1; c <= t.count; c++) {
    requestParam(t.key, 'sendLevel', c, mix); requestParam(t.key, 'sendOn', c, mix);
  }
}

function connectReal(ip) {
  disconnectUdp();
  host = ip; mode = 'real'; rx = tx = 0; lastRx = 0; eqProbe = 'unknown'; probePending = 0;
  state = initState(false);
  if (isMidi()) {
    if (MODELS[modelName].proto === 'tm') {
      let h = ip, p = null; const mm = /^(.*):(\d+)$/.exec(ip); if (mm) { h = mm[1]; p = Number(mm[2]); }
      host = h; tmPort = null;
      driver = TM.createDriver(MODELS[modelName], TYPES);
      midiFeed = driver.parser(onMidiEvent, (b) => { if (tcp && tcpReady) tcp.write(b); }, (t) => logOsc('in', t));
      const mine = driver, go = (port) => { if (driver !== mine || mode !== 'real') return; tmPort = port; connectTcp(h); };
      if (p) go(p); else { logOsc('out', 'looking up the mixer port over mDNS…'); TM.discoverPort(h).then((port) => { logOsc('in', port ? 'mixer port ' + port : 'mDNS found nothing, trying ' + TM.DEFAULT_PORT); go(port || TM.DEFAULT_PORT); }); }
      broadcast({ t: 'init', ...fullInit() }); return;
    }
    tmPort = null;
    driver = AH.createDriver(MODELS[modelName], midiBase, TYPES);
    midiFeed = driver.parser(onMidiEvent);
    connectTcp(ip); broadcast({ t: 'init', ...fullInit() }); return;
  }
  if (isDigico()) {
    const x = MODELS[modelName].proto === 'xosc';
    driver = (x ? MX : DG).createDriver(MODELS[modelName]); oscSendPort = x ? MODELS[modelName].oscPort : dgSend;
    if (driver.keepaliveOsc) keepTimer = setInterval(() => queueMidi(driver.keepaliveOsc.map((k) => k.slice()), true), 8000);
  }
  else oscSendPort = OSC_PORT;
  if (isRcp()) { connectTcp(ip); broadcast({ t: 'init', ...fullInit() }); return; }
  udp = dgram.createSocket('udp4');
  udp.on('error', (e) => logOsc('err', e.message));
  udp.on('message', (buf) => {
    rx++; lastRx = Date.now();
    const m = oscDecode(buf);
    if (!m) return;
    logOsc('in', `${m.address} ${m.args.join(' ')}`);
    if (isDigico()) { const ev = driver && driver.parse(m); if (ev) onMidiEvent(ev); return; }
    handleIncoming(m);
  });
  udp.bind(MODELS[modelName].ports ? dgListen : 0, () => { requestAll(); });
  broadcast({ t: 'init', ...fullInit() });
}
function onMidiEvent(ev) {
  if (ev.eq) { if (state.eq[ev.ch]) applyEq(ev.ch, ev.k, ev.value); return; }
  if (ev.mg) { if (ev.mg >= 1 && ev.mg <= MUTE_GROUPS) { state.mg[ev.mg - 1] = ev.value ? 1 : 0; broadcast({ t: 'mg', g: ev.mg, value: state.mg[ev.mg - 1] }); } return; }
  applyLocal(ev.type, ev.ch, ev.param, ev.mix, ev.value, true);
}
function disconnectUdp() {
  driver = null; midiFeed = null;
  if (udp) { try { udp.close(); } catch (e) {} udp = null; }
  wantTcp = false; clearInterval(keepTimer); if (tcp) { try { tcp.destroy(); } catch (e) {} tcp = null; } tcpReady = false;
  sendQueue.length = 0; prioQueue.length = 0;
}
function startSim() {
  disconnectUdp(); mode = 'sim'; host = null; state = initState(true);
  broadcast({ t: 'init', ...fullInit() });
}

// Accepts replies/notifications such as /yosc:res/set/<path>/<x>/<y> <value>
function handleIncoming(m) {
  const mt = /^\/yosc:[a-z]+\/(?:set|get|ntf)\/(MIXER:Current\/[A-Za-z]+(?:\/[A-Za-z][A-Za-z0-9]*){1,3})\/(\d+)(?:\/(\d+))?$/.exec(m.address);
  if (!mt || m.args.length === 0) return;
  const [, path, xs, ys] = mt;
  const x = Number(xs), y = ys ? Number(ys) : undefined;
  if (path === MG_PATH) { state.mg[x - 1] = Number(m.args[0]) ? 1 : 0; broadcast({ t: 'mg', g: x, value: state.mg[x - 1] }); return; }
  if (/^MIXER:Current\/InCh\/(PEQ|HPF|LPF)\//.test(path)) {
    const k = eqKeyFromPath(path, y);
    if (k && state.eq[x]) applyEq(x, k, m.args[0]);
    return;
  }
  const r = REVERSE[path]; if (!r) return;
  applyLocal(r.type, x, r.param, y, m.args[0], true);
}

// ---------- State changes ----------
function applyLocal(type, ch, param, mix, value, fromMixer) {
  if (param.startsWith('send')) {
    const s = state.sends[skey(type, ch, mix)]; if (!s) return;
    if (param === 'sendLevel') s.level = Number(value); else s.on = Number(value) ? 1 : 0;
  } else {
    const c = state.ch[key(type, ch)]; if (!c) return;
    if (param === 'level' || param === 'pan') c[param] = Number(value);
    else if (param === 'on') c.on = Number(value) ? 1 : 0;
    else c[param] = String(value);
  }
  broadcast({ t: 'upd', type, ch, param, mix, value: param === 'on' || param === 'sendOn' ? (Number(value) ? 1 : 0) : value });
}

function handleSet(msg) {
  const { type, ch, param, mix } = msg; let { value } = msg;
  if (!paramPath(type, param)) return;
  if (param === 'name') value = String(value).slice(0, 8);
  applyLocal(type, ch, param, mix, value);
  if (mode === 'real' && (isMidi() || isDigico())) { if (driver) queueMidi(driver.set(type, ch, param, mix, value), true); return; }
  if (mode === 'real') {
    const [path, tag] = paramPath(type, param);
    emit('set', path, ch, param.startsWith('send') ? mix : undefined, tag, value);
  }
}

function setModel(name) {
  if (!MODELS[name]) return;
  if (mode === 'real') { startSim(); }
  modelName = name; TYPES = buildTypes(MODELS[name]); MIXES = MODELS[name].mix; MUTE_GROUPS = MODELS[name].mg;
  if (mode === 'real') { state = initState(false); requestAll(); } else state = initState(true);
  broadcast({ t: 'init', ...fullInit() });
}

function fullInit() {
  return { sceneMax: MODELS[modelName].sceneMax, model: modelName, models: Object.fromEntries(Object.entries(MODELS).map(([k, v]) => [k, v.label])), brands: BRANDS, types: TYPES, mixes: MIXES, muteGroups: MUTE_GROUPS, colors: MODELS[modelName].colors || COLORS, eqSupported: MODELS[modelName].eq !== false, eqExperimental: MODELS[modelName].eq === 'experimental', eqNoBank: !!MODELS[modelName].eqNoBank, eqNoOn: !!MODELS[modelName].eqNoOn, eqNoShelf: !!MODELS[modelName].eqNoShelf, eqNoBypass: !!MODELS[modelName].eqNoBypass, eqNoLpf: !!MODELS[modelName].eqNoLpf, eqNoHpf: !!MODELS[modelName].eqNoHpf, eqGain: MODELS[modelName].eqGain || 18, eqNoSlope: !!MODELS[modelName].eqNoSlope, eqQ: MODELS[modelName].eqQ || [0.1, 16], eqProbe: (isRcp() && mode === 'real') ? eqProbe : (isRcp() ? 'sim' : 'ok'), proto: MODELS[modelName].proto || 'osc', note: MODELS[modelName].note || '', writeOnly: !!MODELS[modelName].writeOnly, midiCh: midiBase, midiChEditable: MODELS[modelName].midiChEditable !== false, sceneMax: MODELS[modelName].sceneMax, sceneMin: isMidi() ? 1 : (MODELS[modelName].sceneMin || 0), ports: !!MODELS[modelName].ports, sendPort: dgSend, listenPort: dgListen, state, mode, host, appendY: APPEND_Y };
}

// ---------- Simulator meters ----------
const meterState = {};
setInterval(() => {
  if (mode !== 'sim') return;
  const m = {};
  let sum = 0;
  for (const t of TYPES) {
    m[t.key] = [];
    for (let c = 1; c <= t.count; c++) {
      const k = key(t.key, c);
      const ch = state.ch[k];
      let v = meterState[k] ?? Math.random() * 0.5;
      v += (Math.random() - 0.5) * 0.35; v = Math.max(0.05, Math.min(1, v));
      meterState[k] = v;
      const gain = ch.level <= -32768 ? 0 : Math.pow(10, Math.min(ch.level, 1000) / 100 / 20);
      let out = ch.on ? Math.min(1, v * 0.9 * (t.sends ? Math.min(1.4, gain * 1.1) : 0.7 + 0.3 * gain)) : 0;
      if (t.sends && ch.on) sum += out;
      m[t.key].push(Number(out.toFixed(3)));
    }
  }
  broadcast({ t: 'meters', m });
}, 100);

setInterval(() => {
  broadcast({ t: 'status', mode, host, tx, rx, lastRxAgo: lastRx ? Date.now() - lastRx : null });
}, 1000);

// ---------- HTTP + WebSocket ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]); if (p === '/') p = '/index.html';
  const file = path.join(__dirname, 'public', path.normalize(p));
  if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ t: 'init', ...fullInit() }));
  ws.send(JSON.stringify({ t: 'logs', lines: oscLog }));
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
    if (msg.t === 'set') handleSet(msg);
    else if (msg.t === 'mg') {
      const g = Number(msg.g), v = msg.value ? 1 : 0;
      state.mg[g - 1] = v; broadcast({ t: 'mg', g, value: v });
      if (mode === 'real' && (isMidi() || isDigico())) { if (driver) queueMidi(driver.muteGroup(g, v), true); }
      else if (mode === 'real') emit('set', MG_PATH, g, undefined, 'i', v);
    }
    else if (msg.t === 'scene') {
      state.scene = msg.n; broadcast({ t: 'scene', n: msg.n });
      if (mode === 'real') sendScene(msg.n);
    }
    else if (msg.t === 'model') setModel(String(msg.model));
    else if (msg.t === 'eq') setEq(Number(msg.ch), String(msg.k), msg.value);
    else if (msg.t === 'needEq' && mode === 'real' && !(isRcp() && eqProbe === 'unsupported')) requestEq(Number(msg.ch));
    else if (msg.t === 'needSends' && mode === 'real') requestSends(Number(msg.mix));
    else if (msg.t === 'connect') {
      if (msg.model && MODELS[msg.model] && msg.model !== modelName) { modelName = msg.model; TYPES = buildTypes(MODELS[modelName]); MIXES = MODELS[modelName].mix; MUTE_GROUPS = MODELS[modelName].mg; }
      if (msg.sendPort) dgSend = Number(msg.sendPort) | 0 || 8000;
      if (msg.listenPort) dgListen = Number(msg.listenPort) | 0 || 9000;
      if (msg.midiCh) midiBase = Math.max(1, Math.min(16, Number(msg.midiCh) | 0 || 1));
      if (msg.mode === 'real' && msg.host) connectReal(String(msg.host).trim()); else startSim();
    }
  });
  ws.on('close', () => clients.delete(ws));
});

// Scene recall. DM3: /yosc:req/ssrecall_ex "scene_a" <int>.  DM7/DM5: /yosc:req/ssrecallt_ex scene_a "4.00"
function sendScene(n) {
  n = Number(n) | 0;
  if (isMidi() || isDigico()) { if (driver) queueMidi(driver.scene(n), true); if (isMidi()) logOsc('out', `scene ${n}`); return; }
  if (isRcp()) { queueRcp(`ssrecall_ex MIXER:Lib/Scene ${n}`); return; }   // CL/QL: scenes count from 1
  if (!udp || !host) return;
  let buf, text;
  if (MODELS[modelName].scene === 'str') {
    text = n.toFixed(2);
    buf = Buffer.concat([oscString('/yosc:req/ssrecallt_ex'), oscString(',ss'), oscString('scene_a'), oscString(text)]);
  } else {
    text = String(n);
    const i = Buffer.alloc(4); i.writeInt32BE(n);
    buf = Buffer.concat([oscString('/yosc:req/ssrecall_ex'), oscString(',si'), oscString('scene_a'), i]);
  }
  udp.send(buf, OSC_PORT, host); tx++;
  logOsc('out', `/yosc:req/${MODELS[modelName].scene === 'str' ? 'ssrecallt_ex' : 'ssrecall_ex'} scene_a ${text}`);
}

// Start listening; if the port is taken, try the next ones (used by the desktop app).
function start(port = PORT, tries = 10) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      if (e.code === 'EADDRINUSE' && tries > 1) { server.removeListener('error', onError); resolve(start(port + 1, tries - 1)); }
      else reject(e);
    };
    server.once('error', onError);
    server.listen(port, () => { server.removeListener('error', onError); resolve(server.address().port); });
  });
}
function lanAddresses() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  return out;
}
if (require.main === module) {
  start().then((port) => {
    console.log(`OpenMix running at http://localhost:${port}`);
    for (const ip of lanAddresses()) console.log(`  on your network: http://${ip}:${port}`);
    if (process.env.MIXER_IP) { console.log(`Connecting to mixer ${process.env.MIXER_IP} (${isRcp() ? 'TCP ' + RCP_PORT : 'UDP ' + OSC_PORT})`); connectReal(process.env.MIXER_IP); }
    else console.log('Simulator mode. Open the web page and use the Connect button to talk to a real mixer.');
  }).catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
}

module.exports = { oscEncode, oscDecode, start, lanAddresses };
