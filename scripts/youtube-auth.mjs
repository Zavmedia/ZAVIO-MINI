#!/usr/bin/env node
// One-time YouTube sign-in for ZAVIO stats. Run it on a PC with a browser:
//
//   node --env-file=.env scripts/youtube-auth.mjs
//
// It needs YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET (a "Desktop app" OAuth client, see
// docs/STATS.md), opens a sign-in link, and prints the YOUTUBE_REFRESH_TOKEN to put in .env.
// Read-only scopes only. Node built-ins only; it talks to Google and to nothing else.
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';

const SCOPES = ['https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/yt-analytics.readonly'];
const id = process.env.YOUTUBE_CLIENT_ID;
const secret = process.env.YOUTUBE_CLIENT_SECRET;
if (!id || !secret) {
  console.error('Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in .env first (docs/STATS.md, step 1).');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const code = url.searchParams.get('code');
  if (!code && !url.searchParams.get('error')) { res.writeHead(404).end(); return; }
  if (url.searchParams.get('state') !== state) { res.writeHead(400).end('State mismatch. Start again.'); return; }
  if (!code) {
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Sign-in cancelled. You can close this tab.');
    console.error(`Sign-in cancelled: ${url.searchParams.get('error')}`);
    server.close();
    process.exitCode = 1;
    return;
  }
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier }),
    });
    const body = await r.json();
    if (!r.ok || !body.refresh_token) throw new Error(body.error_description || body.error || `HTTP ${r.status}`);
    res.writeHead(200, { 'content-type': 'text/plain' }).end('Done. Go back to the terminal. You can close this tab.');
    console.log('\nSigned in. Add this line to .env (and to the server\'s env file), then restart ZAVIO:\n');
    console.log(`YOUTUBE_REFRESH_TOKEN=${body.refresh_token}\n`);
    console.log('Keep it private: it lets anyone read your channel\'s analytics. Revoke any time at https://myaccount.google.com/permissions');
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end('Sign-in failed. See the terminal.');
    console.error(`Sign-in failed: ${err.message}`);
    process.exitCode = 1;
  }
  server.close();
});

let redirect = '';
server.listen(0, '127.0.0.1', () => {
  redirect = `http://127.0.0.1:${server.address().port}`;
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: id, redirect_uri: redirect, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  console.log('Open this link in your browser and sign in with the Google account that owns the channel:\n');
  console.log(auth.toString());
  console.log('\nWaiting for Google to send you back here… (Ctrl+C to cancel)');
});
