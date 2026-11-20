#!/usr/bin/env bash
# stream 轨 A/B 批跑（S1 × 8 组 + S2 组合档），串行、每组独立实例与独立报告后缀。
# 只用现成启动器；本脚本不改隔离逻辑，只负责排队与命名。
set -u
DIR="self-test/2026-11-20-stream-opt-shots"
cd "$(dirname "$0")/.." || exit 1
mkdir -p "$DIR"
LOG="$DIR/ab-runs.log"
: > "$LOG"

run_s1 () {
  local name="$1"; local opts="$2"
  echo "=== [$(date +%H:%M:%S)] S1 $name opts=$opts ===" | tee -a "$LOG"
  QA_RENDERERS=dom QA_SCENARIOS=S1 QA_TRACKS=stream,off \
    QA_STREAM_OPTS="$opts" QA_REPORT_SUFFIX="-$name" \
    timeout 900 bash self-test/run-highlight-track-stress.sh "$DIR" full 2>&1 \
    | grep -E 'PASS|FAIL|renderer=|WARN' | tee -a "$LOG"
  echo "=== [$(date +%H:%M:%S)] S1 $name done rc=$? ===" | tee -a "$LOG"
}

run_s1 ctl1   '{}'
run_s1 merge  '{"mergeRuns":true}'
run_s1 reset  '{"singleReset":true}'
run_s1 cache  '{"lineCache":true}'
run_s1 fast   '{"noEscFastPath":true}'
run_s1 pref   '{"prefilter":true}'
run_s1 allon  '{"mergeRuns":true,"singleReset":true,"lineCache":true,"noEscFastPath":true,"prefilter":true}'
run_s1 ctl2   '{}'

echo "=== [$(date +%H:%M:%S)] S2 allon ===" | tee -a "$LOG"
QA_RENDERERS=dom QA_SCENARIOS=S2 QA_TRACKS=stream \
  QA_STREAM_OPTS='{"mergeRuns":true,"singleReset":true,"lineCache":true,"noEscFastPath":true,"prefilter":true}' \
  QA_REPORT_SUFFIX="-allon" \
  timeout 900 bash self-test/run-highlight-track-stress.sh "$DIR" full 2>&1 \
  | grep -E 'PASS|FAIL|renderer=|WARN' | tee -a "$LOG"
echo "=== [$(date +%H:%M:%S)] ALL DONE ===" | tee -a "$LOG"
