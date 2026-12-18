'use strict';
// Allen & Heath drivers for OpenMix: MIDI bytes over TCP (port 51325).
//   SQ, CQ        : NRPN, 14-bit values           (SQ MIDI Protocol Issue 5, CQ MIDI Protocol V1.2)
//   Qu            : NRPN 7-bit + note mute + name SysEx (Qu MIDI Protocol V1.9)
//   dLive/Avantis : NRPN 7-bit, note mute, SysEx for names/colours/sends (dLive V1.9, Avantis V2)
//   GLD           : like dLive but write-only (no get/reply) (GLD MIDI and TCPIP Protocol V1.4)
// Everything here was written from the manufacturer PDFs and tested ONLY against fake consoles.
// Levels inside OpenMix are dB*100 (-32768 = -inf), same as the Yamaha side.

const HDR_AH = [0x00, 0x00, 0x1A, 0x50, 0x10, 0x01, 0x00];   // after F0
const HDR_QU = [0x00, 0x00, 0x1A, 0x50, 0x11, 0x01, 0x00];
const COLORS = ['Off', 'Red', 'Green', 'Yellow', 'Blue', 'Purple', 'SkyBlue', 'White'];
const PORT = 51325;

// ---- level tapers ----
function interp(pts, x) {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); }
  return pts[pts.length - 1][1];
}
const flip = (pts) => pts.map(([a, b]) => [b, a]);
// SQ / CQ "audio taper": dB -> 14-bit value (VC*128+VF). The console must be set to audio taper.
const T_SQ = [[-90, 0], [-60, 768], [-50, 1024], [-40, 1984], [-30, 3968], [-20, 5952], [-10, 7936], [-5, 10048], [0, 12544], [5, 14784], [10, 16320]];
const T_SQ_INV = flip(T_SQ);
// Qu 7-bit table
const T_QU = [[-90, 0], [-45, 12], [-40, 16], [-35, 23], [-30, 31], [-25, 39], [-20, 47], [-15, 54], [-10, 63], [-5, 79], [0, 98], [5, 114], [10, 127]];
const T_QU_INV = flip(T_QU);
const encTbl = (t, lvl) => (lvl <= -9000 ? 0 : Math.round(interp(t, lvl / 100)));
const decTbl = (ti, v) => (v <= 0 ? -32768 : Math.round(interp(ti, v) * 10) * 10);
// dLive / Avantis / GLD: LV = (dB + 54) / 64 * 127
const encLin = (lvl) => (lvl <= -5400 ? 0 : Math.max(0, Math.min(127, Math.round((lvl / 100 + 54) / 64 * 127))));
const decLin = (v) => (v <= 0 ? -32768 : Math.round((v / 127 * 64 - 54) * 10) * 10);
const panEnc14 = (p) => (p === 0 ? 8191 : Math.round((Math.max(-63, Math.min(63, p)) + 63) / 126 * 16383));
const panDec14 = (v) => Math.max(-63, Math.min(63, Math.round(v / 16383 * 126 - 63))) || 0;
const panEnc7 = (p) => Math.round((Math.max(-63, Math.min(63, p)) + 63) / 126 * 74);
const panDec7 = (v) => Math.max(-63, Math.min(63, Math.round(v / 74 * 126 - 63))) || 0;

// ---- byte builders ----
const B = (a) => Buffer.from(a);
const nrpn14 = (n, mb, lb, vc, vf) => B([0xB0 | n, 0x63, mb, 0xB0 | n, 0x62, lb, 0xB0 | n, 0x06, vc, 0xB0 | n, 0x26, vf]);
const nrpnGet = (n, mb, lb) => B([0xB0 | n, 0x63, mb, 0xB0 | n, 0x62, lb, 0xB0 | n, 0x60, 0x7F]);
const nrpn7 = (n, msb, lsb, v) => B([0xB0 | n, 0x63, msb, 0xB0 | n, 0x62, lsb, 0xB0 | n, 0x06, v]);
const nrpnQu = (n, ch, lsb, va, vx) => B([0xB0 | n, 0x63, ch, 0xB0 | n, 0x62, lsb, 0xB0 | n, 0x06, va, 0xB0 | n, 0x26, vx]);
const noteMsg = (n, ch, vel) => B([0x90 | n, ch, vel, 0x90 | n, ch, 0x00]);
const sysex = (hdr, bytes) => B([0xF0, ...hdr, ...bytes, 0xF7]);
const asciiBytes = (s, max) => [...String(s).replace(/[^\x20-\x7E]/g, '?').slice(0, max)].map((c) => c.charCodeAt(0));
const startsWith = (buf, arr) => arr.every((v, i) => buf[i] === v);

