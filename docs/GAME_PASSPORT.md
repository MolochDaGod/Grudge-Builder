# Game passport

One account, one set of heroes and gear, used by every Grudge game.

## The ids

| Id | Names | Use it for |
|---|---|---|
| `grudgeId` | the player's account | login, bag, ownership |
| character UUID | one hero | the only hero key games pass around |
| `GRDG-…` code | the same hero, readable | showing to people, never as a key |
| Grudge UUID (`swrd-t3-…`) | one real item | proving an item exists and who owns it |
| Spawn ID | the player on Spawn | a linked login, never a second account |

## What a game can ask for

`profile`, `spawn`, `characters`, `equipment`, `bag`. All of it is read-only. `GET /api/passport/scopes` lists them in plain words.

## Two ways in

**A site on our list** (the player is logged in there): `GET /api/passport?scopes=characters,equipment` with the normal session.

**Any other game** (Spawn, itch.io, a friend's server): the player gives it a pass.

```js
// 1. On our site, signed in:
const { pass } = await (await fetch("https://id.grudge-studio.com/api/passport/pass", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  body: JSON.stringify({ game: "@racalvin/grudge-warlords", scopes: ["characters", "equipment"], characterId }),
})).json();

// 2. In the game, from any address:
const hero = await (await fetch("https://id.grudge-studio.com/api/passport/view", {
  method: "POST", headers: { "Content-Type": "text/plain" }, body: pass,
})).json();
```

Servers can also send JSON, `{ "pass": "…", "game": "@racalvin/grudge-warlords" }`. With `game`, passes made for another game are refused.

With `equipment` but not `characters`, heroes come back as an id and their gear only. A pass lasts 15 minutes, names one game, can be tied to one hero, and only looks. It is signed with its own key, so it can't be used to log in.

## What comes back

```json
{
  "version": 1,
  "characters": [{
    "id": "…uuid…", "code": "GRDG-HUMWAR-1", "name": "Racalvin",
    "era": "warlords", "race": "human", "class": "warrior", "level": 12, "look": {},
    "equipment": [{ "slot": "mainHand", "itemId": "sword_t3", "uuid": "swrd-t3-…", "name": "Tide Cutter", "tier": 3 }]
  }]
}
```

Slots always use the same names: `head shoulders chest hands waist legs feet back mainHand offHand spareWeapon ring ring2 neck relic`. Each game maps `kind`, `tier` and `slot` to its own models and numbers.

## Rules for games

1. Show an item as real only when it has a `uuid`. Without one it is a plain copy of the definition.
2. Don't store a player's gear as your own truth. Ask again when the player comes back.
3. Never ask for more than you show.
4. Item records always belong to the signed-in account. The server replaces any account id a browser sends.
5. Gold and premium currency change through purchases, trades and rewards, not through the profile.

## Chat

Friends, guilds and channels already live in one place for all games: `/api/treaty/*` (see `TREATY_CHAT_SSOT.md`). A guild is a treaty group. Spawn's own chat and friends list stay on Spawn.
