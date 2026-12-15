# Handoff: Gemini 4 Live trial for Alice

Written 2026-12-08 on the MacBook Pro, for a new session picking this up on the Mac mini
(`~/Projects/alice-gemini-hackathon`, branch `try/gemini-4-live`).

## The question we are answering

Alice (the live video AI stylist at alicestyles.me) ran on `gemini-3.8-live` in production.
Google released `gemini-4-live`. Mike wants to know whether to switch, and in particular whether
Alice on the new model "feels properly orchestrated" and is **not jumping the gun**: acting or
talking before the shopper has finished, or saying she did something she did not do.

**Update 2026-12-14: Mike approved shipping this branch to `main` with `gemini-4-live` as the
default live model** (code default in `src/agent/config.ts`; an `ALICE_MODEL_LIVE` set in EasyPanel
still overrides it). `ALICE_MODEL_LIVE=gemini-3.8-live` rolls the model back without a code change.

## Rules for this work (from Mike)

- **Do not deploy and do not merge to `main` without Mike's explicit yes.** `main` auto-deploys
  both EasyPanel services (`podsized/alice-web`, `podsized/alice-agent`).
- **Spend nothing on test calls**: tick **Internal testing** on the call card (shown on localhost or
  with `?internal=1`). That call gets no Tavus avatar and simulated try-on images, scenes and video.
  It is the only control: the old `AVATAR` setting is gone, and the avatar runs on any call with the
  switch off whenever `TAVUS_API_KEY` and `TAVUS_FACE_ID` are set. Scripted calls tick it by default.
- **Always use a separate agent name locally**: `.env.local` points at the *same LiveKit project as
  production* and production's agent is named `alice`. A local agent started without
  `ALICE_AGENT_NAME=alice-trial-<something>` (on both the server and the agent) will take real
  production calls, and production will take your test calls.
- Never print or commit secrets. `.env.local` is git-ignored and was copied here by hand.
- Commits in this repo normally credit Antigravity ("Built with Google Antigravity (Gemini 4 Neon).")
  and carry no Claude lines. That credit must be true, so commits written directly in a Claude
  session (like the ones on this branch) carry neither line.
- Report in plain language; Mike follows from his phone.

## What is on this branch (on top of `main`)

`main` already has the Quiet/Noisy room switch and the mic check (commit 9a4cd1b, deployed).
This branch adds, as trial-only work:

| Change | Where |
|---|---|
| LiveKit agent packages upgraded 1.10.1 → 1.11.1 (needed for `gemini-4-live`) | `package.json`, `package-lock.json` |
| **Bag guard**: if Alice says "Adding large and size eleven" and no `add_to_bag` call follows within 1.5 s, tell the model to make the call. Off with `ALICE_BAG_GUARD=0`. Logs a `bag_claim_guard` event. | `src/agent/bagguard.ts`, wired in `src/agent/worker.ts`, tests in `tests/agent-bagguard.test.ts` |
| `ALICE_LIVE_THINKING=LOW\|MEDIUM\|...` sets Gemini 4's thinking level (trial switch) | `src/agent/worker.ts` |
| `ALICE_LIVE_NO_SCHEDULING=1` drops the WHEN_IDLE / SILENT tool-response scheduling (thinking mode rejects it) | `src/agent/worker.ts`, `src/agent/patches.ts` |
| Harness: `--audio <wav>` plays a different shopper recording; writes `audio-start.json` (when the fake mic started) next to the screenshots so logs can be lined up with the recording | `scripts/harness/run-call.ts` |
| Trial runner, scenario builder, orchestration scorer | `scripts/trial/` |

## How to run things

Live call by hand (what Mike wants to do next), two terminals:

```bash
ALICE_AGENT_NAME=alice-trial-mini PORT=3000 node --env-file=.env.local server.ts
ALICE_AGENT_NAME=alice-trial-mini ALICE_MODEL_LIVE=gemini-4-live node --env-file=.env.local src/agent/worker.ts dev
```

Then open http://localhost:3000 on this machine and press Talk. If it asks for a passcode, it is
`ALICE_PASSCODE` in `.env.local`. The call log lands in `data/logs/<room>.jsonl`.
Swap `ALICE_MODEL_LIVE=gemini-3.8-live` to compare by ear on the same build.

Scripted calls (no human needed; Playwright Chromium plays a recorded shopper through a fake mic):

```bash
scripts/trial/trial.sh <label> <port> <model> <thinking|-> <runs> [audio.wav]
# e.g. three standard calls on Gemini 4 Live with the guard on:
scripts/trial/trial.sh g4 3001 gemini-4-live - 3
# hesitant shopper on 3.8 with the guard off (production-like baseline):
ALICE_BAG_GUARD=0 scripts/trial/trial.sh g38-hes 3000 gemini-3.8-live - 2 data/scen/hesitant.wav
```

