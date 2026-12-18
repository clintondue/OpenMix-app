'use strict';
// DiGiCo SD / Quantum driver for OpenMix: OSC over UDP ("DiGiCo iPad" external-control device).
// Addresses come from the community-documented command list (Stagehacks). Not an official DiGiCo spec,
// and NOT tested on a real console, only against a fake one.
//   Inputs   /Input_Channels/{n}/fader {-150..10 dB}   mute {0|1}   Channel_Input/name   Panner/pan {0..1}
//            Aux_Send/{aux}/send_level {-150..10}   send_on {0|1}
//   Aux/Grp  /Aux_Outputs/{n}/fader {0..1 per list}  mute  Buss_Trim/name      (same under /Group_Outputs)
//   Matrix   /Matrix_Outputs/{n}/fader {-150..10}  mute
//   Queries  same address + "/?"  (the console answers with the normal address)
// Levels inside OpenMix are dB*100 (-32768 = -inf).

const STOPS = [[0, -90], [0.1, -60], [0.25, -40], [0.45, -20], [0.65, -10], [0.8, 0], [1, 10]];
const dbToPos = (db) => { if (db <= STOPS[0][1]) return 0; for (let i = 1; i < STOPS.length; i++) { const [p1, d1] = STOPS[i], [p0, d0] = STOPS[i - 1]; if (db <= d1) return p0 + (p1 - p0) * (db - d0) / (d1 - d0); } return 1; };
const posToDb = (p) => { p = Math.max(0, Math.min(1, p)); for (let i = 1; i < STOPS.length; i++) { const [p1, d1] = STOPS[i], [p0, d0] = STOPS[i - 1]; if (p <= p1) return d0 + (d1 - d0) * (p - p0) / (p1 - p0); } return 10; };

// The command list gives aux/group faders as 0.0-1.0 (inputs and matrix as dB). Set DIGICO_BUS_DB=1 if your console takes dB there.
// The list names the filters hi_filter / lo_filter. Taken as hi = high-pass (HPF), lo = low-pass (LPF); set DIGICO_FILTER_SWAP=1 if your console is the other way round.
const FILTER_SWAP = process.env.DIGICO_FILTER_SWAP === '1';
const BUS_DB = process.env.DIGICO_BUS_DB === '1';

const BASES = { InCh: 'Input_Channels', Mix: 'Aux_Outputs', Grp: 'Group_Outputs', Mtrx: 'Matrix_Outputs' };
const NORM = { Mix: !BUS_DB, Grp: !BUS_DB };                       // faders that use 0..1
const NAME = { InCh: 'Channel_Input/name', Mix: 'Buss_Trim/name', Grp: 'Buss_Trim/name' };

const DG_BASE = { proto: 'digico', eq: true, eqNoBank: true, eqNoSlope: true, eqQ: [0.1, 0.85], scene: 'digico', sceneMax: 999, sceneMin: 0, fx: 0, stin: 0, fxrtn: 0, st: 0, mg: 0,
  sendTypes: ['InCh'], panTypes: ['InCh'], nameLen: 8, ports: true, defaultSendPort: 8000, defaultListenPort: 9000,
  note: 'DiGiCo SD / Quantum: on the console go to Setup > External Control, set it to Yes, add a "DiGiCo iPad" device, enter THIS computer\'s IP and choose its Send/Receive ports. Here, "Console receive port" = the console\'s Receive port, "Listen port" = the console\'s Send port. Only one OSC device can be active. The console has no master LR fader in OSC. Aux/group faders are 0-1 in the command list, so their dB readout is approximate (set DIGICO_BUS_DB=1 to send dB instead). Mute: 1 = muted (assumed). Colours stay in OpenMix only.' };
const MODELS = {
  DG48: { ...DG_BASE, label: 'DiGiCo SD / Quantum (48 inputs)', inch: 48, mix: 16, grp: 16, mtrx: 8 },
  DG96: { ...DG_BASE, label: 'DiGiCo SD / Quantum (96 inputs)', inch: 96, mix: 24, grp: 24, mtrx: 12 },
  DG144: { ...DG_BASE, label: 'DiGiCo SD / Quantum (144 inputs)', inch: 144, mix: 32, grp: 32, mtrx: 16 },
};

