'use strict';
// QSC TouchMix-16 driver for OpenMix.
// QSC publishes NO API. This follows the community reverse-engineering notes of the Touchmix-Revive project
// (docs/PROTOCOL.md, TouchMix-16 firmware 3.0.9551). Unofficial, TouchMix-16 only, NOT tested on a real mixer,
// and a firmware update may break it. I implemented it myself from the written protocol notes (no code copied).
//
// Wire format (TCP, little-endian): every message = u16 type, u16 subtype, u16 total length, payload.
//   1.3 hello (both ways)   3.4 file chunks (mixer -> us, zlib XML state)   4.2 status {u16 id, f32}
//   5.1 param-set {u32 count, u16 bytes, count * (u16 id, u16 tag, f32 value)}   (both ways)
// The control port is announced over mDNS (_ds2inet._tcp) and changes after a reboot.
// A new client starts with NO access: the mixer silently ignores writes until you allow this client on the mixer.
// Levels inside OpenMix are dB*100 (-32768 = -inf).
const os = require('os');
const dgram = require('dgram');
const zlib = require('zlib');

const DEFAULT_PORT = 42217;
// fader law (measured by the project): dB = 67 * x^0.69 - 55 ; x=0 is -inf ; 0.7512 = 0 dB ; 1 = +12 dB
const xToDb = (x) => 67 * Math.pow(x, 0.69) - 55;
const dbToX = (db) => Math.pow(Math.max(0, (db + 55) / 67), 1 / 0.69);
const encLevel = (lvl) => (Number(lvl) <= -9000 ? 0 : Math.max(0, Math.min(1, Number(dbToX(Math.min(12, lvl / 100)).toFixed(5)))));
const decLevel = (x) => (x <= 0.0005 ? -32768 : Math.round(xToDb(x) * 10) * 10);

const clientName = () => ('OpenMix-' + String(os.hostname()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)) || 'OpenMix';
const CLIENT_SUFFIX = 'MicroX16-AndroidTablet';       // the only suffix seen on the wire (from the official app)

const MODELS = {
  TM16: { proto: 'tm', label: 'QSC TouchMix-16', port: DEFAULT_PORT, eq: true, eqNoHpf: true, eqNoLpf: true, eqNoBypass: false, eqNoShelf: true, eqNoOn: true, eqNoSlope: true, eqNoBank: true, eqQ: [0.4, 4], eqGain: 15, scene: false, sceneMax: 0, sceneMin: 0, colors: undefined,
    inch: 16, stin: 0, fxrtn: 0, mix: 6, grp: 0, mtrx: 0, fx: 0, st: 1, mg: 0, sendTypes: ['InCh'], panTypes: ['InCh'], nameLen: 8,
    get note() { return 'QSC TouchMix-16 (unofficial, reverse-engineered protocol, TouchMix-16 firmware 3.0.9551 only). On the mixer, put it on your Wi-Fi network, then allow the client "' + clientName() + '" with access All under the Wi-Fi device access settings, otherwise the mixer silently ignores changes. Supported: input fader, mute, pan, aux 1-6 sends and send mutes, aux 1-6 and main faders. No names, colours, bus mutes, scenes or mute groups. The control port is found over mDNS (or type IP:port).'; } },
};

// ---- parameter IDs (from the project's confirmed layout) ----
const inBase = (n) => 0x013A + (n - 1) * 76;
const sendBase = (n) => 0x11EB + (n - 1) * 42;
const auxBase = (a) => 0x0688 + (a - 1) * 187;
// EQ: input channels, 4 bands, 5 IDs apart from main block +53 (enable, freq, gain, Q). exp 20..20000 Hz, lin -15..+15 dB, exp 0.4..4 Q.
const eqId = (n, band, p) => inBase(n) + 53 + 5 * (band - 1) + p;                         // p: 0 enable, 1 freq, 2 gain, 3 Q
const eqFEnc = (hz) => Math.max(0, Math.min(1, Math.log(Math.max(20, hz) / 20) / Math.log(1000))), eqFDec = (x) => 20 * Math.pow(1000, x);
const eqGEnc = (db) => Math.max(0, Math.min(1, (db + 15) / 30)), eqGDec = (x) => -15 + 30 * x;
const eqQEnc = (q) => Math.max(0, Math.min(1, Math.log(Math.max(0.4, Math.min(4, q)) / 0.4) / Math.log(10))), eqQDec = (x) => 0.4 * Math.pow(10, x);
const ids = {
  level: (n) => inBase(n), mute: (n) => inBase(n) + 1, pan: (n) => inBase(n) + 3,
  sendLevel: (n, k) => sendBase(n) + 2 * (k - 1), sendMute: (n, k) => sendBase(n) + 2 * (k - 1) + 1,
  auxFader: (a) => auxBase(a), mainFader: () => 0x0000,
};

