#!/usr/bin/env node
// Dev-only LG webOS remote control over SSAP (LAN WebSocket), so TV tests can run without
// typing URLs with the remote. The pairing key is stored in .secrets/tv.json (gitignored).
//
//   node tools/tv.mjs pair <tv-ip>        shows a pairing prompt on the TV (accept with the remote)
//   node tools/tv.mjs info                model / webOS version
//   node tools/tv.mjs open <url>          opens the URL in the TV browser (a new tab each time)
//   node tools/tv.mjs close               leaves the foreground app (EXIT button)
//   node tools/tv.mjs key <NAME> [...]    presses remote buttons (UP DOWN LEFT RIGHT ENTER BACK
//                                         RED GREEN YELLOW BLUE PLAY PAUSE ...); "wait:<ms>" pauses
//   node tools/tv.mjs call <uri> [json]   raw SSAP request

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const STATE = join(ROOT, '.secrets', 'tv.json');

const PERMISSIONS = [
  'LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD',
  'READ_INSTALLED_APPS', 'READ_RUNNING_APPS', 'READ_CURRENT_CHANNEL', 'READ_TV_CURRENT_TIME',
  'CONTROL_AUDIO', 'READ_NETWORK_STATE', 'READ_INPUT_DEVICE_LIST', 'CONTROL_INPUT_JOYSTICK',
  'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV', 'READ_APP_STATUS', 'READ_POWER_STATE',
  'READ_COUNTRY_INFO', 'READ_SETTINGS', 'CONTROL_TV_SCREEN', 'READ_LGE_SDX', 'READ_NOTIFICATIONS',
  'READ_UPDATE_INFO', 'UPDATE_FROM_REMOTE_APP', 'READ_LGE_TV_INPUT_EVENTS',
];

const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {});
const save = (s) => {
  mkdirSync(join(ROOT, '.secrets'), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', (e) => reject(new Error(`connect ${url}: ${e.message ?? 'failed'}`)), { once: true });
  });
}

class Ssap {
  constructor(ws) {
    this.ws = ws;
    this.n = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      const p = this.pending.get(msg.id);
      if (!p) return;
      if (msg.type === 'error') {
        this.pending.delete(msg.id);
        p.reject(new Error(`${msg.error} ${JSON.stringify(msg.payload ?? {})}`));
      } else if (msg.type === 'registered' || !p.waitRegistered) {
        this.pending.delete(msg.id);
        p.resolve(msg.payload);
      } else if (msg.payload?.pairingType === 'PROMPT') {
        console.log('Accept the request on the TV screen...');
      }
    });
  }
  send(type, uri, payload, waitRegistered = false) {
    const id = `m${++this.n}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, waitRegistered });
      // Pairing waits for the user; anything else the TV leaves unanswered should not hang.
      if (!waitRegistered) {
        setTimeout(() => {
          if (this.pending.delete(id)) reject(new Error(`no answer to ${uri}`));
        }, 10_000);
      }
      this.ws.send(JSON.stringify({ id, type, ...(uri ? { uri } : {}), payload: payload ?? {} }));
    });
  }
  request(uri, payload) {
    return this.send('request', uri, payload);
  }
  close() {
    this.ws.close();
  }
}

async function open(ip, key) {
  // Port 3001 (wss, self-signed) is what current firmware expects; 3000 (ws) on older ones.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  let ws;
  try {
    ws = await connect(`wss://${ip}:3001`);
  } catch {
    ws = await connect(`ws://${ip}:3000`);
  }
  const ssap = new Ssap(ws);
  // A TV in standby keeps its network up but drops the socket without answering.
  ws.addEventListener('close', () => {
    for (const [id, p] of ssap.pending) {
      ssap.pending.delete(id);
      p.reject(new Error('the TV closed the connection (is it switched on, not in standby?)'));
    }
  });
  const reg = await ssap.send(
    'register',
    undefined,
    { forcePairing: false, pairingType: 'PROMPT', ...(key ? { 'client-key': key } : {}), manifest: { manifestVersion: 1, appVersion: '1.0', permissions: PERMISSIONS } },
    true,
  );
  return { ssap, key: reg['client-key'] };
}

async function session() {
  const s = load();
  if (!s.ip || !s.key) throw new Error('Not paired: run `node tools/tv.mjs pair <tv-ip>` first');
  return (await open(s.ip, s.key)).ssap;
}

async function pressKeys(ssap, names) {
  const { socketPath } = await ssap.request('ssap://com.webos.service.networkinput/getPointerInputSocket');
  const ws = await connect(socketPath);
  for (const name of names) {
    const wait = /^wait:(\d+)$/.exec(name);
    if (wait) await new Promise((r) => setTimeout(r, Number(wait[1])));
    else {
      ws.send(`type:button\nname:${name.toUpperCase()}\n\n`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  ws.close();
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'pair') {
    const ip = args[0] ?? load().ip;
    if (!ip) throw new Error('usage: pair <tv-ip>');
    const { ssap, key } = await open(ip, load().key);
    save({ ip, key });
    console.log('Paired, key saved to .secrets/tv.json');
    ssap.close();
  } else if (cmd === 'info') {
    const ssap = await session();
    const sys = await ssap.request('ssap://system/getSystemInfo').catch((e) => ({ error: e.message }));
    const sw = await ssap.request('ssap://com.webos.service.update/getCurrentSWInformation').catch((e) => ({ error: e.message }));
    console.log(JSON.stringify({ sys, sw: sw.product_name ? { product: sw.product_name, model: sw.model_name, version: sw.major_ver + '.' + sw.minor_ver, country: sw.country } : sw }, null, 2));
    ssap.close();
  } else if (cmd === 'open') {
    const ssap = await session();
    console.log(JSON.stringify(await ssap.request('ssap://system.launcher/open', { target: args[0] })));
    ssap.close();
  } else if (cmd === 'close') {
    // system.launcher/close goes unanswered for the browser: press EXIT instead.
    const ssap = await session();
    await pressKeys(ssap, ['EXIT']);
    ssap.close();
  } else if (cmd === 'key') {
    const ssap = await session();
    await pressKeys(ssap, args);
    ssap.close();
  } else if (cmd === 'call') {
    const ssap = await session();
    console.log(JSON.stringify(await ssap.request(args[0], args[1] ? JSON.parse(args[1]) : {}), null, 2));
    ssap.close();
  } else {
    console.log('usage: node tools/tv.mjs pair <ip> | info | open <url> | close | key <NAME...> | call <uri> [json]');
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
process.exit(); // open sockets would otherwise keep Node alive after an error
