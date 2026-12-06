// DEV-198 S3-R1 测试资产：云桥子进程壳。把 cloud-bridge 的 startCloudServer 跑在
// 独立真进程里，供 harness 做「进程 kill → 复拉」级场景（S3 云桥重启）与
// /health 设备计数（僵尸/重复链断言）——进程内 close() 只验优雅关停，验不了
// kill -9 后的内核 RST 连坐与端口释放竞态。
// 用法：tsx dev198-bridge-proc.ts <port> <token>；就绪后打印 BRIDGE-READY 一行。
// SIGTERM=优雅关停（close 后退 0）；SIGKILL 由 harness 直接下手（本进程不处理）。
import { startCloudServer } from "../../cloud-bridge/src/index.js";

const port = Number(process.argv[2] ?? "0");
const token = process.argv[3] ?? "dev198-bridge-token";
if (!Number.isInteger(port) || port <= 0 || !token) {
  console.error("usage: dev198-bridge-proc.ts <port> <token>");
  process.exit(2);
}
const srv = startCloudServer(port, token);
console.log(`BRIDGE-READY port=${srv.port}`);
process.on("SIGTERM", () => {
  void srv.close().then(
    () => process.exit(0),
    () => process.exit(0),
  );
});
