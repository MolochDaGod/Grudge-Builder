# Logging in with Grudge ID

One address does it all: `https://id.grudge-studio.com/login`. Someone who is already signed in never sees a page. They are sent straight back.

## The login link

```
https://id.grudge-studio.com/login?redirect_uri=https://games.grudge-studio.com/&app=arcade&scope=profile+characters&state=abc
```

| Name | What it does |
|---|---|
| `redirect_uri` | Where to go afterwards. Only addresses on the studio's list (`shared/fleet/studioOrigins.ts`) get a login. |
| `scope` | What the app may read, with spaces between: `profile`, `spawn`, `characters`, `equipment`, `bag`. The page tells the player in plain words. Anything else counts as `profile`. |
| `state` | Any short text. It comes back unchanged, so the app knows it asked. |
| `app` | Which app is asking. It sets the name the page shows. |
| `client` | Only with `scope`: a name for the app the pass is for, when the address alone does not say. |
| `via` | `spawn` or `discord`: start that way at once. |
| `prompt` | `login`: ask again even if somebody is signed in, to change account. |
| `origin` | For a login in its own window: the address of the page that opened it. |

## What comes back

**With `scope`**: a pass, never the login itself. It lasts 15 minutes, can only read, and covers only what was named.

```
https://games.grudge-studio.com/#grudge_pass=…&grudge_scope=profile+characters&expires_in=900&state=abc
```

Read it by sending the pass to `POST https://id.grudge-studio.com/api/passport/view`, as plain text or as `{ "pass": "…", "game": "…" }`. See [GAME_PASSPORT.md](GAME_PASSPORT.md).

**Without `scope`**: the login, as `sso_token`. Use this only on our own sites that need to change things (friends, chat, saving).

**In its own window** (`window.open`, with `origin`): the window sends one message to the page that opened it, then closes.

- `{ type: "grudge-auth:success", sessionToken, user }`
- `{ type: "grudge-auth:pass", pass, scopes, expiresIn, state }` when `scope` was named

Check `event.origin === "https://id.grudge-studio.com"` before using either one.

## The other addresses

| Address | What it does |
|---|---|
| `/` | Signed in: the account. Otherwise: log in. |
| `/account` | Name, ways to sign in, connections |
| `/logout?redirect_uri=…` | Signs out, then goes back |
| `/signin`, `/signup`, `/register`, `/profile`, `/settings`, `/signout` | Lead to the ones above |

## Where it runs

The Worker in `workers/id-gateway` serves the page (`server/templates/auth-page.html`) and passes `/api/*` on to the game server. To put it live:

```
cd workers/id-gateway && npx wrangler deploy
```

To go back: `npx wrangler rollback`.
