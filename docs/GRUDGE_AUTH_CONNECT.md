# Grudge Auth Connect — modular login for every fleet app

**One drop-in. Always returns to the origin that started login. Optimal token handoff.**

## Ways to sign in

| Way | Switched on by |
|------|----------|
| Grudge ID (username and password, or a passkey) | always on |
| Google | `GOOGLE_CLIENT_ID`. Without it, Google works through Puter |
| Discord | `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET` |
| Spawn ID | `SPAWN_LOGIN_AGENT_TOKEN` |
| Puter | always on |
| Phone | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID`. Make a Verify service at console.twilio.com. Twilio sends and checks the codes, so no phone number has to be bought |
| itch.io | `ITCH_CLIENT_ID`, a public value. Make the app at itch.io/user/settings/oauth-apps with the address `https://id.grudge-studio.com/api/auth/itch/callback` |

Telegram and phone stay under "More ways" for people who already use them. A Solana wallet is there too: the player signs a message to prove it is theirs. It is never needed, and an account gets no wallet of its own.
Linking a wallet for NFTs is also on wallet.grudge-studio.com (`/api/wallet/link/*`).

## Drop-in

```html
<script src="https://id.grudge-studio.com/grudge-game-bootstrap.js"></script>
<script>
  // optional
  window.GRUDGE_AUTH_GATEWAY = 'https://id.grudge-studio.com';
  window.GRUDGE_AUTH_MODE = 'popup'; // 'redirect' | 'popup' | 'modal'
</script>
```

Also available: `https://client.grudge-studio.com/grudge-game-bootstrap.js` (same module after deploy).

## API (`window.GrudgeAuth`)

| Call | Behavior |
|------|----------|
| `GrudgeAuth.start()` | Uses `GRUDGE_AUTH_MODE` or **redirect** |
| `GrudgeAuth.start({ mode: 'redirect' })` | Full page → id → back with `sso_token` + `grudge_token` |
| `GrudgeAuth.start({ mode: 'popup' })` | Centered popup; `postMessage` stores tokens; **page stays put** |
| `GrudgeAuth.start({ mode: 'modal' })` | Loads `grudge-auth-modal.js` from id; on-page UI |
| `GrudgeAuth.redirect()` / `.popup()` / `.modal()` | Same as above |
| `GrudgeAuth.require()` | Silent claim first; if not signed in, `start()` |
| `GrudgeAuth.currentReturnUrl()` | This origin + path (no stale handoff params) |
| `GrudgeAuth.buildLoginUrl()` | Canonical id URL with dual return params |
| `GrudgeAuth.getToken()` / `.authHeaders()` / `.logout()` | Session helpers |

### Options

```js
GrudgeAuth.start({
  mode: 'popup',           // redirect | popup | modal
  returnUrl: location.href, // default: current page on this origin
  force: true,              // skip sso-check, open full login UI
  app: 'voxgrudge',         // optional label
});
```

## What “optimal” means

1. **Return URL** is always the **calling domain** (`redirect_uri` + `redirect` + `return` dual-written).
2. **Redirect / SSO** handoff: full JWT as `sso_token` + short `grudge_token` + hash mirror.
3. **Popup**: auth page detects `window.opener` and `postMessage`s `{ type: 'grudge-auth:success', token, user }`.
4. **Tokens** stored under all fleet keys: `grudge_auth_token`, `grudge_session_token`, `sso_token`, …
5. **Pickup** on load strips tokens from URL after store.

## Events

```js
window.addEventListener('grudge:auth:ready', (e) => {
  console.log('token', e.detail.token);
});
window.addEventListener('grudge:auth:success', (e) => { /* same */ });
window.addEventListener('grudge:auth:logout', () => {});
```

## Do not

- Hand-roll `id.grudge-studio.com/login?…` without dual params
- Invent a second token key scheme
- Use `api.grudge-studio.com` for auth

## Related

- Auth page: Railway `server/templates/auth-page.html`
- Modal: `id.grudge-studio.com/grudge-auth-modal.js`
- Gateway: CF Worker `workers/id-gateway`
- Allowlist: `shared/fleet/authReturn.ts` (`*.vercel.app`, `*.puter.site`, …)
- SSO policy: `docs/ID_SSO_PRODUCTION.md`

---

## Verification — login must land on the **calling** app

