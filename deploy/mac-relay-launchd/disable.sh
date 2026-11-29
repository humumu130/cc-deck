#!/bin/zsh
# #76 relay 系统服务化：摘除 launchd 服务（不删数据/不动桌面壳的内嵌 relay 能力）。
# 停用后：下次启动 CC Deck 桌面端，壳照常自拉内嵌 relay（回到服务化前的模式）。
set -euo pipefail

LABEL="online.humumu.ccdeck.relay"
UID_N=$(id -u)
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"

launchctl bootout "gui/$UID_N/$LABEL" 2>/dev/null || echo "（本就未注册）"
rm -f "$PLIST"
# C-b 联动（DEV-76/A2，审查 P2-6）：显式关服务＝撤回退出挽留的已记选择——偏好不清，
# 记住的 keep=true 会在下次退出时把刚关掉的服务又静默开回去（与设置卡停用分支同语义）
rm -f "$HOME/.cc-deck/desktop-exit-pref.json" "$HOME/.cc-deck-m2/desktop-exit-pref.json"
echo "✓ 已停用 relay 系统服务并清理 plist（退出挽留偏好一并撤回）"
echo "  端口现在谁在听：lsof -i :${CCR_PORT:-8787} -sTCP:LISTEN"
