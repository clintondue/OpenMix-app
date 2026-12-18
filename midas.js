'use strict';
// Midas driver for OpenMix: OSC over UDP.
//   M32 family (M32, M32R, M32C, M32 Live): the "X32" OSC protocol, UDP 10023.
//   MR12 / MR18 : the "X AIR" OSC protocol, UDP 10024 (Music Tribe's X AIR Remote Control Protocol).
// Confirmed from Music Tribe's X AIR document: port 10024, /xremote keep-alive (10 s timeout), query = address with no args,
// floats 0..1, ints for booleans, /snap/load. The address names and the fader law below come from the widely used
// unofficial X32 OSC documentation (from memory, not re-checked here). NOT tested on a real console.
// Levels inside OpenMix are dB*100 (-32768 = -inf).

const COLORS = ['Off', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
// X32 / X AIR fader law: float 0..1 <-> dB
const f2db = (f) => (f >= 0.5 ? f * 40 - 30 : f >= 0.25 ? f * 80 - 50 : f >= 0.0625 ? f * 160 - 70 : f * 480 - 90);
const db2f = (d) => (d >= -10 ? (d + 30) / 40 : d >= -30 ? (d + 50) / 80 : d >= -60 ? (d + 70) / 160 : (d + 90) / 480);
const encLevel = (lvl) => (Number(lvl) <= -9000 ? 0 : Math.max(0, Math.min(1, Number(db2f(Math.min(10, lvl / 100)).toFixed(4)))));
const decLevel = (f) => (f <= 0.0005 ? -32768 : Math.round(f2db(f) * 10) * 10);
const p2 = (n) => String(n).padStart(2, '0');

const BASE = { proto: 'xosc', eq: true, eqNoLpf: true, eqNoBypass: true, eqNoSlope: true, eqNoBank: true, eqQ: [0.3, 10], eqGain: 15, colors: COLORS, scene: 'xosc', sceneMax: 99, sceneMin: 0, nameLen: 12, fx: 0, stin: 0, fxrtn: 0, grp: 0, mtrx: 0, st: 1, mg: 0,
  sendTypes: ['InCh'], panTypes: ['InCh'] };
const MODELS = {
  M32: { ...BASE, family: 'x32', label: 'Midas M32 / M32R / M32C / M32 Live', oscPort: 10023, inch: 32, stin: 8, fxrtn: 8, mix: 16, mtrx: 6, st: 2, mg: 6,
    sendTypes: ['InCh', 'StInCh', 'FxRtnCh'], panTypes: ['InCh', 'StInCh', 'FxRtnCh'],
    note: 'Midas M32 family: uses the X32-style OSC on UDP 10023, no setup needed on the console beyond being on the same network. ST IN = Aux In 1-8, ST/MONO = main stereo and mono. Fader law assumed from the X32 protocol.' },
  MR18: { ...BASE, family: 'xair', label: 'Midas MR18', oscPort: 10024, inch: 16, stin: 1, fxrtn: 4, mix: 6, fx: 4, mg: 4, sceneMax: 64, sceneMin: 1,
    sendTypes: ['InCh', 'StInCh', 'FxRtnCh'], panTypes: ['InCh', 'StInCh', 'FxRtnCh'],
    note: 'Midas MR18 / MR12 (X AIR protocol, UDP 10024). ST IN = the aux/USB return, FX = FX sends. Connect the rack by Wi-Fi or Ethernet and enter its IP.' },
  MR12: { ...BASE, family: 'xair', label: 'Midas MR12', oscPort: 10024, inch: 12, stin: 1, fxrtn: 4, mix: 6, fx: 4, mg: 4, sceneMax: 64, sceneMin: 1,
    sendTypes: ['InCh', 'StInCh', 'FxRtnCh'], panTypes: ['InCh', 'StInCh', 'FxRtnCh'] },
};
MODELS.MR12.note = MODELS.MR18.note;
// Behringer uses the same OSC protocol (X32 / X AIR), so these share the Midas drivers. Keys start with B_ (shown under Behringer).
Object.assign(MODELS, {
  B_X32:  { ...MODELS.M32,  label: 'Behringer X32 / X32 Rack / Compact / Producer / Core', note: 'Behringer X32 family: X32 OSC on UDP 10023, no setup needed beyond being on the same network. ST IN = Aux In 1-8. Fader law assumed from the X32 protocol.' },
  B_XR18: { ...MODELS.MR18, label: 'Behringer XR18 / X18', note: 'Behringer X AIR (XR18 / XR16 / XR12): OSC on UDP 10024. Connect the rack by Wi-Fi or Ethernet and enter its IP. ST IN = the aux/USB return.' },
  B_XR16: { ...MODELS.MR18, label: 'Behringer XR16', inch: 16, note: undefined },
  B_XR12: { ...MODELS.MR12, label: 'Behringer XR12', note: undefined },
});
MODELS.B_XR16.note = MODELS.B_XR12.note = MODELS.B_XR18.note;

// EQ (input channels): X32 / X AIR OSC, 4 bands. Normalised 0..1 floats: freq = 20*1000^x Hz, gain = -15 + 30x dB, Q = 10*0.03^x (10 .. 0.3), HPF = 20*20^x Hz (20..400).
// Raw units as the OpenMix EQ editor: freq Hz*10, gain dB*100, Q*1000.
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const eqF = { fEnc: (hz) => clamp01(Math.log(Math.max(20, hz) / 20) / Math.log(1000)), fDec: (x) => 20 * Math.pow(1000, x),
  gEnc: (db) => clamp01((db + 15) / 30), gDec: (x) => -15 + 30 * x,
  qEnc: (q) => clamp01(Math.log(Math.max(0.3, Math.min(10, q)) / 10) / Math.log(0.03)), qDec: (x) => 10 * Math.pow(0.03, x),
  hEnc: (hz) => clamp01(Math.log(Math.max(20, hz) / 20) / Math.log(20)), hDec: (x) => 20 * Math.pow(20, x) };
const r4 = (x) => Number(x.toFixed(4));

function createDriver(m) {
  const x32 = m.family === 'x32';
  const cnt = { InCh: m.inch, StInCh: m.stin, FxRtnCh: m.fxrtn, Mix: m.mix, Mtrx: m.mtrx, Fx: m.fx, St: m.st };
  // base path of a strip
  const base = (type, ch) => {
    if (!cnt[type] || ch < 1 || ch > cnt[type]) return null;
    if (x32) return { InCh: `/ch/${p2(ch)}`, StInCh: `/auxin/${p2(ch)}`, FxRtnCh: `/fxrtn/${p2(ch)}`, Mix: `/bus/${p2(ch)}`, Mtrx: `/mtx/${p2(ch)}`, St: ch === 1 ? '/main/st' : '/main/m' }[type];
    return { InCh: `/ch/${p2(ch)}`, StInCh: '/rtn/aux', FxRtnCh: `/rtn/${ch}`, Mix: `/bus/${ch}`, Fx: `/fxsend/${ch}`, St: '/lr' }[type];
  };
  const hasName = (type) => (type !== 'St');
  const canPan = (type) => (m.panTypes || []).includes(type);
  const canSend = (type) => (m.sendTypes || []).includes(type);
  const path = (type, ch, param, mix) => {
    const b = base(type, ch); if (!b) return null;
    switch (param) {
      case 'level': return [b + '/mix/fader', 'f'];
      case 'on': return [b + '/mix/on', 'i'];
      case 'name': return hasName(type) ? [b + '/config/name', 's'] : null;
      case 'color': return hasName(type) ? [b + '/config/color', 'i'] : null;
      case 'pan': return canPan(type) ? [b + '/mix/pan', 'f'] : null;
      case 'sendLevel': return canSend(type) && mix >= 1 && mix <= m.mix ? [`${b}/mix/${p2(mix)}/level`, 'f'] : null;
      case 'sendOn': return canSend(type) && mix >= 1 && mix <= m.mix ? [`${b}/mix/${p2(mix)}/on`, 'i'] : null;
    }
    return null;
  };
  // reverse: base path -> [type, ch]
  const rev = new Map();
  for (const type of Object.keys(cnt)) for (let c = 1; c <= cnt[type]; c++) { const b = base(type, c); if (b) rev.set(b, [type, c]); }
  return {
    keepalive: null, keepaliveOsc: [['/xremote', undefined, undefined]], writeOnly: false,
    initGets: () => [],
    get(type, ch, param, mix) { const p = path(type, ch, param, mix); return p ? [[p[0], undefined, undefined]] : []; },
    set(type, ch, param, mix, value) {
      const p = path(type, ch, param, mix); if (!p) return [];
      let v;
      if (param === 'level') v = encLevel(value);
      else if (param === 'sendLevel') v = encLevel(value);
      else if (param === 'on' || param === 'sendOn') v = Number(value) ? 1 : 0;
      else if (param === 'pan') v = Number(((Math.max(-63, Math.min(63, Number(value))) + 63) / 126).toFixed(4));
      else if (param === 'name') v = String(value).slice(0, m.nameLen);
      else if (param === 'color') { v = COLORS.indexOf(String(value)); if (v < 0) return []; }
      else return [];
      return [[p[0], p[1], v]];
    },
    // ---- EQ ----
    eqGet(ch) {
      if (!(ch >= 1 && ch <= m.inch)) return [];
      const b = `/ch/${p2(ch)}`, out = [[`${b}/eq/on`, undefined, undefined], [`${b}/preamp/hpon`, undefined, undefined], [`${b}/preamp/hpf`, undefined, undefined]];
      for (let n = 1; n <= 4; n++) for (const p of ['type', 'f', 'g', 'q']) out.push([`${b}/eq/${n}/${p}`, undefined, undefined]);
      return out;
    },
    eqSet(ch, k, value) {
      if (!(ch >= 1 && ch <= m.inch)) return []; const b = `/ch/${p2(ch)}`, v = Number(value); let r;
      if (k === 'on') return [[`${b}/eq/on`, 'i', v ? 1 : 0]];
      if (k === 'hpf.on') return [[`${b}/preamp/hpon`, 'i', v ? 1 : 0]];
      if (k === 'hpf.freq') return [[`${b}/preamp/hpf`, 'f', r4(eqF.hEnc(v / 10))]];
      if (k === 'lowShelf') return [[`${b}/eq/1/type`, 'i', v ? 1 : 2]];
      if (k === 'highShelf') return [[`${b}/eq/4/type`, 'i', v ? 4 : 2]];
      if ((r = /^b([1-4])\.(freq|gain|q)$/.exec(k))) {
        if (r[2] === 'freq') return [[`${b}/eq/${r[1]}/f`, 'f', r4(eqF.fEnc(v / 10))]];
        if (r[2] === 'gain') return [[`${b}/eq/${r[1]}/g`, 'f', r4(eqF.gEnc(v / 100))]];
        return [[`${b}/eq/${r[1]}/q`, 'f', r4(eqF.qEnc(v / 1000))]];
      }
      return [];
    },
    muteGroup: (g, on) => (g >= 1 && g <= m.mg ? [[`/config/mute/${g}`, 'i', on ? 1 : 0]] : []),
    muteGroupGet: (g) => (g >= 1 && g <= m.mg ? [[`/config/mute/${g}`, undefined, undefined]] : []),
    scene: (n) => (x32 ? [['/-action/goscene', 'i', Number(n) | 0]] : [['/snap/load', 'i', Number(n) | 0]]),
    parse(msg) {
      const a = String(msg.address || ''); const args = msg.args || []; if (!args.length) return null;
      let r;
      if ((r = /^\/ch\/(\d+)\/(eq\/on|preamp\/hpon|preamp\/hpf|eq\/([1-4])\/(type|f|g|q))$/.exec(a))) {
        const ch = Number(r[1]); if (ch < 1 || ch > m.inch) return null;
        const ev = (k, value) => ({ eq: true, ch, k, value }), x = Number(args[0]), n = Number(r[3]);
        if (r[2] === 'eq/on') return ev('on', x ? 1 : 0);
        if (r[2] === 'preamp/hpon') return ev('hpf.on', x ? 1 : 0);
        if (r[2] === 'preamp/hpf') return ev('hpf.freq', Math.round(eqF.hDec(x) * 10));
        if (r[4] === 'f') return ev(`b${n}.freq`, Math.round(eqF.fDec(x) * 10));
        if (r[4] === 'g') return ev(`b${n}.gain`, Math.round(eqF.gDec(x) * 100));
        if (r[4] === 'q') return ev(`b${n}.q`, Math.round(eqF.qDec(x) * 1000));
        if (n === 1) return ev('lowShelf', x === 1 ? 1 : 0);
        if (n === 4) return ev('highShelf', x === 4 ? 1 : 0);
        return null;
      }
      if ((r = /^\/config\/mute\/(\d+)$/.exec(a))) { const g = Number(r[1]); return g >= 1 && g <= m.mg ? { mg: g, value: Number(args[0]) ? 1 : 0 } : null; }
      const mt = /^(\/[a-z]+(?:\/(?:\d+|aux|st|m))?)\/(mix|config)\/(.+)$/.exec(a); if (!mt) return null;
      const d = rev.get(mt[1]); if (!d) return null;
      const [type, ch] = d, sub = mt[2] + '/' + mt[3], v = args[0];
      if (sub === 'mix/fader') return { type, ch, param: 'level', value: decLevel(Number(v)) };
      if (sub === 'mix/on') return { type, ch, param: 'on', value: Number(v) ? 1 : 0 };
      if (sub === 'mix/pan') return { type, ch, param: 'pan', value: Math.max(-63, Math.min(63, Math.round(Number(v) * 126 - 63))) || 0 };
      if (sub === 'config/name') return { type, ch, param: 'name', value: String(v).trim() };
      if (sub === 'config/color') { const c = COLORS[Number(v) & 7]; return c ? { type, ch, param: 'color', value: c } : null; }
      if ((r = /^mix\/(\d+)\/(level|on)$/.exec(sub))) {
        const mix = Number(r[1]); if (mix < 1 || mix > m.mix) return null;
        return r[2] === 'level' ? { type, ch, param: 'sendLevel', mix, value: decLevel(Number(v)) } : { type, ch, param: 'sendOn', mix, value: Number(v) ? 1 : 0 };
      }
      return null;
    },
  };
}
module.exports = { MODELS, createDriver, f2db, db2f };
