import { parentPort, workerData } from "node:worker_threads";
import { scanRime } from "./rime.mjs";

// 在 worker 里扫鼠须管的词库（rime.mjs 的 scanRime）：原本的词库有几百万词，在主进程里扫会把界面卡住几秒
try {
  parentPort.postMessage({ ok: true, result: scanRime(workerData.rimeDir) });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error?.stack ?? error) });
}
