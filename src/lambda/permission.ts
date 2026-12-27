import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertPathInside,
  assertValidDeveloper,
  assertValidRepo,
} from "../storage/files.js";
import { serializeSafeJson, timingSafeStringEqual } from "../api/job-auth.js";

const EFS_CACHE_ROOT = "/mnt/efs/cache";
const EFS_TENANT_CACHE_ROOT = "/mnt/efs/cache/tenants";
const EFS_WORKER_ROOT = "/mnt/efs/worker";

// R9 CRITICAL-2 + P8: Keep DFST first-party agents on /mnt/efs/cache while isolating every
// non-DFST tenant agent to its own /mnt/efs/cache/tenants/<developer>/<repo> directory.
export function resolveWorkerCacheDir(developer: string, repo: string): string {
  const safeDeveloper = assertValidDeveloper(developer);
  const safeRepo = assertValidRepo(repo);
  if (safeDeveloper === "DFST") {
    return EFS_CACHE_ROOT;
  }
  return assertPathInside(
    EFS_TENANT_CACHE_ROOT,
    path.join(EFS_TENANT_CACHE_ROOT, safeDeveloper, safeRepo)
  );
}

export async function ensureWorkerCacheDir(
  developer: string,
  repo: string
): Promise<string | undefined> {
  if (!existsSync(EFS_CACHE_ROOT)) {
    return undefined;
  }
  const target = resolveWorkerCacheDir(developer, repo);
  if (developer !== "DFST") {
    await fs.mkdir(target, { recursive: true });
  }
  return realpathSync(target);
}

// R9 CRITICAL-2 + HIGH-1: Build Node 26 --permission --allow-worker args (ZERO --allow-child-process,
// ZERO --allow-addons) with reads restricted strictly to this agent's EFS directory & runtime roots,
// and writes restricted strictly to private realChildTmpDir + this agent's isolated cache directory.
export function buildWorkerPermissionArgs(params: {
  developer: string;
  repo: string;
  realTempDir: string;
  realChildTmpDir: string;
  realRunnerPath: string;
  entryModuleUrl: string;
  realCacheDir?: string;
}): string[] {
  const safeDeveloper = assertValidDeveloper(params.developer);
  const safeRepo = assertValidRepo(params.repo);
  const realTaskRoot = realpathSync(
    process.env.LAMBDA_TASK_ROOT ?? process.cwd()
  );
  const realModuleFile = realpathSync(fileURLToPath(params.entryModuleUrl));
  const realModuleDir = path.dirname(realModuleFile);
  const realNodeRoot = realpathSync(
    path.dirname(path.dirname(process.execPath))
  );

  const readRoots = new Set<string>([
    params.realTempDir,
    realTaskRoot,
    realModuleDir,
    realNodeRoot,
  ]);
  const writeRoots = new Set<string>([params.realChildTmpDir]);

  for (const sysDir of ["/var/runtime", "/opt", "/etc"]) {
    if (existsSync(sysDir)) {
      const realSys = realpathSync(sysDir);
      readRoots.add(realSys);
      if (realSys !== sysDir) {
        readRoots.add(sysDir);
      }
    }
  }

  const agentDir = assertPathInside(
    EFS_WORKER_ROOT,
    path.join(EFS_WORKER_ROOT, safeDeveloper, safeRepo)
  );
  if (existsSync(agentDir)) {
    readRoots.add(realpathSync(agentDir));
  }

  let resolvedCacheDir = params.realCacheDir;
  if (!resolvedCacheDir && existsSync(EFS_CACHE_ROOT)) {
    const candidateCache = resolveWorkerCacheDir(safeDeveloper, safeRepo);
    if (existsSync(candidateCache)) {
      resolvedCacheDir = realpathSync(candidateCache);
    }
  }
  if (resolvedCacheDir) {
    readRoots.add(resolvedCacheDir);
    writeRoots.add(resolvedCacheDir);
  }

  return [
    "--permission",
    "--allow-worker",
    ...Array.from(readRoots).map((r) => `--allow-fs-read=${r}`),
    ...Array.from(writeRoots).map((w) => `--allow-fs-write=${w}`),
    params.realRunnerPath,
    pathToFileURL(realModuleFile).href,
  ];
}