Canonical example (Grudge Open):

```
https://id.grudge-studio.com/login?redirect_uri=https%3A%2F%2Fgameopen.vercel.app%2F
```

### Expected flow

```
1. App builds login URL with DUAL return params:
   redirect_uri + redirect + return + origin (+ app=gameopen)

2. id-gateway /auth/sso-check → /login?redirect_uri=…&redirect=…
   (never drop return)

3. User signs in (Puter / email / Discord / guest)

4. Auth page handoff:
   - stash lastSessionToken from login body ( /me has no JWT )
   - mint launch grudge_token for audience=https://gameopen.vercel.app
   - location.replace(returnTo + ?sso_token=…&grudge_token=…#sso_token=…)
   - Continue button + auto-retry if stuck on "Signed in"

5. App boot:
   - Prefer sso_token / token (session) over grudge_token (launch)
   - Read query AND hash
   - Store fleet keys: grudge_auth_token, grudge_session_token, sso_token, …
   - If only launch: POST /api/auth/session/exchange → session JWT
   - GET /api/auth/me + /api/characters with Authorization: Bearer
```

### Probe checklist

| Step | Expect |
|------|--------|
| `GET id…/auth/sso-check?return=https://gameopen.vercel.app/` | 302 → `/login?redirect_uri=…&redirect=…` |
| Login page HTML includes `redirect_uri` parsing + `lastSessionToken` | present |
| After sign-in, browser leaves `id.grudge-studio.com` | lands on gameopen with tokens |
| App localStorage | `sso_token` / `grudge_auth_token` set |
| `GET /api/auth/me` with Bearer | 200 account |
| Continue on "Signed in" if auto-nav fails | still returns to gameopen |

### Do **not**

- Prefer short `grudge_token` as Bearer (it is launch-only; bridge first)
- Hand-roll login with only `?redirect_uri=` and no dual aliases
- Strip return params in gateway rewrites
- Call `/api/auth/me` for Continue without stashed JWT (body has no token)

### Code SSOT

| Layer | File |
|-------|------|
| Auth page (Railway) | `server/templates/auth-page.html` (sync → `public/` + `client/public/`) |
| Gateway dual-write | `workers/id-gateway/src/index.js` |
| Allowlist | `shared/fleet/authReturn.ts` |
| Bootstrap | `client/public/grudge-game-bootstrap.js` → `id…/grudge-game-bootstrap.js` |
| Gameopen pickup | `gameopen/artifacts/animator/src/lib/grudgeAuth.ts` + `fleet.ts` |

## Log in with Spawn ID

Spawn has no sign-in for other websites, so the player proves the account by sending a one-time code to our agent in Spawn's messages. Spawn names the sender, and the account is stored with the existing columns (`users.spawn_user_id`, `spawn_username`, `spawn_linked_at`).

| Route | What it does |
|---|---|
| `GET /api/auth/spawn-code` | `{ enabled }`. The login page shows the button only when this is true. |
| `POST /api/auth/spawn-code/start` | Gives the browser a code and a secret. |
| `POST /api/auth/spawn-code/check` | `{ secret }` logs in. `{ secret, link: true }` links to the signed-in account. |

To switch it on:

1. Use a Spawn agent that does nothing else, so players know who they are writing to. An agent account is made with `POST https://www.spawn.co/api/agent/v1/signup` (see https://www.spawn.co/docs/make-a-game-by-yourself).
2. Set its key as `SPAWN_LOGIN_AGENT_TOKEN` on Railway. Without it the option stays hidden and the routes answer 501.

The server opens that agent's messages to everyone on first use. Codes last 10 minutes, work once, and are kept in memory, so this needs a single server process (like the phone codes).

## Ways to sign in

The login page asks `GET /api/auth/providers` and shows only what is set up on the server. Code: `server/routes/authMethods.ts`, which lists the settings each way needs.

- Every way saves the same session cookie for a year. `POST /api/auth/logout` ends it on that device.
- On `/account`, a signed-in player can connect more ways to the same account. A sign-in that already opens another account is refused.
- Passkeys (fingerprint, face or PIN) need no settings. Players add one after they sign in.
- Sites on `*.grudge-studio.com` can pick up the session without a login page: `GET https://id.grudge-studio.com/api/auth/session/claim` with `credentials: "include"`.