// ---- MIDI stream parser (running status, NRPN assembly, notes, SysEx) ----
// fire: '26' = NRPN event after the 0x26 data byte (14-bit / Qu), '06' = after the 0x06 byte (7-bit)
function makeParser(fire, onNrpn, onNote, onSysex) {
  let status = 0, data = [], sys = null; const nr = {};
  return function feed(buf) {
    for (const b of buf) {
      if (b >= 0xF8) continue;
      if (sys) {
        if (b === 0xF7) { onSysex(Buffer.from(sys)); sys = null; continue; }
        if (b & 0x80) sys = null; else { sys.push(b); continue; }
      }
      if (b === 0xF0) { sys = []; status = 0; continue; }
      if (b & 0x80) { status = b; data = []; continue; }
      if (!status) continue;
      data.push(b);
      const type = status & 0xF0, ch = status & 0x0F;
      if (data.length < ((type === 0xC0 || type === 0xD0) ? 1 : 2)) continue;
      const d = data; data = [];
      if (type === 0xB0) {
        const s = nr[ch] || (nr[ch] = {});
        if (d[0] === 0x63) { s.msb = d[1]; s.vc = undefined; }
        else if (d[0] === 0x62) s.lsb = d[1];
        else if (d[0] === 0x06) { s.vc = d[1]; if (fire === '06' && s.msb !== undefined && s.lsb !== undefined) onNrpn(ch, s.msb, s.lsb, s.vc, undefined); }
        else if (d[0] === 0x26 && fire === '26' && s.msb !== undefined && s.lsb !== undefined && s.vc !== undefined) onNrpn(ch, s.msb, s.lsb, s.vc, d[1]);
      } else if (type === 0x90) onNote(ch, d[0], d[1]);
    }
  };
}

// ---- dLive parametric EQ (NRPN 1A-29 per band: type, freq, width, gain; HPF 30/31). Raw units as the OpenMix EQ editor: freq Hz*10, gain dB*100, q Q*1000.
const DL_WIDTH = [1.5, 1.4, 1.3, 1.2, 1.1, 1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 2 / 3, 0.6, 0.55, 0.5, 0.45, 0.4, 1 / 3, 0.3, 0.25, 0.2, 1 / 6, 0.13, 1 / 9];
const widthToQ = (bw) => Math.sqrt(Math.pow(2, bw)) / (Math.pow(2, bw) - 1);
const DL_Q = DL_WIDTH.map(widthToQ);                                      // Q of each width step (0.67 .. 12.9)
const dlFreqEnc = (hz, den) => Math.max(0, Math.min(127, Math.floor(127 * ((4608 * Math.log2(Math.max(20, hz) / 4)) - 10699) / den + 0.01)));
const dlFreqDec = (v, den) => 4 * Math.pow(2, ((v + 0.5) / 127 * den + 10699) / 4608);
const dlQEnc = (q) => { let b = 0; DL_Q.forEach((x, i) => { if (Math.abs(x - q) < Math.abs(DL_Q[b] - q)) b = i; }); return b; };

