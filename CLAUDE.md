# Alice

A live video AI stylist: a shopper talks to Alice on a call while she builds outfits from real
stores, shows try-ons and fills a bag. Node 26 runs the TypeScript directly; there is no build step.

## Before you run or ship anything

- **`main` is production.** Per HANDOFF.md, a push to `main` deploys both the web and agent
  services. Work on a branch, and merge or push to `main` only when the user asks. (HANDOFF.md
  also requires Mike's yes; that rule ended with the hackathon.)
- **Never run a local agent named `alice`.** The team's `.env.local` points at production's LiveKit
  project, so a local agent with that name (also the code default) answers real shoppers' calls.
  Set the same `ALICE_AGENT_NAME=alice-trial-<something>` for the server and the agent;
  `scripts/trial/trial.sh` does this for you.
- **Test calls use internal testing**, which turns off the avatar and simulates try-on media:
  `HARNESS_INTERNAL_TEST=1` (`trial.sh` sets it; plain `npm run harness` does not), or `?internal=1`
  on the page.
- **These use live services, and several cost money; ask first:** `npm run harness`, `rehearsal`, `drill`,
  `warm`, `bag:matrix`, the `*:check` scripts, `eval/run.ts`, and `src/library/{build,grade,refresh}.ts`
  (build and grade have default spend caps of $30 and $15).
- `ALICE_PURCHASE=on` allows real orders. Leave it off.
- Secrets, photos of people, call logs and try-on images never go in git.

## Checking a change

- `npm run check` runs the type check (about a second) and all tests (about 15 seconds). Neither
  needs `.env.local` or a network key.
- One file: `node --test tests/bag.test.ts`. Test files are named after the area they cover.
- The type check covers `server.ts`, `src`, `scripts` and `eval`, but not `tests/` or `public/js`.
- Page without a call: `npm start`, then `http://localhost:3000/?demo=1` plays `public/fixture.json`.
- `npm run agent` serves sample outfits unless `ALICE_BRAIN=live`.
- Unit tests cannot show how a call sounds or flows. For changes to the prompt, turn-taking or tool
  timing, say that a trial call is still needed (`scripts/trial/trial.sh`, then `review.mjs`).

## Where things are

| Path | What |
|---|---|
| `server.ts` | Web server and every `/api/*` route |
| `src/agent/worker.ts` | Agent entry point; wires the session, tools and guards |
| `src/agent/tools.ts`, `order.ts` | The tools Alice calls; order review and placing |
| `src/agent/prompt.ts` | System prompt |
| `src/agent/patches.ts` | Patches to the Gemini Live session, and which tool results interrupt her |
| `src/agent/page.ts` | Calls from the agent to the page |
| `src/brain/` | Outfit building: plan, search, pick, gate, critic, swap |
| `src/library/` | Ready-made outfits, served before a live build is tried |
| `src/store/` | Store search, sizing, bag, checkout |
| `src/media/` | Try-on images and video; `sim.ts` is the simulated version |
| `src/capsule/` | Switched off; not used in calls |
| `public/js/` | Page: `store.js` (shop and page actions), `call.js` (call). Plain JS, no bundler |

`docs/ARCHITECTURE.md` has the full picture. HANDOFF.md records the move to Gemini 4 Live; its
branch status is out of date.

## Things that must change together

- **A new agent tool:** `tools.ts`, a mention in `prompt.ts`, and `REQUIRED_TOOLS` in
  `tests/agent-prompt.test.ts`. That test also pins the prompt's length and many exact phrases, so
  read it before rewording the prompt.
- **A new page action:** `PageActions` in `src/types.ts`, the agent side, and `handlers` in
  `public/js/store.js`.
- **`src/types.ts` is the shared contract:** only add to it; never rename or remove a field.
- **Switches:** most behaviour flags are `ALICE_*` variables read where they are used, and many are
  missing from `.env.example`. Grep `src` and `server.ts` for the real list.

## Code rules

- Imports use the `.ts` extension. Only type syntax that can be stripped works: no `enum`, no
  constructor parameter properties.
- `src/library/sets.json` is 12.7 MB on one line. Never print or grep it; query it with a short
  `node -e` script. `store.js` and `tools.ts` are thousands of lines, so search before reading.

## Commits

Per HANDOFF.md, commits written in a Claude session carry no Claude attribution and no "Built with
Google Antigravity" line; that credit is only for work actually done there.