// ---- framing ----
function msg(type, sub, payload) { const b = Buffer.alloc(6 + payload.length); b.writeUInt16LE(type, 0); b.writeUInt16LE(sub, 2); b.writeUInt16LE(b.length, 4); payload.copy(b, 6); return b; }
function helloMsg(name, suffix) {
  const text = Buffer.from(name + suffix, 'latin1'); const p = Buffer.alloc(12 + text.length);
  p.writeUInt32LE(1, 0); p.writeUInt16LE(3, 4); p.writeUInt16LE(name.length, 6); p.writeUInt16LE(0, 8); p.writeUInt16LE(text.length, 10); text.copy(p, 12);
  return msg(1, 3, p);
}
function paramSet(entries) {                       // entries: [[id, value], ...] (<=16 per message, the mixer can reboot on huge ones)
  const p = Buffer.alloc(6 + 8 * entries.length); p.writeUInt32LE(entries.length, 0); p.writeUInt16LE(8 * entries.length, 4);
  entries.forEach(([id, v], i) => { const o = 6 + 8 * i; p.writeUInt16LE(id, o); p.writeUInt16LE(0, o + 2); p.writeFloatLE(Number(v), o + 4); });
  return msg(5, 1, p);
}

// ---- mDNS: find the control port of the mixer at `ip` ----
function dnsName(labels) { return Buffer.concat([...labels.map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]); }
function mdnsQuery() {
  const h = Buffer.alloc(12); h.writeUInt16BE(1, 4);
  const q = Buffer.concat([dnsName(['_ds2inet', '_tcp', 'local']), Buffer.from([0, 12, 0x80, 0x01])]);   // PTR, class IN with unicast-response bit
  return Buffer.concat([h, q]);
}
function readName(b, o) {                           // returns [name, nextOffset]; handles compression
  const parts = []; let next = -1, guard = 0;
  while (guard++ < 40) {
    const len = b[o]; if (len === undefined) break;
    if (len === 0) { o++; break; }
    if ((len & 0xC0) === 0xC0) { if (next < 0) next = o + 2; o = ((len & 0x3F) << 8) | b[o + 1]; continue; }
    parts.push(b.toString('utf8', o + 1, o + 1 + len)); o += 1 + len;
  }
  return [parts.join('.'), next >= 0 ? next : o];
}
function parseMdns(b) {
  const out = []; try {
    let o = 12; const qd = b.readUInt16BE(4), an = b.readUInt16BE(6) + b.readUInt16BE(8) + b.readUInt16BE(10);
    for (let i = 0; i < qd; i++) { o = readName(b, o)[1] + 4; }
    for (let i = 0; i < an; i++) {
      let name; [name, o] = readName(b, o); const type = b.readUInt16BE(o), rdlen = b.readUInt16BE(o + 8), rd = o + 10; o = rd + rdlen;
      if (type === 33) out.push({ name, type: 'SRV', port: b.readUInt16BE(rd + 4), target: readName(b, rd + 6)[0] });
      else if (type === 1) out.push({ name, type: 'A', addr: [...b.subarray(rd, rd + 4)].join('.') });
    }
  } catch (e) { /* ignore broken packets */ }
  return out;
}
function discoverPort(ip, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let done = false; const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = (p) => { if (done) return; done = true; clearTimeout(t); try { s.close(); } catch (e) {} resolve(p); };
    const t = setTimeout(() => finish(null), timeoutMs);
    s.on('error', () => finish(null));
    s.on('message', (buf, r) => {
      const recs = parseMdns(buf); const srv = recs.find((x) => x.type === 'SRV' && /_ds2inet\._tcp/i.test(x.name));
      if (!srv) return;
      const a = recs.find((x) => x.type === 'A' && x.name.toLowerCase() === srv.target.toLowerCase());
      if (r.address === ip || (a && a.addr === ip)) finish(srv.port);
    });
    s.bind(0, () => { try { s.send(mdnsQuery(), 5353, '224.0.0.251'); setTimeout(() => { try { s.send(mdnsQuery(), 5353, '224.0.0.251'); } catch (e) {} }, 800); } catch (e) { finish(null); } });
  });
}