// =========================================================================================
// SQ and CQ
// =========================================================================================
const SQ_ADDR = {
  level(t, c) { return { InCh: [0x40, c - 1], Grp: [0x40, 0x30 + c - 1], FxRtnCh: [0x40, 0x3C + c - 1], St: [0x4F, 0x00], Mix: [0x4F, c], Mtrx: [0x4F, 0x10 + c] }[t]; },
  mute(t, c) { return { InCh: c - 1, Grp: 0x30 + c - 1, FxRtnCh: 0x3C + c - 1, St: 0x44, Mix: 0x44 + c, Mtrx: 0x54 + c }[t]; },
  assign: true, mgBase: 0x04,
};
const CQ_ADDR = {
  level(t, c) { return { InCh: [0x40, c - 1], StInCh: [0x40, 0x18 + 2 * (c - 1)], St: [0x4F, 0x00], Mix: [0x4F, c] }[t]; },
  mute(t, c) { return { InCh: c - 1, StInCh: 0x18 + 2 * (c - 1), St: 0x44, Mix: 0x44 + c }[t]; },
  assign: false, mgBase: 0x04,
};
function nrpn14Driver(m, N) {
  const A = m.family === 'cq' ? CQ_ADDR : SQ_ADDR;
  const rev = new Map();                                             // "mb:lb" -> descriptor
  const sendL = (n, mix) => 68 + 12 * (n - 1) + (mix - 1);
  const defs = [];                                                   // all addresses, built once
  for (const t of m.typeList) {
    for (let c = 1; c <= t.count; c++) {
      const lv = A.level(t.key, c), mu = A.mute(t.key, c);
      if (lv) { rev.set(`${lv[0]}:${lv[1]}`, { type: t.key, ch: c, param: 'level' }); }
      if (mu !== undefined) rev.set(`0:${mu}`, { type: t.key, ch: c, param: 'on' });
      if (t.pan && lv && lv[0] === 0x40) rev.set(`${0x50}:${lv[1]}`, { type: t.key, ch: c, param: 'pan' });
      if (t.sends && t.key === 'InCh') for (let x = 1; x <= m.mix; x++) {
        const L = sendL(c, x);
        rev.set(`${0x40 + (L >> 7)}:${L & 0x7F}`, { type: t.key, ch: c, param: 'sendLevel', mix: x });
        if (A.assign) rev.set(`${0x60 + (L >> 7)}:${L & 0x7F}`, { type: t.key, ch: c, param: 'sendOn', mix: x });
      }
    }
  }
  const find = (type, ch, param, mix) => {
    const t = m.typeList.find((x) => x.key === type); if (!t || ch < 1 || ch > t.count) return null;
    const lv = A.level(type, ch), mu = A.mute(type, ch);
    switch (param) {
      case 'level': return lv ? [lv[0], lv[1]] : null;
      case 'on': return mu !== undefined ? [0x00, mu] : null;
      case 'pan': return t.pan && lv && lv[0] === 0x40 ? [0x50, lv[1]] : null;
      case 'sendLevel': case 'sendOn': {
        if (!(t.sends && type === 'InCh') || mix < 1 || mix > m.mix || (param === 'sendOn' && !A.assign)) return null;
        const L = sendL(ch, mix); return [(param === 'sendOn' ? 0x60 : 0x40) + (L >> 7), L & 0x7F];
      }
    }
    return null;
  };
  return {
    keepalive: m.keepalive ? B([0xFE]) : null, writeOnly: false,
    initGets: () => [],
    get(type, ch, param, mix) { const a = find(type, ch, param, mix); return a ? [nrpnGet(N, a[0], a[1])] : []; },
    set(type, ch, param, mix, value) {
      const a = find(type, ch, param, mix); if (!a) return [];
      if (param === 'level' || param === 'sendLevel') { const v = encTbl(T_SQ, Number(value)); return [nrpn14(N, a[0], a[1], v >> 7, v & 0x7F)]; }
      if (param === 'pan') { const v = panEnc14(Number(value)); return [nrpn14(N, a[0], a[1], v >> 7, v & 0x7F)]; }
      if (param === 'on') return [nrpn14(N, 0, a[1], 0, Number(value) ? 0 : 1)];
      if (param === 'sendOn') return [nrpn14(N, a[0], a[1], 0, Number(value) ? 1 : 0)];
      return [];
    },
    muteGroup: (g, on) => (g >= 1 && g <= m.mg ? [nrpn14(N, A.mgBase, g - 1, 0, on ? 1 : 0)] : []),
    muteGroupGet: (g) => (g >= 1 && g <= m.mg ? [nrpnGet(N, A.mgBase, g - 1)] : []),
    scene: () => [],
    parser(onEvent) {
      return makeParser('26', (ch, mb, lb, vc, vf) => {
        if (ch !== N) return;
        if (mb === A.mgBase) { if (lb < m.mg) onEvent({ mg: lb + 1, value: vf ? 1 : 0 }); return; }
        const d = rev.get(`${mb}:${lb}`); if (!d) return;
        const v14 = vc * 128 + vf;
        if (d.param === 'on') onEvent({ ...d, value: vf ? 0 : 1 });
        else if (d.param === 'sendOn') onEvent({ ...d, value: vf ? 1 : 0 });
        else if (d.param === 'pan') onEvent({ ...d, value: panDec14(v14) });
        else onEvent({ ...d, value: decTbl(T_SQ_INV, v14) });
      }, () => {}, () => {});
    },
  };
}

