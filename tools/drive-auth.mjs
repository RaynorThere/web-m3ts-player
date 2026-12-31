#!/usr/bin/env node
// Dev-only helper: obtains a Google Drive (read-only) refresh token for automated tests.
// Uses the "Desktop app" OAuth client JSON from .secrets/ and the loopback + PKCE flow.
// Result is stored in .secrets/drive-token.json (gitignored). Never used by the player itself.
//
//   node tools/drive-auth.mjs             -> opens consent page (drive.file), saves the refresh token
//   node tools/drive-auth.mjs --readonly  -> same, but with the broader drive.readonly scope
//   node tools/drive-auth.mjs --check     -> refreshes the token and lists .m2ts files it can see
//
// With drive.file the token only sees files granted to this Cloud project (e.g. picked in the
// player's Google Picker), never the rest of the Drive.

import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { exec } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRETS = join(dirname(fileURLToPath(import.meta.url)), '..', '.secrets');
const TOKEN_FILE = join(SECRETS, 'drive-token.json');
const SCOPE = process.argv.includes('--readonly')
  ? 'https://www.googleapis.com/auth/drive.readonly'
  : 'https://www.googleapis.com/auth/drive.file';

function loadClient() {
  const file = readdirSync(SECRETS).find((n) => n.startsWith('client_secret') && n.endsWith('.json'));
  if (!file) throw new Error('No client_secret*.json in .secrets/');
  const { installed } = JSON.parse(readFileSync(join(SECRETS, file), 'utf8'));
  if (!installed) throw new Error('Expected a "Desktop app" OAuth client JSON');
  return installed;
}

const b64url = (buf) => buf.toString('base64url');

async function tokenRequest(params) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Token endpoint ${res.status}: ${JSON.stringify(json)}`);
  return json;
}

export async function getAccessToken() {
  const client = loadClient();
  const { refresh_token } = JSON.parse(readFileSync(TOKEN_FILE, 'utf8'));
  const t = await tokenRequest({
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token,
    grant_type: 'refresh_token',
  });
  return t.access_token;
}

async function authorize() {
  const client = loadClient();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const state = b64url(randomBytes(16));

  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirect = `http://127.0.0.1:${server.address().port}`;

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirect,
    response_type: 'code',
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

  console.log('Open this URL if the browser does not open by itself:\n' + url + '\n');
  if (process.platform === 'win32') exec(`start "" "${url}"`);

  const code = await new Promise((resolve, reject) => {
    server.on('request', (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      if (!q.has('code') && !q.has('error')) { res.writeHead(404).end(); return; }
      const ok = q.get('state') === state && q.has('code');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h1>OK - mozesz zamknac te karte.</h1>' : `<h1>Blad: ${q.get('error') || 'state mismatch'}</h1>`);
      server.close();
      ok ? resolve(q.get('code')) : reject(new Error(q.get('error') || 'state mismatch'));
    });
  });

  const t = await tokenRequest({
    client_id: client.client_id,
    client_secret: client.client_secret,
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
    grant_type: 'authorization_code',
  });
  if (!t.refresh_token) throw new Error('No refresh_token returned');
  writeFileSync(TOKEN_FILE, JSON.stringify({ refresh_token: t.refresh_token, scope: t.scope, created: new Date().toISOString() }, null, 2));
  console.log('Saved refresh token to .secrets/drive-token.json');
}

async function check() {
  const token = await getAccessToken();
  // Only .m2ts files are listed: Drive's `contains` is fuzzy, so filter by extension locally too.
  const q = "trashed = false and mimeType != 'application/vnd.google-apps.folder' and name contains '.m2ts'";
  const url = 'https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({
    q, fields: 'files(id,name,size,mimeType)', pageSize: '100', includeItemsFromAllDrives: 'true', supportsAllDrives: 'true',
  });
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(json));
  const files = json.files.filter((f) => /\.m2ts$/i.test(f.name));
  for (const f of files) console.log(`${f.id}  ${f.size ?? '?'}  ${f.name}`);
  if (!files.length) console.log('No .m2ts files visible yet.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  (process.argv.includes('--check') ? check() : authorize().then(check)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
