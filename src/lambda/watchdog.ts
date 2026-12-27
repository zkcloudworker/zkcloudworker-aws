import { MessageChannel, Worker } from "node:worker_threads";

// CRITICAL-4(b) + LOW-2: Capture worker_threads & pid at module load BEFORE any untrusted agent runs.
// Spawns an isolated V8 OS thread that unconditionally SIGKILLs the Lambda process after `timeoutMs`
// if armed — immune to main-thread Promise/https/LambdaClient hooks or synchronous busy loops.
const SavedWorker = Worker;
const SavedMessageChannel = MessageChannel;
const savedPid = process.pid;

const WATCHDOG_THREAD_SOURCE = `
const { workerData } = process.getBuiltinModule("node:worker_threads");
const { pid, port } = workerData;
let timer = undefined;
port.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.cmd === "arm") {
    if (timer !== undefined) clearTimeout(timer);
    const ms = typeof msg.ms === "number" && Number.isFinite(msg.ms) && msg.ms > 0 ? msg.ms : 22000;
    timer = setTimeout(() => {
      try { process.kill(pid, "SIGKILL"); } catch {}
      process.exit(0);
    }, ms);
  } else if (msg.cmd === "disarm") {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    try { port.close(); } catch {}
    process.exit(0);
  }
});
`;

export interface HardKillWatchdog {
  arm: (timeoutMs: number) => void;
  disarm: () => void;
}

export function createHardKillWatchdog(): HardKillWatchdog {
  const { port1, port2 } = new SavedMessageChannel();
  const postToWatchdog = port1.postMessage.bind(port1);
  const closePort1 = port1.close.bind(port1);
  const worker = new SavedWorker(WATCHDOG_THREAD_SOURCE, {
    eval: true,
    execArgv: [],
    workerData: { pid: savedPid, port: port2 },
    transferList: [port2],
  });
  const terminateWorker = worker.terminate.bind(worker);
  worker.unref();
  port1.unref();
  let disarmed = false;

  return {
    arm(timeoutMs: number): void {
      if (disarmed) return;
      try {
        postToWatchdog({ cmd: "arm", ms: timeoutMs });
      } catch {}
    },
    disarm(): void {
      if (disarmed) return;
      disarmed = true;
      try {
        postToWatchdog({ cmd: "disarm" });
      } catch {}
      try {
        closePort1();
      } catch {}
      try {
        terminateWorker().catch(() => {});
      } catch {}
    },
  };
}