// =========================================================================================
// Qu
// =========================================================================================
const QU_CH = {
  InCh: (c) => 0x20 + c - 1, StInCh: (c) => 0x40 + c - 1, FxRtnCh: (c) => 0x08 + c - 1,
  Mix: (c) => 0x60 + c - 1, St: () => 0x67, Grp: (c) => 0x68 + c - 1, Mtrx: (c) => 0x6C + c - 1,
};
function quDriver(m, N) {
  const byCh = new Map();
  for (const t of m.typeList) for (let c = 1; c <= t.count; c++) byCh.set(QU_CH[t.key](c), { type: t.key, ch: c });
  const code = (type, ch) => { const t = m.typeList.find((x) => x.key === type); return t && ch >= 1 && ch <= t.count ? QU_CH[type](ch) : null; };
  const canSend = (type) => !!(m.typeList.find((x) => x.key === type) || {}).sends;
  return {
    keepalive: B([0xFE]), writeOnly: false,
    initGets() {
      return [sysex(HDR_QU, [0x7F, 0x10, 0x01])];                           // "send me everything" state dump request
    },
    get(type, ch, param) { const c = code(type, ch); return c !== null && param === 'name' ? [sysex(HDR_QU, [N, 0x01, c])] : []; },
    set(type, ch, param, mix, value) {
      const c = code(type, ch); if (c === null) return [];
      switch (param) {
        case 'level': return [nrpnQu(N, c, 0x17, encTbl(T_QU, Number(value)), 0x07)];
        case 'on': return [noteMsg(N, c, Number(value) ? 0x3F : 0x7F)];
        case 'pan': return m.typeList.find((x) => x.key === type).pan ? [nrpnQu(N, c, 0x16, panEnc7(Number(value)), 0x07)] : [];
        case 'sendLevel': return canSend(type) && mix >= 1 && mix <= m.mix ? [nrpnQu(N, c, 0x20, encTbl(T_QU, Number(value)), mix - 1)] : [];
        case 'sendOn': return canSend(type) && mix >= 1 && mix <= m.mix ? [nrpnQu(N, c, 0x55, Number(value) ? 1 : 0, mix - 1)] : [];
        case 'name': return [sysex(HDR_QU, [N, 0x03, c, ...asciiBytes(value, m.nameLen)])];
      }
      return [];
    },
    muteGroup: (g, on) => (g >= 1 && g <= m.mg ? [noteMsg(N, 0x50 + g - 1, on ? 0x7F : 0x3F)] : []),
    muteGroupGet: () => [],
    scene: () => [],
    parser(onEvent) {
      return makeParser('26', (chn, ch, lsb, va, vx) => {
        if (chn !== N) return;
        const d = byCh.get(ch); if (!d) return;
        if (lsb === 0x17 && vx === 0x07) onEvent({ ...d, param: 'level', value: decTbl(T_QU_INV, va) });
        else if (lsb === 0x16 && vx === 0x07) onEvent({ ...d, param: 'pan', value: panDec7(va) });
        else if (lsb === 0x20 && vx < m.mix) onEvent({ ...d, param: 'sendLevel', mix: vx + 1, value: decTbl(T_QU_INV, va) });
        else if (lsb === 0x55 && vx < m.mix) onEvent({ ...d, param: 'sendOn', mix: vx + 1, value: va ? 1 : 0 });
      }, (chn, note, vel) => {
        if (chn !== N || vel === 0) return;
        if (note >= 0x50 && note < 0x50 + m.mg) { onEvent({ mg: note - 0x50 + 1, value: vel >= 0x40 ? 1 : 0 }); return; }
        const d = byCh.get(note); if (d) onEvent({ ...d, param: 'on', value: vel >= 0x40 ? 0 : 1 });
      }, (body) => {
        if (!startsWith(body, HDR_QU) || body.length < HDR_QU.length + 4) return;
        const r = body.subarray(HDR_QU.length);
        if ((r[0] & 0x0F) === N && r[1] === 0x02) {
          const d = byCh.get(r[2]); if (d) onEvent({ ...d, param: 'name', value: Buffer.from(r.subarray(3)).toString('latin1').replace(/\0/g, '').trim() });
        }
      });
    },
  };
}