Each call takes 2.5–5 minutes of real time. Three stacks on different ports can run at once.
Output: `data/trial/<label>-harness.txt` (pass/fail report), `-agent.log`, `-rooms.txt`.

Score orchestration from the logs:

```bash
node scripts/trial/score.mjs <recording.wav> data/logs <label>=<room>,<room> [<label>=...]
```

Recordings (git-ignored, copied to this machine):

- `data/harness/shopper.wav` — the standard polite script (9 lines, 261 s). Lines are in
  `SHOPPER_SCRIPT` in `scripts/harness/make-media.ts`.
- `data/scen/hesitant.wav` (+ `hesitant.json` timeline) — pauses of 1.5–2.5 s in the middle of
  sentences ("I'm shopping for, um, … menswear…", budget given last), sizes one at a time, then
  "Actually, wait, make the shoes a ten and a half." Built by `scripts/trial/make-scenario.ts`.
- `data/scen/interrupt.wav` — shopper talks over Alice, gives all sizes in one long sentence, then
  "Hang on, actually make the pants a thirty two." (125 s; no `.json` timeline, the scorer falls
  back to silence detection.)

## What the scorer measures

- **jumped in at pause** — Alice started speaking during a short (≤3.2 s) mid-sentence pause,
  and which tools fired in those pauses. This is the main "jumping the gun" number.
- **talk-over starts** — Alice began speaking while the shopper was mid-word.
- **early tools** — a tool fired while the shopper was still speaking.
- **reply gap** — shopper stops → Alice's next word (includes the 1 s end-of-speech wait).
- **UNBACKED CLAIMS** — Alice said she was adding/bagging with no `add_to_bag` call near it.
- **nudges** — times the dead-air nudge had to prompt Alice; **cut-off lines** — Alice lines interrupted.
- Ignore the "model first-audio median" column; it always prints 0.00 (not fixed).
- Alignment is `exact` when `audio-start.json` exists; older calls are `estimated` (±0.7 s).

## Results so far (19 scripted calls, avatar off, 2026-12-08)

Small samples (2–3 calls per setup): treat as indicative.

| | 3.8 (guard off) | Gemini 4 Live |
|---|---|---|
| Reply gap, standard script | 1.7–2.7 s | 1.7–2.3 s |
| Reply gap, hesitant script | 1.7 s | 1.2–1.3 s |
| Bagged when told "bag it" (standard) | 3 of 3 | 1 of 3 without guard; 2 of 2 with guard |
| Swapped shoes directly when asked | 2 of 3 | 0 of 3 without guard; 2 of 2 in the guard runs (likely run-to-run variance, the guard does not touch swaps) |
| Jumped in at a mid-sentence pause (of 7) | 3 and 6 | 3 and 1 |
| Talk-over starts, hesitant script | 1 and 0 | 2 and 2 |
| Talk-over starts, interrupt script | 1 and 1 | 3 and 1 |

Findings:

1. **Both models jump the gun at pauses.** 3.8 called `build_outfits` with a guessed $500 budget
   before the shopper reached "three hundred dollars"; Gemini 4 also fired `set_department` /
   `build_outfits` / `show_on_me` in pauses. Likely driven by the 1000 ms silence setting
   (`ROOM_VAD_PRESETS` in `src/agent/config.ts`) and prompt wording more than by the model.
2. **Gemini 4 Live says it without doing it.** Without the guard it said "Adding large and size
   eleven" and made no `add_to_bag` call in 3 of 4 calls (prompt rule 8 in `src/agent/prompt.ts`
   says to call it straight away). The guard fixed this in the calls where it fired (3 real
   catches). It also fired once wrongly on "I'm putting the new boots on you…"; the regex was
   tightened afterwards (`BAG_PROMISE_RE`) and that tightened version has only run in unit tests.