const ISOLATED_CHILD_RUNNER_SOURCE = `
import Module from "node:module";
import { existsSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const savedWriteSync = writeSync;
const savedCreateHmac = createHmac;
const savedExistsSync = existsSync;
const savedReadFileSync = readFileSync;
const savedRealpathSync = realpathSync;
const savedDefineProperty = Object.defineProperty;
const savedFreeze = Object.freeze;
const savedObjectCreate = Object.create;
const savedSetPrototypeOf = Object.setPrototypeOf;
const savedReflectConstruct = Reflect.construct;
const savedString = String;
const savedReallyExit =
  typeof process.reallyExit === "function"
    ? process.reallyExit.bind(process)
    : undefined;
const savedProcessExit = process.exit.bind(process);

const rawInput = savedReadFileSync(0, "utf8");
const nl = rawInput.indexOf("\\n");
if (nl !== 64) {
  throw new Error("Invalid isolated child stdin envelope");
}
const hmacKey = rawInput.slice(0, 64);
const payload = JSON.parse(rawInput.slice(65));
const [entryModuleUrl, exportFnName, allowedAgentDir] = process.argv.slice(2);

// R10 CRITICAL-2: Neutralize Node 26 --permission --allow-worker execArgv:[] escape BEFORE
// importing entryModuleUrl or any untrusted agent code. Only authentic o1js node-backend.js
// inside allowedAgentDir may be spawned as a Worker (inheriting parent --permission flags).
const realAllowedAgentPrefix =
  allowedAgentDir && allowedAgentDir.length > 0
    ? savedRealpathSync(allowedAgentDir) + path.sep
    : null;
const O1JS_BACKEND_SUFFIX =
  path.sep +
  "node_modules" +
  path.sep +
  "o1js" +
  path.sep +
  "dist" +
  path.sep +
  "node" +
  path.sep +
  "bindings" +
  path.sep +
  "js" +
  path.sep +
  "node" +
  path.sep +
  "node-backend.js";
const O1JS_DIST_SUFFIX =
  path.sep +
  "dist" +
  path.sep +
  "node" +
  path.sep +
  "bindings" +
  path.sep +
  "js" +
  path.sep +
  "node" +
  path.sep +
  "node-backend.js";

const wtBuiltin = process.getBuiltinModule("node:worker_threads");
const RealWorker = wtBuiltin.Worker;
const SafeWorker = function SafeWorker(filename, options) {
  if (!new.target) {
    throw new TypeError("Class constructor Worker cannot be invoked without new");
  }
  let targetPath;
  if (typeof filename === "string") {
    targetPath = filename.startsWith("file://")
      ? fileURLToPath(filename)
      : filename;
  } else if (filename instanceof URL && filename.protocol === "file:") {
    targetPath = fileURLToPath(filename);
  } else {
    throw new Error("SafeWorker: non-file Worker target is forbidden");
  }
  if (options !== undefined && options !== null) {
    if (typeof options !== "object") {
      throw new Error("SafeWorker: invalid Worker options");
    }
    if (
      options.eval ||
      options.stdin ||
      options.execArgv !== undefined ||
      options.env !== undefined
    ) {
      throw new Error("SafeWorker: eval/stdin/execArgv/env options are forbidden");
    }
  }
  if (!realAllowedAgentPrefix) {
    throw new Error("SafeWorker: Worker spawning is disabled for this execution");
  }
  const realTarget = savedRealpathSync(targetPath);
  if (
    !realTarget.startsWith(realAllowedAgentPrefix) ||
    !realTarget.endsWith(O1JS_BACKEND_SUFFIX)
  ) {
    throw new Error("SafeWorker: unauthorized Worker script: " + realTarget);
  }
  const o1jsPkgPath =
    realTarget.slice(0, -O1JS_DIST_SUFFIX.length) + path.sep + "package.json";
  let o1jsPkg;
  try {
    o1jsPkg = JSON.parse(savedReadFileSync(o1jsPkgPath, "utf8"));
  } catch {
    throw new Error("SafeWorker: unreadable o1js package.json");
  }
  if (o1jsPkg?.name !== "o1js") {
    throw new Error("SafeWorker: unexpected o1js package metadata");
  }
  const safeOpts = savedObjectCreate(null);
  if (options && "workerData" in options) {
    safeOpts.workerData = options.workerData;
  }
  return savedReflectConstruct(RealWorker, [realTarget, safeOpts], RealWorker);
};
savedSetPrototypeOf(SafeWorker.prototype, RealWorker.prototype);
savedSetPrototypeOf(SafeWorker, RealWorker);
savedDefineProperty(wtBuiltin, "Worker", {
  value: SafeWorker,
  writable: false,
  configurable: false,
});
Module.syncBuiltinESMExports();
try {
  savedFreeze(wtBuiltin);
} catch {}

// Lock dangerous builtin/module escape vectors (keeping node:module createRequire & worker_threads SafeWorker intact for o1js)
const BLOCKED_GET_BUILTIN = new Set([
  "vm",
  "node:vm",
  "v8",
  "node:v8",
  "inspector",
  "node:inspector",
  "inspector/promises",
  "node:inspector/promises",
  "child_process",
  "node:child_process",
]);
if (typeof process.getBuiltinModule === "function") {
  const origGetBuiltin = process.getBuiltinModule.bind(process);
  savedDefineProperty(process, "getBuiltinModule", {
    value: function (id) {
      const s = savedString(id);
      if (BLOCKED_GET_BUILTIN.has(s)) {
        throw new Error("process.getBuiltinModule blocked: " + s);
      }
      return origGetBuiltin(id);
    },
    writable: false,
    configurable: false,
  });
}
savedDefineProperty(process, "dlopen", {
  value: function () {
    throw new Error("process.dlopen is disabled");
  },
  writable: false,
  configurable: false,
});
for (const mk of [
  "syncBuiltinESMExports",
  "registerHooks",
  "register",
  "_load",
  "_extensions",
]) {
  if (mk in Module) {
    try {
      savedFreeze(Module[mk]);
    } catch {}
    try {
      savedDefineProperty(Module, mk, {
        value: Module[mk],
        writable: false,
        configurable: false,
      });
    } catch {}
  }
}
if (Module.prototype && "_compile" in Module.prototype) {
  try {
    savedDefineProperty(Module.prototype, "_compile", {
      value: Module.prototype._compile,
      writable: false,
      configurable: false,
    });
  } catch {}
}

const mod = await import(entryModuleUrl);
if (typeof mod[exportFnName] !== "function") {
  throw new Error("Missing child entry export: " + exportFnName);
}
const outcome = await mod[exportFnName](payload);
const body = mod.serializeSafeJson(outcome);
const mac = savedCreateHmac("sha256", hmacKey).update(body, "utf8").digest("hex");
savedWriteSync(3, mac + "\\n" + body, "utf8");
(savedReallyExit ?? savedProcessExit)(0);
`;

