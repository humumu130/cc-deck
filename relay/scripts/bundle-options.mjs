// relay bundle 的 esbuild 参数单源（2026-10-10 A2 bundle 可复现守卫）：
// build-plugin.mjs（正式打包）与 rebuild-bundle.mjs（check-bundle-sync 重建对比）
// 共用同一份参数对象——参数一旦漂移，重建对比闸要么永远红要么形同虚设。
// 改打包参数只改这里，两处同时生效。
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const relayRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// 以下注释是参数的历史沿革（从 build-plugin.mjs 移入，改动前先读）：
export function bundleOptions(outfile, relayVersion) {
  return {
    entryPoints: [join(relayRoot, "src", "index.ts")],
    // absWorkingDir 钉死（2026-10-10 A2 实测发现）：bundle 内 node_modules 的模块路径
    // 注解是相对 esbuild 工作目录记的，不钉则「同一份源码从不同 cwd 打包字节不同」
    // （从仓库根跑注解成 relay/node_modules/…、从 relay/ 跑是 node_modules/…）——
    // 历史部署位 bundle 均由 relay/ cwd 所出，故钉 relayRoot 保持逐字节兼容
    absWorkingDir: relayRoot,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node18", // #17（2026-09-10）：内嵌 relay 真实下限=18（源码用 top-level await + 全局 fetch，node14 转译救不了）；老 Node 由壳侧 err 引导升级（见 main.rs EMBEDDED_RELAY_ERR）
    outfile,
    // better-sqlite3 是原生模块（.node 二进制）不可内联：bundle 进 ESM 后其运行时
    // 依赖 __dirname 相对寻址，在 ESM 语境未定义 → 任何环境首次 boot 即炸
    // （2026-10-07 部署单沙盒首 boot 实锤，v11 时代崩点=bindings 包；E1 v13 改
    // lib/binding.js 自解）。运行时从 bundle 同目录 node_modules 解析——插件/桌面
    // 两形态发布都须随包携带 node_modules 内 better-sqlite3 运行时闭包：
    // lib + package.json + prebuilds/<构建机平台>.node（E1 v13 N-API 形态，
    // bindings/file-uri-to-path 已出闭包——gatherClosure 见 build-plugin.mjs 2b）
    external: ["bufferutil", "utf-8-validate", "better-sqlite3"],
    // tauritrust R1（A 审 P1 连带）：define 单处合并——原两处 define 重复键（tauritrust
    // 加的 CCR_RELAY_VERSION 在前、CC_DECK_PLUGIN 在后）JS 对象后者覆盖前者=烙印 define
    // 恒失效（产物 grep CCR_RELAY_VERSION 命中的是未替换源码字面量，实锤）。合并后两键
    // 同 define（烙印=拼盘守卫三指纹之一，build-plugin 读 VERSION 传入；rebuild 同参
    // 重建保持字节一致闸）。
    define: {
      "process.env.CC_DECK_PLUGIN": '"1"',
      ...(relayVersion ? { "process.env.CCR_RELAY_VERSION": JSON.stringify(relayVersion) } : {}),
      // ABI 烙印（DEV-39 清单3 / arch R-7 根因面）：构建机 node 档位烙进 bundle——
      // 运行时 src/build-info.ts 自比对（process.versions vs 烙印），mismatch=11-24
      // 恒降级事故形态当场报警（/health + patrol + boot 横幅三面）。参数单源在此：
      // build-plugin 与 rebuild-bundle 同参重建字节一致闸不破（同机同值恒等）。
      "process.env.CCR_BUILD_NODE_VERSION": JSON.stringify(process.versions.node),
      "process.env.CCR_BUILD_NODE_ABI": JSON.stringify(process.versions.modules),
      "process.env.CCR_BUILD_PLATFORM": JSON.stringify(`${process.platform}-${process.arch}`),
    },
    // banner 里不声明 createRequire 标识符——源码（如 cli-path.ts）静态 import { createRequire }
    // 时 esbuild 会原样保留该 import，banner 再 import 一份 = 重复声明 SyntaxError，
    // 整个 bundle 起不来（2026-09-16 事故）。动态取用无标识符冲突
    banner: { js: "const require = (await import('node:module')).createRequire(import.meta.url);" },
    logLevel: "info",
  };
}