// =========================================================================================
// dLive, Avantis, GLD
// =========================================================================================
function levelDriver(m, N) {
  const L = m.layout;                     // type -> { off, base }
  const strip = (type, ch) => {
    const t = m.typeList.find((x) => x.key === type), l = L[type];
    if (!t || !l || ch < 1 || ch > t.count) return null;
    const n = N + l.off; if (n > 15) return null;
    return { n, c: l.base + ch - 1 };
  };
  const rev = new Map();
  for (const t of m.typeList) for (let c = 1; c <= t.count; c++) { const s = strip(t.key, c); if (s) rev.set(`${s.n}:${s.c}`, { type: t.key, ch: c }); }
  const mgStrip = (g) => (g >= 1 && g <= m.mg ? { n: N + m.mgLayout.off, c: m.mgLayout.base + g - 1 } : null);
  const sendDest = (mix) => { const s = strip('Mix', mix); return s ? { sn: s.n, sc: s.c } : null; };
  const ro = m.writeOnly;
  const sysexSends = m.family !== 'gld';
  const canSend = (type) => !!(m.typeList.find((x) => x.key === type) || {}).sends;
  return {
    keepalive: null, writeOnly: ro,
    initGets: () => [],
    get(type, ch, param, mix) {
      const s = strip(type, ch); if (!s || ro) return [];
      switch (param) {
        case 'level': return [sysex(HDR_AH, [s.n, 0x05, 0x0B, 0x17, s.c])];
        case 'on': return [sysex(HDR_AH, [s.n, 0x05, 0x09, s.c])];
        case 'name': return [sysex(HDR_AH, [s.n, 0x01, s.c])];
        case 'color': return [sysex(HDR_AH, [s.n, 0x04, s.c])];
        case 'sendLevel': case 'sendOn': {
          const d = sendDest(mix); if (!d || !canSend(type) || !sysexSends || (param === 'sendOn' && m.noSendOn)) return [];
          return [sysex(HDR_AH, [s.n, 0x05, 0x0F, param === 'sendLevel' ? 0x0D : 0x0E, s.c, d.sn, d.sc])];
        }
      }
      return [];
    },
    set(type, ch, param, mix, value) {
      const s = strip(type, ch); if (!s) return [];
      switch (param) {
        case 'level': return [nrpn7(s.n, s.c, 0x17, encLin(Number(value)))];
        case 'on': return [noteMsg(s.n, s.c, Number(value) ? 0x3F : 0x7F)];
        case 'name': return m.sysexNames ? [sysex(HDR_AH, [s.n, 0x03, s.c, ...asciiBytes(value, m.nameLen)])] : [];
        case 'color': { const i = COLORS.indexOf(String(value)); return m.sysexNames && i >= 0 ? [sysex(HDR_AH, [s.n, 0x06, s.c, i])] : []; }
        case 'sendLevel': case 'sendOn': {
          const d = sendDest(mix); if (!d || !canSend(type)) return [];
          if (m.family === 'gld') return param === 'sendLevel' ? [nrpn7(s.n, s.c, 0x20 + mix - 1, encLin(Number(value)))] : [];
          if (param === 'sendOn' && m.noSendOn) return [];
          return [sysex(HDR_AH, [s.n, param === 'sendLevel' ? 0x0D : 0x0E, s.c, d.sn, d.sc, param === 'sendLevel' ? encLin(Number(value)) : (Number(value) ? 0x7F : 0x3F)])];
        }
      }
      return [];
    },
    // EQ (dLive input channels only; the dLive protocol has no EQ on/off, shelf/bypass or low-pass)
    eqGet(ch) {
      const s = strip('InCh', ch); if (!s || ro || m.family !== 'dlive') return [];
      const out = [];
      for (let b = 0; b < 4; b++) for (const o of [1, 2, 3]) out.push(sysex(HDR_AH, [s.n, 0x05, 0x0B, 0x1A + b * 4 + o, s.c]));
      out.push(sysex(HDR_AH, [s.n, 0x05, 0x0B, 0x30, s.c]), sysex(HDR_AH, [s.n, 0x05, 0x0B, 0x31, s.c]));
      return out;
    },
    eqSet(ch, k, value) {
      const s = strip('InCh', ch); if (!s || m.family !== 'dlive') return []; const v = Number(value); let r;
      if (k === 'hpf.on') return [nrpn7(s.n, s.c, 0x31, v ? 0x7F : 0x3F)];
      if (k === 'hpf.freq') return [nrpn7(s.n, s.c, 0x30, dlFreqEnc(v / 10, 41314))];
      if ((r = /^b([1-4])\.(freq|gain|q)$/.exec(k))) {
        const base = 0x1A + (Number(r[1]) - 1) * 4;
        if (r[2] === 'freq') return [nrpn7(s.n, s.c, base + 1, dlFreqEnc(v / 10, 45922))];
        if (r[2] === 'q') return [nrpn7(s.n, s.c, base + 2, dlQEnc(v / 1000))];
        return [nrpn7(s.n, s.c, base + 3, Math.max(0, Math.min(126, Math.round((Math.max(-15, Math.min(15, v / 100)) + 15) * 126 / 30))))];
      }
      return [];
    },
    muteGroup(g, on) { const s = mgStrip(g); return s ? [noteMsg(s.n, s.c, on ? 0x7F : 0x3F)] : []; },
    muteGroupGet(g) { const s = mgStrip(g); return s && !ro ? [sysex(HDR_AH, [s.n, 0x05, 0x09, s.c])] : []; },
    scene(n) {
      if (!m.sceneMax) return [];
      const s = Math.max(0, (Number(n) | 0) - 1);
      return [B([0xB0 | N, 0x00, s >> 7, 0xC0 | N, s & 0x7F])];
    },
    parser(onEvent) {
      const mgOf = new Map(); for (let g = 1; g <= m.mg; g++) { const s = mgStrip(g); mgOf.set(`${s.n}:${s.c}`, g); }
      return makeParser('06', (chn, ch, lsb, v) => {
        const d = rev.get(`${chn}:${ch}`);
        if (d && lsb === 0x17) onEvent({ ...d, param: 'level', value: decLin(v) });
        else if (d && d.type === 'InCh' && m.family === 'dlive') {
          const ev = (k, value) => onEvent({ eq: true, ch: d.ch, k, value });
          if (lsb === 0x31) ev('hpf.on', v >= 0x40 ? 1 : 0);
          else if (lsb === 0x30) ev('hpf.freq', Math.round(dlFreqDec(v, 41314) * 10));
          else if (lsb >= 0x1A && lsb <= 0x29) {
            const b = Math.floor((lsb - 0x1A) / 4) + 1, o = (lsb - 0x1A) % 4;
            if (o === 1) ev(`b${b}.freq`, Math.round(dlFreqDec(v, 45922) * 10));
            else if (o === 2) ev(`b${b}.q`, Math.round(DL_Q[Math.min(24, v)] * 1000));
            else if (o === 3) ev(`b${b}.gain`, Math.round((v * 30 / 126 - 15) * 100));
          }
        }
      }, (chn, note, vel) => {
        if (vel === 0) return;
        const key = `${chn}:${note}`;
        if (mgOf.has(key)) { onEvent({ mg: mgOf.get(key), value: vel >= 0x40 ? 1 : 0 }); return; }
        const d = rev.get(key); if (d) onEvent({ ...d, param: 'on', value: vel >= 0x40 ? 0 : 1 });
      }, (body) => {
        if (!startsWith(body, HDR_AH) || body.length < HDR_AH.length + 3) return;
        const r = body.subarray(HDR_AH.length), n = r[0] & 0x0F, cmd = r[1];
        const d = rev.get(`${n}:${r[2]}`); if (!d) return;
        if (cmd === 0x02) onEvent({ ...d, param: 'name', value: Buffer.from(r.subarray(3)).toString('latin1').replace(/\0/g, '').trim() });
        else if (cmd === 0x05 && r.length > 3 && COLORS[r[3]]) onEvent({ ...d, param: 'color', value: COLORS[r[3]] });
        else if ((cmd === 0x0D || cmd === 0x0E) && r.length >= 6) {
          const dst = rev.get(`${r[3]}:${r[4]}`); if (!dst || dst.type !== 'Mix') return;
          if (cmd === 0x0D) onEvent({ ...d, param: 'sendLevel', mix: dst.ch, value: decLin(r[5]) });
          else onEvent({ ...d, param: 'sendOn', mix: dst.ch, value: r[5] >= 0x40 ? 1 : 0 });
        }
      });
    },
  };
}