export async function runIsolatedChildCall<TPayload, TResult>(params: {
  developer: string;
  repo: string;
  entryModuleUrl: string;
  exportFnName: string;
  payload: TPayload;
  timeoutMs: number;
}): Promise<
  | { ok: true; value: TResult }
  | { ok: false; timedOut: boolean; error: string }
> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "zkcw-perm-child-"));
  const childTmpDir = path.join(tempDir, "tmp");
  const runnerPath = path.join(tempDir, "perm-runner.mjs");
  const hmacKey = crypto.randomBytes(32).toString("hex");
  try {
    await fs.mkdir(childTmpDir, { recursive: true });
    await fs.writeFile(runnerPath, ISOLATED_CHILD_RUNNER_SOURCE, "utf8");
    const realTempDir = realpathSync(tempDir);
    const realChildTmpDir = realpathSync(childTmpDir);
    const realRunnerPath = path.join(realTempDir, "perm-runner.mjs");
    const realCacheDir = await ensureWorkerCacheDir(
      params.developer,
      params.repo
    );
    const safeDeveloper = assertValidDeveloper(params.developer);
    const safeRepo = assertValidRepo(params.repo);
    const allowedAgentDir = assertPathInside(
      EFS_WORKER_ROOT,
      path.join(EFS_WORKER_ROOT, safeDeveloper, safeRepo)
    );
    const realAllowedAgentDir = existsSync(allowedAgentDir)
      ? realpathSync(allowedAgentDir)
      : "";
    const childArgs = [
      ...buildWorkerPermissionArgs({
        developer: safeDeveloper,
        repo: safeRepo,
        realTempDir,
        realChildTmpDir,
        realRunnerPath,
        entryModuleUrl: params.entryModuleUrl,
        realCacheDir,
      }),
      params.exportFnName,
      realAllowedAgentDir,
    ];
    const stdinData = hmacKey + "\n" + serializeSafeJson(params.payload);
    const proc = spawnSync(process.execPath, childArgs, {
      env: {
        ...process.env,
        TMPDIR: realChildTmpDir,
        HOME: realChildTmpDir,
      },
      input: stdinData,
      stdio: ["pipe", "inherit", "inherit", "pipe"],
      timeout: Math.max(1_000, params.timeoutMs),
      killSignal: "SIGKILL",
      maxBuffer: 10 * 1024 * 1024,
    });

    if (proc.error || proc.status !== 0) {
      const timedOut = (proc.error as any)?.code === "ETIMEDOUT";
      return {
        ok: false,
        timedOut,
        error: timedOut
          ? "error: isolated execution timed out"
          : "error: isolated execution child process failed",
      };
    }

    const fd3 = proc.output?.[3];
    const rawOut =
      fd3 instanceof Buffer
        ? fd3.toString("utf8")
        : typeof fd3 === "string"
        ? fd3
        : "";
    const nl = rawOut.indexOf("\n");
    if (nl !== 64) {
      return {
        ok: false,
        timedOut: false,
        error: "error: invalid isolated child response",
      };
    }
    const providedMac = rawOut.slice(0, 64);
    const body = rawOut.slice(65);
    const expectedMac = crypto
      .createHmac("sha256", hmacKey)
      .update(body, "utf8")
      .digest("hex");
    if (!timingSafeStringEqual(providedMac, expectedMac)) {
      return {
        ok: false,
        timedOut: false,
        error: "error: isolated child response authentication failed",
      };
    }
    return {
      ok: true,
      value: JSON.parse(body) as TResult,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