const cnt = (m, type) => ({ InCh: m.inch, Mix: m.mix, Grp: m.grp, Mtrx: m.mtrx }[type] || 0);

function createDriver(m) {
  const base = (type, ch) => (BASES[type] && ch >= 1 && ch <= cnt(m, type) ? `/${BASES[type]}/${ch}` : null);
  const encLevel = (type, v) => {
    v = Number(v);
    if (NORM[type]) return v <= -9000 ? 0 : Number(dbToPos(v / 100).toFixed(4));
    return v <= -9000 ? -150 : Math.min(10, v / 100);
  };
  const decLevel = (type, x) => {
    if (NORM[type]) return x <= 0.001 ? -32768 : Math.round(posToDb(x) * 10) * 10;
    return x <= -149 ? -32768 : Math.round(x * 10) * 10;
  };
  const path = (type, ch, param, mix) => {
    const b = base(type, ch); if (!b) return null;
    switch (param) {
      case 'level': return [b + '/fader', 'f'];
      case 'on': return [b + '/mute', 'f'];
      case 'name': return NAME[type] ? [`${b}/${NAME[type]}`, 's'] : null;
      case 'pan': return type === 'InCh' ? [b + '/Panner/pan', 'f'] : null;
      case 'sendLevel': return type === 'InCh' && mix >= 1 && mix <= m.mix ? [`${b}/Aux_Send/${mix}/send_level`, 'f'] : null;
      case 'sendOn': return type === 'InCh' && mix >= 1 && mix <= m.mix ? [`${b}/Aux_Send/${mix}/send_on`, 'f'] : null;
    }
    return null;
  };
  return {
    keepalive: null, writeOnly: false,
    initGets: () => [],
    get(type, ch, param, mix) { const p = path(type, ch, param, mix); return p ? [[p[0] + '/?', undefined, undefined]] : []; },
    set(type, ch, param, mix, value) {
      const p = path(type, ch, param, mix); if (!p) return [];
      let v;
      if (param === 'level' || param === 'sendLevel') v = param === 'level' ? encLevel(type, value) : Math.min(10, Number(value) <= -9000 ? -150 : Number(value) / 100);
      else if (param === 'on') v = Number(value) ? 0 : 1;                       // app "on" = not muted
      else if (param === 'sendOn') v = Number(value) ? 1 : 0;
      else if (param === 'pan') v = Number((Math.max(-63, Math.min(63, Number(value))) + 63) / 126).toFixed(4) * 1;
      else if (param === 'name') v = String(value).slice(0, m.nameLen);
      else return [];
      return [[p[0], p[1], v]];
    },
    // ---- EQ (input channels): 4 bands + hi/lo filters. State keys match the OpenMix EQ editor (freq = Hz*10, gain = dB*100, q = Q*1000).
    eqGet(ch) {
      if (!(ch >= 1 && ch <= m.inch)) return [];
      const b = `/Input_Channels/${ch}`, out = [[`${b}/EQ/eq_in/?`], [`${b}/Filters/hi_filter_in/?`], [`${b}/Filters/hi_filter_freq/?`], [`${b}/Filters/lo_filter_in/?`], [`${b}/Filters/lo_filter_freq/?`]];
      for (let n = 1; n <= 4; n++) for (const p of ['on', 'freq', 'gain', 'Q', 'curve']) out.push([`${b}/EQ/eq_${p}_${n}/?`]);
      return out;
    },
    eqSet(ch, k, value) {
      if (!(ch >= 1 && ch <= m.inch)) return [];
      const b = `/Input_Channels/${ch}`, v = Number(value), cl = (x, lo, hi) => Math.max(lo, Math.min(hi, x)); let r;
      if (k === 'on') return [[`${b}/EQ/eq_in`, 'f', v ? 1 : 0]];
      if ((r = /^(hpf|lpf)\.(on|freq)$/.exec(k))) {
        const nm = (r[1] === 'hpf') !== FILTER_SWAP ? 'hi' : 'lo';
        return r[2] === 'on' ? [[`${b}/Filters/${nm}_filter_in`, 'f', v ? 1 : 0]] : [[`${b}/Filters/${nm}_filter_freq`, 'f', cl(v / 10, 20, 20000)]];
      }
      if (k === 'lowShelf' || k === 'highShelf') return [[`${b}/EQ/eq_curve_${k === 'lowShelf' ? 1 : 4}`, 'f', v ? 4 : 1]];
      if ((r = /^b([1-4])\.(freq|gain|q|bypass)$/.exec(k))) {
        const n = r[1];
        if (r[2] === 'freq') return [[`${b}/EQ/eq_freq_${n}`, 'f', cl(v / 10, 20, 20000)]];
        if (r[2] === 'gain') return [[`${b}/EQ/eq_gain_${n}`, 'f', cl(v / 100, -18, 18)]];
        if (r[2] === 'q') return [[`${b}/EQ/eq_Q_${n}`, 'f', cl(v / 1000, 0.1, 0.85)]];
        return [[`${b}/EQ/eq_on_${n}`, 'f', v ? 0 : 1]];                         // bypass = not on
      }
      return [];
    },
    muteGroup: () => [], muteGroupGet: () => [],
    scene: (n) => [[`/Snapshots/Recall_Snapshot/${Number(n) | 0}`, 'f', 0.0]],
    // incoming OSC message -> event for the server, or null
    parse(msg) {
      let a = String(msg.address || '').replace(/\/\?$/, '');
      const mt = /^\/(input_channels|aux_outputs|group_outputs|matrix_outputs)\/(\d+)\/(.+)$/i.exec(a);
      if (!mt || !msg.args || !msg.args.length) return null;
      const type = { input_channels: 'InCh', aux_outputs: 'Mix', group_outputs: 'Grp', matrix_outputs: 'Mtrx' }[mt[1].toLowerCase()];
      const ch = Number(mt[2]), rest = mt[3].toLowerCase(), arg = msg.args[0];
      if (ch < 1 || ch > cnt(m, type)) return null;
      let r;
      if (type === 'InCh') {
        const num = Number(arg), ev = (k, value) => ({ eq: true, ch, k, value });
        if (rest === 'eq/eq_in') return ev('on', num ? 1 : 0);
        if ((r = /^filters\/(hi|lo)_filter_(in|freq)$/.exec(rest))) {
          const f = (r[1] === 'hi') !== FILTER_SWAP ? 'hpf' : 'lpf';
          return r[2] === 'in' ? ev(f + '.on', num ? 1 : 0) : ev(f + '.freq', Math.round(num * 10));
        }
        if ((r = /^eq\/eq_(on|freq|gain|q|curve)_([1-4])$/.exec(rest))) {
          const n = Number(r[2]);
          if (r[1] === 'on') return ev(`b${n}.bypass`, num ? 0 : 1);
          if (r[1] === 'freq') return ev(`b${n}.freq`, Math.round(num * 10));
          if (r[1] === 'gain') return ev(`b${n}.gain`, Math.round(num * 100));
          if (r[1] === 'q') return ev(`b${n}.q`, Math.round(num * 1000));
          if (n === 1) return ev('lowShelf', num >= 4 ? 1 : 0);
          if (n === 4) return ev('highShelf', num >= 4 ? 1 : 0);
          return null;
        }
      }
      if (rest === 'fader') return { type, ch, param: 'level', value: decLevel(type, Number(arg)) };
      if (rest === 'mute') return { type, ch, param: 'on', value: Number(arg) ? 0 : 1 };
      if (/^(channel_input\/|buss_trim\/)?name$/.test(rest)) return { type, ch, param: 'name', value: String(arg).replace(/^"|"$/g, '').trim() };
      if (rest === 'panner/pan' && type === 'InCh') return { type, ch, param: 'pan', value: Math.max(-63, Math.min(63, Math.round(Number(arg) * 126 - 63))) || 0 };
      if ((r = /^aux_send\/(\d+)\/(send_level|send_on)$/.exec(rest)) && type === 'InCh') {
        const mix = Number(r[1]); if (mix < 1 || mix > m.mix) return null;
        return r[2] === 'send_on' ? { type, ch, param: 'sendOn', mix, value: Number(arg) ? 1 : 0 } : { type, ch, param: 'sendLevel', mix, value: Number(arg) <= -149 ? -32768 : Math.round(Number(arg) * 10) * 10 };
      }
      return null;
    },
  };
}
module.exports = { MODELS, createDriver, dbToPos, posToDb };
