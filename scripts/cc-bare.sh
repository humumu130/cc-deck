#!/usr/bin/env bash
# cc-bare —— 干净 env 裸跑 helper（ccrenv-bare-harden，2026-12-04）
#
# 语义：exec 前把继承 env 里【全部】CCR_* 键剥掉，再经 env(1) exec 给定命令。用于
# 测试/跑验的「裸跑基线」：worker 会话 env 常带外层 CCR_* 泄漏（实测 10+ 只，含指向
# 生产数据目录的行为转向键），泄漏值命中即改测试所见行为——裸跑基线失真。口径详见
# docs/test-port-allocation.md 约定 5。
#
# 用法：
#   scripts/cc-bare.sh <command> [args...]                  # 剥全部 CCR_* 后直跑
#   scripts/cc-bare.sh CCR_X=1 CCR_Y=2 <command> [args...]  # 剥后再显式设回（前导 KEY=VAL
#                                                           #  由 env(1) 原生解析，同款语义）
#
# 只做这一件事：不改 CWD、不追加其他 env、无额外输出（usage 错误分支走 stderr）。
# 兼容 macOS 自带 bash 3.2（不用数组/空数组直展等 4.x 特性）。
# 与 env(1) 同构的固有限制：命令名含 `=` 会被当赋值、以 `-` 开头会被 env 选项解析
# 吃掉（BSD env 的 `--` 终止符不兼容赋值形态，无法根治）；只传赋值不传命令时按
# env(1) 语义打印修改后 env。实战命令不命中这些面。
# 内部变量 _cc_bare_ 前缀防与继承导出键撞名（撞名=条件性改写非 CCR 键，审查 P1-1）。

set -euo pipefail

_cc_bare_usage() {
  echo "usage: scripts/cc-bare.sh [KEY=VAL ...] <command> [args...]" >&2
  exit 64
}

[ $# -eq 0 ] && _cc_bare_usage

# ① 剥掉全部 CCR_*（前缀名列表展开一次成型，循环内 unset 不影响已取列表；
#    未导出的同名 shell 变量到不了子进程，一并剥掉属无害加严）
for _cc_bare_k in ${!CCR_@}; do
  unset "$_cc_bare_k"
done

# ② 直接经 env(1) exec：前导 KEY=VAL 由 env 原生应用（「剥后再显式设回」组合形态），
#    退出码即子命令退出码
exec env "$@"