3. **Gemini 4 prefers `search_products` over `swap_piece`** for "Swap the shoes for brown boots":
   it offers a pricier boot and asks yes/no (the prompt's "replacement recommendation" path).
4. **Accuracy slips on Gemini 4**: called black suede boots "dark brown genuine leather" once;
   said the belt was in the bag when it was sold out once.
5. **Thinking mode does not work with Alice as built.** `ALICE_LIVE_THINKING=LOW` died at the
   first tool call both times: first with "Function response scheduling is not supported for this
   model", then (with `ALICE_LIVE_NO_SCHEDULING=1`) with "The service is currently unavailable"
   (1011). The second run was stopped before seeing whether its automatic retry recovered, so
   this is not fully settled. Suspect: thinking + NON_BLOCKING tools.
6. There is **no Flash/Lite Gemini 4 live model** on Mike's key: only `gemini-4-live` and
   `gemini-4-live-translate`.
7. Several store items were sold out during the runs (`store_cart` errors, "not added (stock)"),
   so harness reports show FAIL on bag checks for both models. That is store state, not the model.

Rooms by setup (logs in `data/logs/<room>.jsonl`, copied here):

- 3.8 standard: alice-77b845679c alice-2b14c53914 alice-0a8ebb56d3 (earlier single: alice-3790b6731e)
- G4 standard, no guard: alice-a72c341fd6 alice-6f3e5aa730 alice-3b94cd1d0c (earlier single: alice-1550384e2f)
- G4 standard, guard on: alice-8025a7aaeb alice-93c5648167
- 3.8 hesitant: alice-fc2963be0f alice-da04278e86
- G4 hesitant, guard on: alice-9ba25c98be alice-d1ef3bb9bc
- 3.8 interrupt: alice-8ca3f5f375 alice-bf3de2b078
- G4 interrupt, guard on: alice-0a775de7a8 alice-8398da6c03

## Where we stopped / next steps

1. **Mike does a ~5-minute live call on Gemini 4 Live** (commands above) to judge feel. Things to
   try: pause mid-sentence, give sizes one at a time, change your mind after she starts bagging,
   talk over her. A live call has no recording timeline, so `score.mjs` cannot score it;
   read the log instead: `node scripts/calllog.ts <room>` or the jsonl directly, looking at
   `user_said` / `alice_said` / `tool_call` / `bag_claim_guard` / `dead_air_nudge` order.
2. Decide with Mike: stay on 3.8, or move to Gemini 4 Live with the guard.
3. Whichever model: reduce pause-jumping. Ideas not yet tried: longer silence wait for the
   occasion/budget and sizes turns, prompt wording telling Alice not to build or bag on a trailing
   "um"/"and", holding tool calls until the turn is clearly complete.
4. For Gemini 4 specifically, not yet tried: reordering prompt rule 8 so the tool call comes before
   the spoken line; clarifying when to use `swap_piece` vs `search_products`; a 1000 ms guard delay.
5. More runs per setup before trusting the pause/talk-over numbers.

## Open decisions still waiting on Mike (from earlier in the project)

- How Alice covers silent gaps while Gemini is quiet: prerecorded lines (recommended) vs asking
  Gemini to talk. Not chosen.
- A separate local voice-detector experiment ("LOCAL_VAD": `src/agent/talking.ts` etc.) exists
  **only as uncommitted changes on the MacBook Pro** in the main working copy, branch
  `fix/shopper-talking-signal`. It is not approved for commit or deploy and was not moved here.
- The Zoom/Meet hearing fix (lighter settings, mic meter and picker, Quiet/Noisy switch) is
  deployed but has not yet been confirmed on a real Zoom or Meet call; mid-call switching is
  untested live.

## Outfit library stock refresh (on this branch, not yet in production)

- `src/library/refresh.ts` re-checks every library piece against store stock, updates prices and
  swaps sold-out pieces (first run 2026-12-11: 1,062 of 3,927 sold out, 903 replaced, $0.15).
  Run by hand: `node --env-file=.env.local src/library/refresh.ts [--dry-run] [--only key]`.
- `src/library/schedule.ts`: in production (NODE_ENV=production) both services copy the library
  to `data/library` (or `ALICE_LIBRARY_DIR`) on start and refresh it every 3 days at ~4 am New York
  time, then reload it. `ALICE_LIBRARY_REFRESH_DAYS=0` turns it off.
- **EasyPanel, when this ships:** mount a volume at `/app/data/library` on both `alice-web` and
  `alice-agent` so refreshes survive deploys. Without it the refresh still works but resets to the
  image copy on each deploy. A deploy with a newer library replaces an older refreshed copy.
- Library rebuild 2026-12-14/15: the 138 sets with fewer than 3 looks scoring 6+ were rebuilt with
  `grade.ts --improve --fill` (Gemini 3.5 Flash-Lite builds, DeepSeek V4.1 Flash grades via OpenCode
  Go). Sets with 3 servable looks went from 111 to 207 of 249; 27 still have fewer than 2 (mostly
  formal and business occasions) and build live. 699 new looks built, 240 kept-worthy, 449 rejected.
  Cost: $1.80 Gemini plus about $1.42 of Go usage.

## Useful facts

- Stack: LiveKit Agents JS, Gemini Live voice "Achernar", server-side turn detection
  (`realtime_llm`), NON_BLOCKING tools with WHEN_IDLE/SILENT response scheduling
  (`src/agent/patches.ts`), Tavus avatar. Node runs the TypeScript directly; tests are
  `node --test tests/` (full suite takes 6–18 minutes; one weather timing test is flaky under load).
- EasyPanel CLI `easypanel` and its token live on the MacBook Pro, not necessarily here.
- `ALICE_LIVE_KEY` in `.env.local` is rejected by Google's model-list endpoint; `GOOGLE_API_KEY` works.
