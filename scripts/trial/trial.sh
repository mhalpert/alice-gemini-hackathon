#!/bin/bash
# usage: scripts/trial/trial.sh <label> <port> <model> <thinking|-> <runs> [audio.wav]
# Starts an isolated local web server + agent (own agent name, avatar off), plays N scripted
# calls through the harness, then stops both. Output goes to data/trial/.
# Env passed through: ALICE_BAG_GUARD=0 (guard off), ALICE_LIVE_NO_SCHEDULING=1.
label=$1; port=$2; model=$3; think=$4; runs=$5; audio=$6
cd "$(dirname "$0")/../.." || exit 1
S=data/trial; mkdir -p $S
E=.env.local
export ALICE_AGENT_NAME=alice-trial-$label
# Scripted calls tick the call page's "Internal testing" switch: no Tavus avatar, and fake try-on
# images, scenes and video (no credits spent on them). Real ones: HARNESS_INTERNAL_TEST=0 scripts/trial/trial.sh ...
export HARNESS_INTERNAL_TEST=${HARNESS_INTERNAL_TEST-1}
# Optional extra env file loaded after .env.local, e.g. a free-tier key: TRIAL_ENV=.env.free
EXTRA=${TRIAL_ENV:+--env-file=$TRIAL_ENV}
[ "$think" != "-" ] && export ALICE_LIVE_THINKING=$think
PORT=$port node --env-file=$E $EXTRA server.ts > $S/$label-web.log 2>&1 & web=$!
ALICE_MODEL_LIVE=$model node --env-file=$E $EXTRA src/agent/worker.ts dev > $S/$label-agent.log 2>&1 & agent=$!
sleep 12
node scripts/harness/run-call.ts --url http://localhost:$port --runs $runs ${audio:+--audio $audio} > $S/$label-harness.txt 2>&1
echo "$label harness exit $?"
kill $web $agent 2>/dev/null
grep -o "alice-[0-9a-f]\{10\}" $S/$label-harness.txt | sort -u > $S/$label-rooms.txt