// ---- driver ----
function createDriver(m, typeList) {
  const nIn = m.inch, nAux = m.mix;
  const rev = new Map();                            // id -> descriptor
  for (let n = 1; n <= nIn; n++) {
    rev.set(ids.level(n), { type: 'InCh', ch: n, param: 'level' });
    rev.set(ids.mute(n), { type: 'InCh', ch: n, param: 'on' });
    rev.set(ids.pan(n), { type: 'InCh', ch: n, param: 'pan' });
    for (let k = 1; k <= nAux; k++) {
      rev.set(ids.sendLevel(n, k), { type: 'InCh', ch: n, param: 'sendLevel', mix: k });
      rev.set(ids.sendMute(n, k), { type: 'InCh', ch: n, param: 'sendOn', mix: k });
    }
  }
  const eqRev = new Map();                          // id -> { ch, band, p }
  for (let n = 1; n <= nIn; n++) for (let b = 1; b <= 4; b++) for (let p = 0; p < 4; p++) eqRev.set(eqId(n, b, p), { ch: n, band: b, p });
  const eqEvent = (d, x) => (d.p === 0 ? { eq: true, ch: d.ch, k: `b${d.band}.bypass`, value: x >= 0.5 ? 0 : 1 }
    : d.p === 1 ? { eq: true, ch: d.ch, k: `b${d.band}.freq`, value: Math.round(eqFDec(x) * 10) }
    : d.p === 2 ? { eq: true, ch: d.ch, k: `b${d.band}.gain`, value: Math.round(eqGDec(x) * 100) }
    : { eq: true, ch: d.ch, k: `b${d.band}.q`, value: Math.round(eqQDec(x) * 1000) });
  for (let a = 1; a <= nAux; a++) rev.set(ids.auxFader(a), { type: 'Mix', ch: a, param: 'level' });
  rev.set(ids.mainFader(), { type: 'St', ch: 1, param: 'level' });
  const idOf = (type, ch, param, mix) => {
    if (type === 'InCh' && ch >= 1 && ch <= nIn) {
      if (param === 'level') return ids.level(ch); if (param === 'on') return ids.mute(ch); if (param === 'pan') return ids.pan(ch);
      if (mix >= 1 && mix <= nAux) { if (param === 'sendLevel') return ids.sendLevel(ch, mix); if (param === 'sendOn') return ids.sendMute(ch, mix); }
    } else if (type === 'Mix' && param === 'level' && ch >= 1 && ch <= nAux) return ids.auxFader(ch);
    else if (type === 'St' && param === 'level' && ch === 1) return ids.mainFader();
    return null;
  };
  // normalized wire value -> app value
  const fromWire = (d, x) => {
    if (d.param === 'level' || d.param === 'sendLevel') return decLevel(x);
    if (d.param === 'on') return x >= 0.5 ? 0 : 1;               // wire is "mute"
    if (d.param === 'sendOn') return x >= 0.5 ? 0 : 1;           // wire is "aux mute"
    if (d.param === 'pan') return Math.max(-63, Math.min(63, Math.round((x * 2 - 1) * 63))) || 0;
    return null;
  };
  // best-effort read of the initial state from the config XML (value attribute names are NOT confirmed)
  const fromEng = (d, v) => {
    if (d.param === 'level' || d.param === 'sendLevel') return v < -54.5 ? -32768 : (v >= -56 && v <= 13 ? Math.round(v * 10) * 10 : null);
    if (d.param === 'on' || d.param === 'sendOn') return v === 0 || v === 1 ? (v ? 0 : 1) : null;
    if (d.param === 'pan') return v >= -100 && v <= 100 ? Math.round(v * 0.63) : null;
    return null;
  };
  return {
    keepalive: null, writeOnly: false, initGets: () => [], get: () => [],
    set(type, ch, param, mix, value) {
      const id = idOf(type, ch, param, mix); if (id === null) return [];
      let x;
      if (param === 'level' || param === 'sendLevel') x = encLevel(value);
      else if (param === 'on' || param === 'sendOn') x = Number(value) ? 0 : 1;               // app "on" = not muted
      else if (param === 'pan') x = Number(((Math.max(-63, Math.min(63, Number(value))) + 63) / 126).toFixed(4));
      else return [];
      return [paramSet([[id, x]])];
    },
    eqGet: () => [],                                 // state arrives with the mixer's config and live updates
    eqSet(ch, k, value) {
      if (!(ch >= 1 && ch <= nIn)) return []; const v = Number(value), r = /^b([1-4])\.(freq|gain|q|bypass)$/.exec(k); if (!r) return [];
      const b = Number(r[1]);
      if (r[2] === 'bypass') return [paramSet([[eqId(ch, b, 0), v ? 0 : 1]])];
      if (r[2] === 'freq') return [paramSet([[eqId(ch, b, 1), Number(eqFEnc(v / 10).toFixed(5))]])];
      if (r[2] === 'gain') return [paramSet([[eqId(ch, b, 2), Number(eqGEnc(v / 100).toFixed(5))]])];
      return [paramSet([[eqId(ch, b, 3), Number(eqQEnc(v / 1000).toFixed(5))]])];
    },
    muteGroup: () => [], muteGroupGet: () => [], scene: () => [],
    parser(onEvent, write, log) {
      let buf = Buffer.alloc(0), gotHello = false, fname = '', chunks = [];
      const say = (t) => { if (log) log(t); };
      const handleConfig = (xml) => {
        const vals = new Map(); const re = /<[^<>]*?\bIndex="(\d+)"[^<>]*>/g; let mt;
        while ((mt = re.exec(xml))) {
          const tag = mt[0], v = /\b(?:Value|Val|value)="(-?[0-9.eE+-]+)"/.exec(tag);
          if (v) vals.set(Number(mt[1]), Number(v[1]));
        }
        let n = 0;
        for (const [id, v] of vals) { const d = rev.get(id); if (!d) continue; const a = fromEng(d, v); if (a !== null) { onEvent({ ...d, value: a }); n++; } }
        say(n ? `config: loaded ${n} values` : 'config received, but its values could not be read: starting with unknown state');
      };
      const onFile = (p) => {
        const off = p.readUInt32LE(0), len = p.readUInt16LE(4), data = p.subarray(6, 6 + len);
        if (off === 0xFFFFFFFF) { fname = data.toString('latin1'); chunks = []; }
        else if (off === 0xFFFFFFFE) {
          if (/config\.xml\.dscomp$/.test(fname)) {
            try { const parts = chunks.sort((a, b) => a[0] - b[0]).map((c) => c[1]); handleConfig(zlib.inflateSync(Buffer.concat(parts)).toString('latin1')); }
            catch (e) { say('config could not be decoded: ' + e.message); }
          }
          chunks = [];
        } else if (/config\.xml\.dscomp$/.test(fname)) chunks.push([off, Buffer.from(data)]);
      };
      return function feed(d) {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 6) {
          const type = buf.readUInt16LE(0), sub = buf.readUInt16LE(2), len = buf.readUInt16LE(4);
          if (len < 6) { buf = Buffer.alloc(0); return; }
          if (buf.length < len) return;
          const p = buf.subarray(6, len); buf = buf.subarray(len);
          try {
            if (type === 1 && sub === 3) { if (!gotHello) { gotHello = true; write(helloMsg(clientName(), CLIENT_SUFFIX)); say('mixer hello received, sent ours as ' + clientName()); } }
            else if (type === 3 && sub === 4) onFile(p);
            else if (type === 4 && sub === 2 && p.length >= 6) { const id = p.readUInt16LE(0), dsc = rev.get(id), ed = eqRev.get(id); if (dsc) onEvent({ ...dsc, value: fromWire(dsc, p.readFloatLE(2)) }); else if (ed) onEvent(eqEvent(ed, p.readFloatLE(2))); }
            else if (type === 5 && sub === 1 && p.length >= 6) {
              const count = p.readUInt32LE(0);
              for (let i = 0; i < count && 6 + 8 * i + 8 <= p.length; i++) { const o = 6 + 8 * i, id = p.readUInt16LE(o), dsc = rev.get(id), ed = eqRev.get(id); if (dsc) onEvent({ ...dsc, value: fromWire(dsc, p.readFloatLE(o + 4)) }); else if (ed) onEvent(eqEvent(ed, p.readFloatLE(o + 4))); }
            }
          } catch (e) { /* skip malformed message */ }
        }
      };
    },
  };
}
module.exports = { MODELS, createDriver, discoverPort, parseMdns, mdnsQuery, paramSet, helloMsg, clientName, xToDb, dbToX, DEFAULT_PORT, ids };