// =========================================================================================
// Models
// =========================================================================================
const AH_BASE = { proto: 'midi', port: PORT, eq: false, colors: COLORS, scene: 'midi', sceneMax: 0, fx: 0, stin: 0, fxrtn: 0, grp: 0, mtrx: 0, mg: 0, st: 1,
  sendTypes: ['InCh'], panTypes: [], nameLen: 8, sysexNames: false, midiChEditable: true, keepalive: false };
const DL_LAYOUT = { InCh: { off: 0, base: 0x00 }, Grp: { off: 1, base: 0x00 }, Mix: { off: 2, base: 0x00 }, Mtrx: { off: 3, base: 0x00 }, FxRtnCh: { off: 4, base: 0x20 }, St: { off: 4, base: 0x30 } };
const MODELS = {
  SQ: { ...AH_BASE, family: 'sq', label: 'Allen & Heath SQ-5 / SQ-6 / SQ-7', inch: 48, fxrtn: 8, grp: 12, mix: 12, mtrx: 3, mg: 8,
    panTypes: ['InCh', 'FxRtnCh'], note: 'SQ: set Utility > General > MIDI to a MIDI channel (same number here), and set the fader law to Audio Taper. The SQ has no name/colour protocol, so names and colours stay in OpenMix only.' },
  CQ: { ...AH_BASE, family: 'cq', label: 'Allen & Heath CQ-12T / CQ-18T / CQ-20B', inch: 16, stin: 4, mix: 6, mg: 4, midiChEditable: false, keepalive: true,
    panTypes: ['InCh', 'StInCh'], noSendOn: true, note: 'CQ: MIDI channel is fixed to 1; the CQ allows only ONE network MIDI connection at a time. ST IN = ST1, ST2, USB, BT. No name/colour protocol, so names and colours stay in OpenMix only. CQ-12T has fewer inputs; extra strips do nothing.' },
  QU16: { ...AH_BASE, family: 'qu', label: 'Allen & Heath Qu-16', inch: 16, stin: 3, fxrtn: 4, grp: 4, mix: 7, mtrx: 2, mg: 4, nameLen: 6, keepalive: true, panTypes: ['InCh', 'StInCh', 'FxRtnCh'], sendTypes: ['InCh', 'StInCh', 'FxRtnCh'], sysexNames: false,
    note: 'Qu: MIDI channel must match the console (Setup > Control > MIDI). Only ONE network MIDI connection is allowed. Mix 5-7 are the stereo pairs 5/6, 7/8, 9/10. Colours are not available in the Qu protocol. Scenes are not supported.' },
  QU24: { ...AH_BASE, family: 'qu', label: 'Allen & Heath Qu-24', inch: 24, stin: 3, fxrtn: 4, grp: 4, mix: 7, mtrx: 2, mg: 4, nameLen: 6, keepalive: true, panTypes: ['InCh', 'StInCh', 'FxRtnCh'], sendTypes: ['InCh', 'StInCh', 'FxRtnCh'] },
  QU32: { ...AH_BASE, family: 'qu', label: 'Allen & Heath Qu-32 / Qu-Pac / Qu-SB', inch: 32, stin: 3, fxrtn: 4, grp: 4, mix: 7, mtrx: 2, mg: 4, nameLen: 6, keepalive: true, panTypes: ['InCh', 'StInCh', 'FxRtnCh'], sendTypes: ['InCh', 'StInCh', 'FxRtnCh'] },
  AVANTIS: { ...AH_BASE, family: 'avantis', label: 'Allen & Heath Avantis (64 ch)', inch: 64, fxrtn: 12, grp: 12, mix: 24, mtrx: 6, st: 3, mg: 8, sceneMax: 500, sysexNames: true,
    layout: { ...DL_LAYOUT }, mgLayout: { off: 4, base: 0x46 },
    note: 'Avantis: set Utility > Control > MIDI to the same base MIDI channel (max 12) and enable TCP. Buses can be mono or stereo and configured freely on the console; OpenMix addresses them as mono buses 1..n (Mix = Aux, Grp, Mtx). Strips for buses you did not create do nothing.' },
  DLIVE: { ...AH_BASE, family: 'dlive', label: 'Allen & Heath dLive (128 in)', inch: 128, fxrtn: 16, grp: 24, mix: 24, mtrx: 12, st: 6, mg: 8, sceneMax: 500, sysexNames: true,
    layout: { ...DL_LAYOUT }, mgLayout: { off: 4, base: 0x4E },
    note: 'dLive: set Utility > Control > MIDI to the same base MIDI channel (max 12). Buses can be mono or stereo; OpenMix addresses them as mono buses 1..n (Mix = Aux, Grp, Mtx). Strips for buses you did not create do nothing. Uses the unencrypted MIDI port 51325.' },
  DLIVE64: { ...AH_BASE, family: 'dlive', label: 'Allen & Heath dLive (64 in)', inch: 64, fxrtn: 16, grp: 24, mix: 24, mtrx: 12, st: 6, mg: 8, sceneMax: 500, sysexNames: true,
    layout: { ...DL_LAYOUT }, mgLayout: { off: 4, base: 0x4E } },
  GLD: { ...AH_BASE, family: 'gld', label: 'Allen & Heath GLD-80 / GLD-112', inch: 48, fxrtn: 8, mix: 20, st: 0, mg: 0, sceneMax: 500, sysexNames: true, writeOnly: true, noSendOn: true,
    layout: { InCh: { off: 0, base: 0x20 }, FxRtnCh: { off: 0, base: 0x08 }, Mix: { off: 0, base: 0x60 } }, mgLayout: { off: 0, base: 0 },
    note: 'GLD: the console cannot report its state, so OpenMix is WRITE-ONLY. Fader positions shown here are what OpenMix last sent, not what the desk is doing. Set Setup > Control > MIDI to the same MIDI channel. No main LR / matrix control in the protocol.' },
};
for (const k of ['DLIVE', 'DLIVE64']) Object.assign(MODELS[k], { eq: true, eqNoOn: true, eqNoShelf: true, eqNoBypass: true, eqNoLpf: true, eqNoBank: true, eqNoSlope: true, eqQ: [0.67, 12.9], eqGain: 15 });
for (const k of ['QU24', 'QU32', 'DLIVE64']) if (!MODELS[k].note) MODELS[k].note = MODELS[k === 'DLIVE64' ? 'DLIVE' : 'QU16'].note;

function createDriver(model, midiCh1, typeList) {
  const N = Math.max(0, Math.min(15, (Number(midiCh1) || 1) - 1));
  const m = { ...model, typeList };
  if (m.family === 'sq' || m.family === 'cq') return nrpn14Driver(m, m.family === 'cq' ? 0 : N);
  if (m.family === 'qu') return quDriver(m, N);
  return levelDriver(m, N);
}

module.exports = { MODELS, createDriver, COLORS, PORT, makeParser, encTbl, decTbl, T_SQ, T_SQ_INV, T_QU, T_QU_INV, encLin, decLin };
