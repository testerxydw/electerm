#!/usr/bin/env bash
# 高亮双轨（stream 流式改写 / decoration 渲染期着色）性能对比 CDP 实机探针启动器
#
# 公平性：DOM / WebGL 各起一次干净的 electerm（各自独立 HOME/XDG_CONFIG_HOME/DATA_PATH/TMPDIR），
# 每次实例内两轨共用同一语料 / 视口 / 渲染器，预热 ≥3s、采样 ≥5 次。
# 血泪纪律：
#   - 独立 TMPDIR：app/lib/single-instance.js 的锁 socket 在 app.getPath('temp')（=/tmp），
#     用户可能开着打包版 electerm，不隔离会被判第二实例静默 quit（端口通但无 page target）。
#   - env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS：workbuddy 沙箱注入 ELECTRON_RUN_AS_NODE=1
#     会让 Electron 退化成 node。
#   - setsid 让 electerm 独立进程组，退出用 kill -- -PID 连子进程一起收；不用宽泛 pkill，
#     绝不误杀用户正式版 electerm。
#   - 动态 CDP 端口 + xvfb-run -a 动态 DISPLAY。
#   - 不回看的日志进 /dev/null（AGENTS.md §3）。
#
# 用法：bash self-test/run-highlight-track-benchmark.sh [shot-dir] [quick|full]
#   quick = 每场景 1 次采样（冒烟用）；full = 每场景 5 次采样（默认）
set -u

SHOT_DIR="${1:-self-test/2026-11-20-highlight-benchmark-shots}"
MODE="${2:-full}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

PROBE="self-test/highlight-track-benchmark-cdp-probe.js"
ELECTRON="$HERE/node_modules/electron/dist/electron"
APP_JS="$HERE/work/app/app.js"

for f in "$ELECTRON" "$APP_JS" "$HERE/$PROBE"; do
  if [ ! -e "$f" ]; then echo "ERROR missing: $f"; exit 3; fi
done

mkdir -p "$SHOT_DIR"

# 动态端口：让 node 选一个空闲端口，避免与用户实例/并行探针冲突。
pick_port () {
  node -e 'const n=require("net");const s=n.createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'
}

run_one () {
  local RENDERER="$1"
  local PORT
  PORT="$(pick_port)"
  local D
  D="$(mktemp -d /tmp/electerm-hlbench-XXXXXX)"
  mkdir -p "$D/home" "$D/config" "$D/data" "$D/tmp"

  # 动态 DISPLAY 由 xvfb-run -a 自动挑空闲 display；GPU 标志按渲染器切换。
  local GPU_FLAGS
  if [ "$RENDERER" = "webgl" ]; then
    # WebGL 轮：开启 SwiftShader 软件 GL，让 addon-webgl 真激活（有 canvas 渲染层）。
    GPU_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist"
  else
    GPU_FLAGS="--disable-gpu"
  fi

  echo "=== renderer=$RENDERER port=$PORT isolated=$D ==="
  setsid env \
    HOME="$D/home" XDG_CONFIG_HOME="$D/config" DATA_PATH="$D/data" TMPDIR="$D/tmp" \
    xvfb-run -a -s "-screen 0 1600x1000x24" \
    env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    "$ELECTRON" "$APP_JS" --no-sandbox $GPU_FLAGS \
    --enable-precise-memory-info \
    --remote-debugging-port="$PORT" --window-size=1600,1000 \
    >/dev/null 2>&1 &
  local PGID=$!

  cleanup_one () {
    echo "--- cleanup renderer=$RENDERER (pgid $PGID) ---"
    kill -TERM -- "-$PGID" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$PGID" 2>/dev/null || true
    # 兜底：只杀带本轮唯一动态端口的进程，绝不误伤用户正式版实例。
    pkill -9 -f "remote-debugging-port=$PORT" 2>/dev/null || true
    /usr/bin/rm -rf -- "$D"
  }
  trap cleanup_one EXIT

  echo "waiting for debug port $PORT ..."
  local ready=0
  for i in $(seq 1 45); do
    if curl -s "http://127.0.0.1:$PORT/json" >/dev/null 2>&1; then ready=1; echo "port ready after ${i}s"; break; fi
    if ! kill -0 "$PGID" 2>/dev/null; then echo "ERROR: electerm exited early (renderer=$RENDERER)"; trap - EXIT; cleanup_one; return 3; fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then echo "ERROR: debug port timeout (renderer=$RENDERER)"; trap - EXIT; cleanup_one; return 4; fi
  # 给渲染进程一点时间让 window.store / refs 就绪（探针内部还会 waitFor）。
  sleep 3

  echo "running probe: renderer=$RENDERER mode=$MODE ..."
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    node "$HERE/$PROBE" "$PORT" "$HERE/$SHOT_DIR" "$RENDERER" "$MODE"
  local RC=$?
  trap - EXIT
  cleanup_one
  return $RC
}

RC_ALL=0
# QA_ONLY_RENDERER=dom|webgl 可只跑一轮（诊断/补数据用；默认两轮都跑）。
if [ "${QA_ONLY_RENDERER:-}" = "dom" ] || [ "${QA_ONLY_RENDERER:-}" = "webgl" ]; then
  run_one "$QA_ONLY_RENDERER" "$MODE" || RC_ALL=1
else
  run_one dom "$MODE" || RC_ALL=1
  run_one webgl "$MODE" || RC_ALL=1
fi

echo "=== benchmark all done, RC_ALL=$RC_ALL ==="
exit "$RC_ALL"
