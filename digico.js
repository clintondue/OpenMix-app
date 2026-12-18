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
const BUS_DB = process.env.DIGICO_BUS_DB === '1';

const BASES = { InCh: 'Input_Channels', Mix: 'Aux_Outputs', Grp: 'Group_Outputs', Mtrx: 'Matrix_Outputs' };
const NORM = { Mix: !BUS_DB, Grp: !BUS_DB };                       // faders that use 0..1
const NAME = { InCh: 'Channel_Input/name', Mix: 'Buss_Trim/name', Grp: 'Buss_Trim/name' };

const DG_BASE = { proto: 'digico', eq: false, scene: 'digico', sceneMax: 999, sceneMin: 0, fx: 0, stin: 0, fxrtn: 0, st: 0, mg: 0,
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
