#!/usr/bin/env bash
# 进程树 CPU 预算矩阵：每个 (renderer × track) 单独一次 launch，互不污染。
#
# 为什么不能一次 launch 跑三个 track：探针的 TRACKS 循环共用同一个 browser 进程，
# 前一个 track 的终端 tab 会留着（writer 停了但 buffer/deco 表都在），后一个 track
# 的窗口里会带上「前面几个 tab 的闲置成本」。CPU 预算要干净的分母，所以一 combo
# 一 launch。代价是 6 次冷启动（约 3 分钟/次），换来的是窗口内只有被测负载。
#
# 用法：bash self-test/run-cpu-budget-matrix.sh [shot-dir]
# 产物：<shot-dir>/stress-{dom,webgl}-full-{off,stream,deco}.json + 截图
set -u

SHOT_DIR="${1:-self-test/2026-11-20-cpu-budget-shots}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE" || exit 3
mkdir -p "$SHOT_DIR"

# 同一时刻只允许一个实例：并发会让 CPU 口径完全失真。
# 只认真正的 electron 进程（comm == electron 且 cmdline 带 remote-debugging-port）：
# 用 pgrep -f 会被自己的 `bash -c '... remote-debugging-port ...'` 包装进程骗到（实测踩过）。
busy () {
  ps -eo comm=,args= | awk '$1=="electron" && /remote-debugging-port/' | grep -q .
}

list_busy () {
  ps -eo pid=,etime=,args= | awk '$3 ~ /electron$/ && /remote-debugging-port/' | cut -c1-150
}

# 等到空闲（最多 timeout 秒），返回 0 = 空闲
wait_idle () {
  local limit="${1:-180}" i=0
  while [ "$i" -lt "$limit" ]; do
    if ! busy; then return 0; fi
    sleep 5
    i=$((i + 5))
  done
  return 1
}

if busy; then
  echo "已有 electerm 实例在跑（CPU 口径要求单实例），等待最多 180s："
  list_busy
  if ! wait_idle 180; then
    echo "ERROR: 等待超时，放弃本轮（不同并发实例一起采样，数字没有意义）"
    exit 5
  fi
  echo "已空闲，继续。"
fi

run_combo () {
  local R="$1" T="$2" SC="$3"
  echo ""
  echo "############ combo renderer=$R track=$T scenarios=$SC ############"
  # 每个 combo 开跑前再确认一次空闲：中途被别人插进来会毁掉这一组
  if busy; then
    echo "WARN: combo $R/$T 开跑前发现已有实例，等待中："
    list_busy
    if ! wait_idle 180; then
      echo "SKIP: combo $R/$T 因并发实例放弃（不采污染数据）"
      return 0
    fi
  fi
  QA_RENDERERS="$R" QA_TRACKS="$T" QA_SCENARIOS="$SC" QA_REPORT_SUFFIX="-$T" \
    timeout 1200 bash self-test/run-highlight-track-stress.sh "$SHOT_DIR" full
  local rc=$?
  echo "############ combo renderer=$R track=$T rc=$rc ############"
  if [ "$rc" -ne 0 ]; then echo "WARN: combo $R/$T returned $rc（继续跑下一组，报告里会体现）"; fi
  return 0
}

RC=0
for R in dom webgl; do
  # S1：off / stream 两档 + S4 同一次 launch（S1 在前，窗口分开打点）
  run_combo "$R" off "S1,S4" || RC=1
  run_combo "$R" stream "S1,S4" || RC=1
  # S4 的 deco 档（S1 的 deco 不在本轮交付范围）
  run_combo "$R" deco "S4" || RC=1
done

echo ""
echo "=== cpu-budget matrix done, RC=$RC ==="
ls -lt "$SHOT_DIR"/*.json 2>/dev/null | head -10
exit "$RC"
