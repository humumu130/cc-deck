import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DARK, LIGHT, type ThemeColors } from "./theme";
import { store } from "./store";

type Mode = "dark" | "light";

interface ThemeCtx {
  c: ThemeColors;
  mode: Mode;
  toggle: () => void;
}

// V8 默认深色：无已存偏好时直接进入原型的蓝紫深色壳；AsyncStorage 中已有偏好照旧。
const Ctx = createContext<ThemeCtx>({ c: DARK, mode: "dark", toggle: () => {} });

// W2-7（borrow-wave2 §2 D4「主题配置全端生效」）：relay settings.theme 是用户显式
// 选择的唯一事实源。接入序＝先读 AsyncStorage（首帧本地渲染防闪烁）→ SNAPSHOT 到达
// 对齐已表态值 → SETTINGS_UPDATED 即时跟随他端切换。只同步显式选择（toggle 上报），
// 不跟随系统；relay 未表态（null/旧 relay 缺键）不动本地。本地刚写过 4s 窗内远端
// 值不回踩（自己的回声/迟到快照不抢用户刚选的值）。
let themeLocalWriteAt = 0;

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<Mode>("dark");
  useEffect(() => {
    void AsyncStorage.getItem("ccr_theme").then((v) => {
      if (v === "light" || v === "dark") setMode(v);
    });
    const off = store.subscribe(() => {
      const t = store.getSnapshot().empHome?.theme;
      if (t !== "dark" && t !== "light") return; // 未表态/旧 relay：本地默认不动
      if (Date.now() - themeLocalWriteAt < 4000) return; // 回声/迟快照竞速窗
      setMode((m) => {
        if (m === t) return m;
        void AsyncStorage.setItem("ccr_theme", t);
        return t;
      });
    });
    // DEV-72 P2-1 返修：store.subscribe 返回 `() => boolean`（listeners.delete 的回执），
    // 直接 return 不符 EffectCallback（Destructor 只认 void）——包一层 void 化
    return () => { off(); };
  }, []);
  const toggle = () => {
    const next = mode === "dark" ? "light" : "dark";
    themeLocalWriteAt = Date.now();
    void AsyncStorage.setItem("ccr_theme", next);
    setMode(next);
    try { store.themeSet(next); } catch { /* 未连接/旧 relay：本地已生效，弱一致不阻断 */ }
  };
  const value = useMemo(() => ({ c: mode === "dark" ? DARK : LIGHT, mode, toggle }), [mode]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useTheme = () => useContext(Ctx);

// StyleSheet 工厂 -> 随主题重建的样式（factory 须为模块级稳定引用）
export function useThemeStyles<T>(factory: (c: ThemeColors) => T): T {
  const { c } = useTheme();
  return useMemo(() => factory(c), [c]);
}
