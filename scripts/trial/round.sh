#!/bin/bash
# Runs a round of simulated calls one after another (free key, no avatar, fake media), then reviews them.
# usage: scripts/trial/round.sh <label> <full calls> <short calls> <slow-talker calls> <reveal calls>
cd "$(dirname "$0")/../.." || exit 1
export GOOGLE_TRYON_API_KEY= TRIAL_ENV=${TRIAL_ENV-.env.free} HARNESS_SYNTH_MEDIA=1 HARNESS_INTERNAL_TEST=1 HARNESS_CHANNEL=${HARNESS_CHANNEL-chrome} ALICE_DEBUG_WIRE=1
for s in fullcall:$2 consider:$3 slowtalker:$4 reveal:$5; do
  n=${s#*:}; name=${s%:*}; [ "${n:-0}" -gt 0 ] || continue
  scripts/trial/trial.sh "$1-$name" 3110 gemini-4-live - "$n" "data/scen/$name.wav" > /dev/null 2>&1
  node scripts/trial/review.mjs $(cat "data/trial/$1-$name-rooms.txt")
done
