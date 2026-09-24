# $GAME — the game that evolves

An arena survivor that rewrites itself. Play at **https://cchops89.github.io/the-game/**.

Once a day an AI reads the most-voted player idea (or, with no ideas, how people's runs actually
went) and makes one change to the game. A bot then plays the new build headlessly. If it crashes,
tries to reach the network, breaks the controls, or turns unplayable, it never ships. Every version
stays playable in the timeline.

## How it fits together

| Piece | What it is | Who edits it |
|---|---|---|
| `game.html` | The game. Single file, canvas + Web Audio, runs in a sandboxed iframe with no network. | the mutation bot |
| `index.html` | The page around it: timeline, idea queue, votes, next-mutation clock. | humans |
| `versions/` | Every version ever shipped, playable from the timeline. | the bot (append-only) |
| `evolution.json` | Version history + schedule. | the bot |
| `GAME-DNA.md` | The bot's rulebook (its system prompt). | humans |
| `GAME-STATE.md` | Design notes each mutation leaves for the next. | the bot |
| `mutate.js` | The mutation bot. Claude gets view/search/edit/run-checks tools on `game.html` only. | humans |
| `test/` | Security gate, smoke test, autopilot playtest, shell + worker tests. | humans |
| `worker/` | Cloudflare Worker + D1: idea submission, votes, anonymous run telemetry. | humans |
| `.github/workflows/evolve.yml` | Runs the bot daily at 17:00 UTC. | humans |

## Safety model

Player ideas are untrusted text that ends up steering code that ships to players' browsers, so:

1. The Worker builds every GitHub issue itself (fixed title format, label and body; 8–280 chars,
   no links, rate-limited per player and per day). The client can't set any of it.
2. The bot's only tools are reading and editing `game.html` and running the checks. No shell and no network.
3. `test/gate.js` is plain code that rejects any build with network APIs, storage, navigation,
   eval, URLs, obfuscation tricks, or phishing wording, and any change to the CSP or the protected bridge.
4. The page loads the game in `<iframe sandbox="allow-scripts">` with `connect-src 'none'`, so even
   code that slipped past the gate can't make requests, read storage, touch the page, or open popups.

## Running it

```bash
npm ci
npm run serve              # http://localhost:8123
npm run check              # gate + smoke + autopilot playtest on game.html
npm run check:shell        # page + sandbox integration (worker mocked)
npm run check:worker       # worker against a fake GitHub (needs wrangler@3 local D1)
ANTHROPIC_API_KEY=... npm run mutate:dry   # a full mutation, restored afterwards; candidate in test/out/
```

Kill switch: set the repo variable `EVOLVE_PAUSED` to `true`, or `"paused": true` in `evolution.json`.
