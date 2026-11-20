#!/usr/bin/env bash
# 「干净窗口」重跑器：对每个 combo 反复重跑，直到采样器自证窗口内没有并发实例。
#
# 为什么需要它：eng-stream-opt 会不定时起 electerm 实例做 A/B，人工约定窗口不可靠。
# 采样器每一拍会检测「别的 PGID 里带 --remote-debugging-port 的 electron」，写进
# 报告 data.procTree.windows[*].foreignMax。本脚本只接受 foreignMax === 0 的那一次，
# 否则自动重跑（最多 ATTEMPTS 次），从机制上排除「并发把两边的数一起弄脏」。
#
# 用法：bash self-test/run-cpu-budget-clean.sh [shot-dir]
set -u

SHOT_DIR="${1:-self-test/2026-11-20-cpu-budget-shots}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE" || exit 3
mkdir -p "$SHOT_DIR"
ATTEMPTS="${ATTEMPTS:-4}"

busy () { ps -eo comm=,args= | awk '$1=="electron" && /remote-debugging-port/' | grep -q . ; }
list_busy () { ps -eo pid=,etime=,args= | awk '$3 ~ /electron$/ && /remote-debugging-port/' | cut -c1-130; }

wait_idle () {
  local limit="${1:-240}" i=0
  while [ "$i" -lt "$limit" ]; do
    if ! busy; then return 0; fi
    sleep 5
    i=$((i + 5))
  done
  return 1
}

# 检查一份报告是否「干净」：launch 窗口必须存在且 foreignMax === 0，采样拍数 > 0
check_clean () {
  local R="$1" T="$2"
  node -e '
const fs = require("fs")
const [f] = process.argv.slice(1)
if (!fs.existsSync(f)) { console.log("MISSING"); process.exit(1) }
let j
try { j = JSON.parse(fs.readFileSync(f, "utf8")) } catch (e) { console.log("BADJSON"); process.exit(1) }
const pt = j.data && j.data.procTree
if (!pt || !pt.windows) { console.log("NOPROCTREE"); process.exit(1) }
const w = pt.windows.launch
if (!w || !w.ok) { console.log("NOLAUNCHWIN"); process.exit(1) }
if (w.samples < 5) { console.log("FEWSAMPLES:" + w.samples); process.exit(1) }
if (w.foreignMax !== 0) { console.log("FOREIGN:" + JSON.stringify(w.foreignPorts)); process.exit(1) }
console.log("CLEAN")
' "$SHOT_DIR/stress-$R-full-$T.json"
}

RC=0
while read -r R T SC; do
  [ -z "${R:-}" ] && continue
  ok=0
  # 已有干净报告就跳过（不重复烧时间）
  pre="$(check_clean "$R" "$T")"
  if [ "$pre" = "CLEAN" ]; then
    echo ""
    echo "######## [$R/$T] 已有干净报告，跳过 $(date +%H:%M:%S) ########"
    continue
  fi
  echo "######## [$R/$T] 现有报告状态: $pre —— 需要重跑"
  for a in $(seq 1 "$ATTEMPTS"); do
    echo ""
    echo "######## [$R/$T] attempt $a/$ATTEMPTS (scenarios=$SC) $(date +%H:%M:%S) ########"
    if busy; then
      echo "已有实例，先等（最多 240s）："; list_busy
      if ! wait_idle 240; then echo "WARN: 等待超时，仍开跑（结果会因 foreign>0 被丢弃）"; fi
    fi
    QA_RENDERERS="$R" QA_TRACKS="$T" QA_SCENARIOS="$SC" QA_REPORT_SUFFIX="-$T" \
      timeout 1200 bash self-test/run-highlight-track-stress.sh "$SHOT_DIR" full
    verdict="$(check_clean "$R" "$T")"
    echo "######## [$R/$T] attempt $a verdict: $verdict"
    if [ "$verdict" = "CLEAN" ]; then ok=1; break; fi
    echo "---- 该组不干净（$verdict），2s 后重跑 ----"
    sleep 2
  done
  if [ "$ok" -ne 1 ]; then echo "!!! [$R/$T] $ATTEMPTS 次仍未拿到干净窗口"; RC=1; fi
done <<'COMBOS'
dom off S1,S4
dom stream S1,S4
dom deco S4
webgl off S1,S4
webgl stream S1,S4
webgl deco S4
COMBOS

echo ""
echo "=== clean matrix done RC=$RC $(date +%H:%M:%S) ==="
node self-test/cpu-budget-report.mjs "$SHOT_DIR" || true
exit "$RC"
