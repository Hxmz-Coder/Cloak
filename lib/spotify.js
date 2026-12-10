// Spotify on the top widget (Settings > Top widget > Spotify): what's playing, synced about once a second, and
// play/pause, skip and seek. Login is Spotify's PKCE flow (a client ID, no secret) through a one-shot local
// server on the app's registered redirect address. The refresh token is kept encrypted with safeStorage.
// It only talks to Spotify while you have it switched on.
const { app, shell, safeStorage } = require("electron");
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// The user's Spotify developer app. A PKCE client ID is public by design (it's in every login link).
const CLIENT_ID = process.env.CLOAK_SPOTIFY_CLIENT_ID || "c092e11f39224fb4b1c7c80b73bf901f";
const REDIRECT = process.env.CLOAK_SPOTIFY_REDIRECT || "http://127.0.0.1:3000/api/auth/callback";
const SCOPES = "user-read-playback-state user-modify-playback-state user-read-currently-playing";

class Spotify {
  // onState(state): what to show. onMessage(text): something the user should know (a failed control, login trouble).
  constructor({ dir, onState, onMessage }) {
    this.file = path.join(dir, "spotify-token.bin");
    this.onState = onState;
    this.onMessage = onMessage;
    this.tokens = null;
    this.on = false;
    this.backoffUntil = 0;
    this.state = { connected: false };
    try { this.tokens = JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file))); } catch {}
    this.state = { connected: !!this.tokens, idle: true };
  }
  get connected() { return !!this.tokens; }

  start() { if (!this.on) { this.on = true; this.poll(); } }
  stop() { this.on = false; clearTimeout(this.timer); }

  emit(state) { this.state = state; this.onState(state); }
  logout() {
    this.tokens = null;
    fs.rmSync(this.file, { force: true });
    this.emit({ connected: false });
  }

  async tokenRequest(params) {
    const r = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error === "invalid_grant" ? "invalid_grant" : j.error_description || `token ${r.status}`);
    this.tokens = { access: j.access_token, refresh: j.refresh_token || this.tokens?.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 };
    fs.writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(this.tokens)));
  }

  login() {
    const u = new URL(REDIRECT);
    const verifier = crypto.randomBytes(48).toString("base64url");
    const state = crypto.randomBytes(12).toString("base64url");
    const authUrl = "https://accounts.spotify.com/authorize?" + new URLSearchParams({
      response_type: "code", client_id: CLIENT_ID, scope: SCOPES, redirect_uri: REDIRECT, state,
      code_challenge_method: "S256", code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    });
    this.loginServer?.close();
    const server = (this.loginServer = http.createServer(async (req, res) => {
      const q = new URL(req.url, u.origin);
      if (q.pathname !== u.pathname) return res.writeHead(404).end();
      let ok = false;
      if (q.searchParams.get("state") === state && q.searchParams.get("code")) {
        try {
          await this.tokenRequest({ grant_type: "authorization_code", code: q.searchParams.get("code"), redirect_uri: REDIRECT, code_verifier: verifier });
          ok = true;
        } catch (e) { console.error("spotify login:", e.message); }
      }
      res.writeHead(200, { "content-type": "text/html" }).end(
        `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#111;color:#fff;font:600 18px system-ui">${ok ? "Spotify is connected to Cloak. You can close this tab." : "Spotify login didn't work. Try again from Cloak's Settings."}</body>`
      );
      server.close();
      if (this.loginServer === server) this.loginServer = null;
      if (ok) { this.emit({ connected: true, idle: true }); if (this.on) this.poll(); }
    }));
    server.on("error", (e) => {
      this.loginServer = null;
      this.onMessage(e.code === "EADDRINUSE" ? `Port ${u.port} is in use (is Spotify Ranker running?). Close it and try again.` : `Couldn't start Spotify login: ${e.message}`);
    });
    server.listen(Number(u.port), u.hostname, () => shell.openExternal(authUrl));
    setTimeout(() => { if (this.loginServer === server) { server.close(); this.loginServer = null; } }, 5 * 60_000); // gave up
  }

  async api(method, p) {
    if (this.tokens && Date.now() > this.tokens.exp) await this.tokenRequest({ grant_type: "refresh_token", refresh_token: this.tokens.refresh });
    if (!this.tokens) return { status: 401 };
    const r = await fetch("https://api.spotify.com/v1" + p, { method, headers: { authorization: "Bearer " + this.tokens.access } });
    if (r.status === 429) this.backoffUntil = Date.now() + (Number(r.headers.get("retry-after")) || 5) * 1000;
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: r.status, data };
  }

  async poll() {
    clearTimeout(this.timer);
    if (!this.on) return;
    let playing = false;
    try {
      if (this.tokens && Date.now() >= this.backoffUntil) {
        const r = await this.api("GET", "/me/player?additional_types=episode");
        if (r.status === 200 && r.data?.item) { playing = r.data.is_playing; this.emit(shape(r.data)); }
        else if (r.status === 200 || r.status === 204) this.emit({ connected: true, idle: true });
        else if (r.status === 401) this.logout();
      }
    } catch (e) {
      if (e.message === "invalid_grant") this.logout(); // access was removed in the Spotify account
      // otherwise offline or Spotify hiccup: keep showing the last state and try again
    }
    if (this.on) this.timer = setTimeout(() => this.poll(), playing || !this.state.idle ? 1000 : 3000);
  }

  async command({ name, playing, ms }) {
    const p = {
      toggle: () => this.api("PUT", playing ? "/me/player/pause" : "/me/player/play"),
      next: () => this.api("POST", "/me/player/next"),
      prev: () => this.api("POST", "/me/player/previous"),
      seek: () => this.api("PUT", `/me/player/seek?position_ms=${Math.max(0, Math.round(ms || 0))}`),
    }[name];
    if (!p) return;
    try {
      const r = await p();
      if (r.status === 403) this.onMessage(r.data?.error?.reason === "PREMIUM_REQUIRED" ? "Spotify controls need Spotify Premium." : "Spotify didn't allow that.");
      else if (r.status === 404) this.onMessage("Open Spotify on one of your devices first.");
    } catch { this.onMessage("Couldn't reach Spotify."); }
    setTimeout(() => this.poll(), 300);
  }
}

// Opens the playing song's album (or podcast) or one of its artists: in the Spotify app if it's installed,
// otherwise on open.spotify.com. Only links from the current track, never a URL from the page.
Spotify.prototype.open = function (which, i = 0) {
  const l = which === "album" ? this.state.album : this.state.artists?.[i];
  if (!l) return;
  const inApp = l.uri?.startsWith("spotify:") && app.getApplicationNameForProtocol("spotify://");
  if (inApp) shell.openExternal(l.uri);
  else if (l.url?.startsWith("https://open.spotify.com/")) shell.openExternal(l.url);
};
const link = (o) => (o ? { name: o.name, uri: o.uri, url: o.external_urls?.spotify } : null);

// The Spotify player response -> what the widget shows.
function shape(p) {
  const it = p.item;
  const imgs = it.album?.images || it.images || [];
  return {
    connected: true, idle: false, playing: !!p.is_playing, id: it.id, title: it.name,
    artist: it.artists?.map((a) => a.name).join(", ") || it.show?.name || "",
    album: link(it.album || it.show), artists: (it.artists || (it.show ? [it.show] : [])).map(link),
    art: (imgs.find((i) => i.width && i.width <= 320) || imgs[0])?.url || "",
    progress: p.progress_ms || 0, duration: it.duration_ms || 0, at: Date.now(),
  };
}

module.exports = { Spotify, shape };
