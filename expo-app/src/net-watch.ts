// S2-A1（DEV-75 W1·R1 根修）：网络事件源薄封装——store 的唯一 expo-network 触点。
// 设计约束（为什么不是顶层 import）：store.ts 被 node 直跑测试桩层加载
//（scripts/test-lanfix-wsurl.ts 等 registerHooks 家族），桩基名单外的 expo 包会走
// 真解析——expo-network 的 JS 侧顶层 requireNativeModule 在无原生绑定环境直接抛，
// 会炸掉全部既有 store 导入链。动态 require＋整体 try/catch：原生模块在场
//（真机/模拟器）订阅成功；不在场（node 桩环境/极端降级）返回 null，行为回落
// 旧口径（55s 看门狗），加载链零波及。
export interface NetStateEvent {
  type?: string; // NetworkStateType（"WIFI"/"CELLULAR"/"NONE"/…），undefined=未知
  isConnected?: boolean; // NONE/UNKNOWN 恒 false；注意可能 undefined（部分平台不报）
}

// 订阅网络状态变化。返回退订函数；无事件源（包缺失/原生层不可用）返回 null。
export function subscribeNetEvents(onEvent: (s: NetStateEvent) => void): (() => void) | null {
  try {
    // Metro/tsx 均按字面量静态解析 require；真机路径=expo-network 原生模块
    const Network = require("expo-network") as {
      addNetworkStateListener: (l: (e: NetStateEvent) => void) => { remove: () => void };
    };
    const sub = Network.addNetworkStateListener(onEvent);
    return () => {
      try { sub.remove(); } catch { /* 原生层偶发：退订尽力而为 */ }
    };
  } catch {
    return null; // 无事件源：静默降级（测试桩环境/未装包），不阻断 store 加载
  }
}
