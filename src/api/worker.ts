import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zkCloudWorker, Cloud } from "@silvana-one/prover";
import { Workers } from "../table/workers.js";
import { parse as parseDotenv } from "dotenv";
import {
  assertPathInside,
  assertValidDeveloper,
  assertValidRepo,
  assertValidVersion,
  isExist,
} from "../storage/files.js";
import {
  filterAgentEnv,
  LoadWorkerEnvResult,
} from "../storage/worker-env.js";
import { callLambdaSync } from "../lambda/lambda.js";
import { SupportedChain } from "./chain.js";
import { serializeSafeJson } from "./job-auth.js";

const WORKERS_TABLE = process.env.WORKERS_TABLE!;
const WORKERS_DIR_ROOT = process.env.LAMBDA_WORKERS_DIR || "/mnt/efs/worker";

// Capture intrinsics at module initialization
const savedObjectKeys = Object.keys;
const savedObjectEntries = Object.entries;
const savedObjectFreeze = Object.freeze;
const savedObjectCreate = Object.create;
const savedHasOwn = Object.prototype.hasOwnProperty;
const savedDefineProperty = Object.defineProperty;

// Track loaded o1js agent identity and completed jobs in this warm container
export const MAX_WORKER_HANDOVERS = 3;
let loadedO1jsAgentKey: string | undefined;
let containerTainted = false;
let containerJobsRunCount = 0;

export function isContainerTainted(): boolean {
  return containerTainted;
}

export function getLoadedO1jsAgentKey(): string | undefined {
  return loadedO1jsAgentKey;
}

export function getContainerJobsRunCount(): number {
  return containerJobsRunCount;
}

export function incrementContainerJobsRunCount(): void {
  containerJobsRunCount += 1;
}

export type O1jsVersionCheckResult =
  | { ok: true; version?: string }
  | { ok: false; version: string; error: string };

const SEMVER_MAJOR_REGEX = /^(\d+)\.\d+\.\d+/;

function validateSingleO1jsPackageJson(params: {
  raw: string;
  developer: string;
  repo: string;
}): O1jsVersionCheckResult {
  const { raw, developer, repo } = params;
  let version = "unknown";
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim() !== "") {
      version = parsed.version.trim();
    }
  } catch {
    return {
      ok: false,
      version: "unknown",
      error: `error: ${developer}/${repo} has unreadable o1js package.json. Since the Mesa upgrade, only o1js 3 is supported. Update the agent and deploy it again.`,
    };
  }

  const match = SEMVER_MAJOR_REGEX.exec(version);
  const major = match ? Number(match[1]) : NaN;
  if (!Number.isFinite(major) || major < 3) {
    return {
      ok: false,
      version,
      error: `error: ${developer}/${repo} uses o1js ${version}. Since the Mesa upgrade, only o1js 3 is supported. Update the agent and deploy it again.`,
    };
  }

  return { ok: true, version };
}

export async function checkInstalledO1jsVersion(params: {
  versionDir: string;
  developer: string;
  repo: string;
}): Promise<O1jsVersionCheckResult> {
  const { versionDir, developer, repo } = params;
  const o1jsPkgPath = assertPathInside(
    versionDir,
    path.join(versionDir, "node_modules", "o1js", "package.json")
  );
  let topResult: O1jsVersionCheckResult | undefined;
  try {
    const raw = await fs.readFile(o1jsPkgPath, "utf8");
    topResult = validateSingleO1jsPackageJson({ raw, developer, repo });
    if (!topResult.ok) return topResult;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      return {
        ok: false,
        version: "unknown",
        error: `error: failed to read installed o1js version for ${developer}/${repo}`,
      };
    }
  }

  // MEDIUM-1: Fast runtime check of pnpm's .pnpm store for any transitive o1js@*
  const pnpmStoreDir = assertPathInside(
    versionDir,
    path.join(versionDir, "node_modules", ".pnpm")
  );
  if (await isExist(pnpmStoreDir)) {
    try {
      const entries = await fs.readdir(pnpmStoreDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!entry.name.startsWith("o1js@")) continue;
        const pkgPath = assertPathInside(
          versionDir,
          path.join(pnpmStoreDir, entry.name, "node_modules", "o1js", "package.json")
        );
        try {
          const raw = await fs.readFile(pkgPath, "utf8");
          const res = validateSingleO1jsPackageJson({ raw, developer, repo });
          if (!res.ok) return res;
          if (!topResult) topResult = res;
        } catch (err: any) {
          if (err?.code !== "ENOENT") {
            return {
              ok: false,
              version: "unknown",
              error: `error: failed to read pnpm o1js version for ${developer}/${repo}`,
            };
          }
        }
      }
    } catch {
      // ignore if .pnpm disappeared
    }
  }

  return topResult ?? { ok: true };
}

// MEDIUM-1 + MEDIUM-2: Walk all node_modules (including .pnpm & aliased directories) during deploy/verify
// and inspect every installed package.json for name === "o1js" OR directory name === "o1js" < 3.
export async function checkAllInstalledO1jsVersions(params: {
  versionDir: string;
  developer: string;
  repo: string;
}): Promise<O1jsVersionCheckResult> {
  const { versionDir, developer, repo } = params;
  const topRes = await checkInstalledO1jsVersion(params);
  if (!topRes.ok) return topRes;

  const rootNm = assertPathInside(
    versionDir,
    path.join(versionDir, "node_modules")
  );
  if (!(await isExist(rootNm))) return topRes;

  let detectedVersion = topRes.version;
  const queue: { dir: string; depth: number }[] = [{ dir: rootNm, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth > 8) continue;
    let entries;
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parentBase = path.basename(current.dir);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === ".bin" || entry.name === ".cache") continue;
      const fullPath = assertPathInside(
        versionDir,
        path.join(current.dir, entry.name)
      );

      // Descend into .pnpm store and scoped @org folders and nested node_modules folders
      if (
        entry.name === ".pnpm" ||
        entry.name === "node_modules" ||
        entry.name.startsWith("@")
      ) {
        queue.push({ dir: fullPath, depth: current.depth + 1 });
        continue;
      }

      // Inside .pnpm/<pkg@ver>, descend into its node_modules/ directory
      if (parentBase === ".pnpm") {
        const innerNm = path.join(fullPath, "node_modules");
        if (await isExist(innerNm)) {
          queue.push({ dir: innerNm, depth: current.depth + 1 });
        }
        continue;
      }

      // Inspect every installed package directory inside node_modules or @scope
      if (parentBase === "node_modules" || parentBase.startsWith("@")) {
        const pkgPath = assertPathInside(
          versionDir,
          path.join(fullPath, "package.json")
        );
        try {
          const raw = await fs.readFile(pkgPath, "utf8");
          let parsedName: unknown;
          try {
            parsedName = JSON.parse(raw)?.name;
          } catch {
            if (entry.name === "o1js") {
              return validateSingleO1jsPackageJson({ raw, developer, repo });
            }
          }
          if (entry.name === "o1js" || parsedName === "o1js") {
            const check = validateSingleO1jsPackageJson({
              raw,
              developer,
              repo,
            });
            if (!check.ok) return check;
            if (!detectedVersion && check.version) {
              detectedVersion = check.version;
            }
          }
        } catch (err: any) {
          if (err?.code !== "ENOENT" && entry.name === "o1js") {
            return {
              ok: false,
              version: "unknown",
              error: `error: failed to read nested o1js version for ${developer}/${repo}`,
            };
          }
        }
        const nestedNm = path.join(fullPath, "node_modules");
        if (await isExist(nestedNm)) {
          queue.push({ dir: nestedNm, depth: current.depth + 1 });
        }
      }
    }
  }
  return detectedVersion ? { ok: true, version: detectedVersion } : topRes;
}

// HIGH-2: Use null-prototype object + captured intrinsics (zero Map.prototype dependency)
export function applyScopedProcessEnv(
  agentEnv: Record<string, string>
): () => void {
  const baseline: Record<string, string | undefined> = savedObjectCreate(null);
  for (const key of savedObjectKeys(process.env)) {
    baseline[key] = process.env[key];
  }
  for (const [k, v] of savedObjectEntries(agentEnv)) {
    process.env[k] = v;
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const key of savedObjectKeys(process.env)) {
      if (!savedHasOwn.call(baseline, key)) {
        delete process.env[key];
      }
    }
    for (const k of savedObjectKeys(baseline)) {
      const prevVal = baseline[k];
      if (prevVal === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prevVal;
      }
    }
  };
}

export async function withCleanEsmGlobalRequire<T>(
  fn: () => Promise<T>
): Promise<T> {
  const g = globalThis as { require?: unknown };
  const hasOwn = Object.prototype.hasOwnProperty.call(g, "require");
  const savedRequire = g.require;
  if (savedRequire !== undefined) {
    delete g.require;
  }
  try {
    return await fn();
  } finally {
    if (hasOwn && savedRequire !== undefined) {
      g.require = savedRequire;
    }
  }
}

export async function checkWarmO1jsContainerHandover(params: {
  developer: string;
  repo: string;
  handoverCount: number;
  forceIfO1js?: boolean;
}): Promise<
  | { shouldHandOver: false; reason: string }
  | {
      shouldHandOver: true;
      loadedAgentKey: string;
      incomingAgentKey: string;
    }
> {
  if (params.developer !== "DFST") {
    return { shouldHandOver: false, reason: "non-dfst" };
  }
  if (loadedO1jsAgentKey === undefined && !params.forceIfO1js) {
    return { shouldHandOver: false, reason: "empty-container" };
  }
  if (params.handoverCount >= MAX_WORKER_HANDOVERS) {
    return { shouldHandOver: false, reason: "max-handovers" };
  }
  try {
    const safeDeveloper = assertValidDeveloper(params.developer);
    const safeRepo = assertValidRepo(params.repo);
    const workersTable = new Workers(
      process.env.WORKERS_TABLE || WORKERS_TABLE
    );
    const result = await workersTable.get({
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!result || typeof result.version !== "string") {
      return { shouldHandOver: false, reason: "worker-not-found" };
    }
    const version = assertValidVersion(result.version);
    const candidateKey = `${safeDeveloper}/${safeRepo}@${version}:${result.timeDeployed ?? 0}`;
    if (candidateKey === loadedO1jsAgentKey && !params.forceIfO1js) {
      return { shouldHandOver: false, reason: "same-agent" };
    }
    const versionDir = assertPathInside(
      WORKERS_DIR_ROOT,
      path.join(
        WORKERS_DIR_ROOT,
        safeDeveloper,
        safeRepo,
        version.replaceAll(".", "_")
      )
    );
    const o1jsCheck = await checkInstalledO1jsVersion({
      versionDir,
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!o1jsCheck.ok || o1jsCheck.version === undefined) {
      return { shouldHandOver: false, reason: "no-supported-o1js" };
    }
    return {
      shouldHandOver: true,
      loadedAgentKey: loadedO1jsAgentKey ?? "sync-tainted",
      incomingAgentKey: candidateKey,
    };
  } catch {
    return { shouldHandOver: false, reason: "lookup-error" };
  }
}

export async function canRunExecuteSyncInProcess(params: {
  developer: string;
  repo: string;
}): Promise<boolean> {
  if (params.developer !== "DFST" || containerTainted) {
    return false;
  }
  if (loadedO1jsAgentKey === undefined) {
    return true;
  }
  try {
    const safeDeveloper = assertValidDeveloper(params.developer);
    const safeRepo = assertValidRepo(params.repo);
    const workersTable = new Workers(
      process.env.WORKERS_TABLE || WORKERS_TABLE
    );
    const result = await workersTable.get({
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!result || typeof result.version !== "string") {
      return false;
    }
    const candidateKey = `${safeDeveloper}/${safeRepo}@${result.version}:${result.timeDeployed ?? 0}`;
    return loadedO1jsAgentKey === candidateKey;
  } catch {
    return false;
  }
}

export async function isWorkerExist(params: {
  developer: string;
  repo: string;
}): Promise<boolean> {
  const { developer, repo } = params;
  try {
    assertValidDeveloper(developer);
    assertValidRepo(repo);
  } catch {
    return false;
  }
  const workersTable = new Workers(process.env.WORKERS_TABLE || WORKERS_TABLE);
  const result = await workersTable.get({
    developer,
    repo,
  });
  return result === undefined ? false : true;
}

export async function getWorker(params: {
  developer: string;
  repo: string;
  cloud: Cloud;
  id?: string;
  jobId?: string;
  envToken?: string;
}): Promise<{
  worker?: zkCloudWorker;
  error?: string;
  refused?: boolean;
  mustRecycleContainer?: boolean;
  restoreEnv?: () => void;
}> {
  const developer = assertValidDeveloper(params.developer);
  const repo = assertValidRepo(params.repo);
  const { cloud, id, jobId, envToken } = params;
  (process as any).noDeprecation = true;
  const workersTable = new Workers(process.env.WORKERS_TABLE || WORKERS_TABLE);
  const result = await workersTable.get({
    developer,
    repo,
  });
  if (result === undefined) {
    console.error(`worker not found: ${developer}/${repo}`);
    return {
      error: `error: worker not found: ${developer}/${repo}`,
      refused: true,
    };
  }
  if (result.version === undefined || typeof result.version !== "string") {
    console.error(
      `worker version for ${developer}/${repo} not found or has wrong format: ${result.version}`
    );
    return {
      error: `error: worker version for ${developer}/${repo} not found or has wrong format: ${result.version}`,
      refused: true,
    };
  }
  const version: string = assertValidVersion(result.version);

  if (result.countUsed !== undefined && result.countUsed >= 50) {
    if (
      developer !== "@staketab" &&
      developer !== "DFST" &&
      developer !== "MAZ"
    ) {
      console.error(`worker used up: ${developer}/${repo}`);
      return {
        error: `error: worker used up: ${developer}/${repo}`,
        refused: true,
      };
    } else {
      console.log(
        `worker ${developer}/${repo} used already ${result.countUsed} times`
      );
    }
  }

  const versionDir = assertPathInside(
    WORKERS_DIR_ROOT,
    path.join(WORKERS_DIR_ROOT, developer, repo, version.replaceAll(".", "_"))
  );

  // P2: Check installed o1js version BEFORE loading env or importing agent modules
  const o1jsCheck = await checkInstalledO1jsVersion({
    versionDir,
    developer,
    repo,
  });
  if (!o1jsCheck.ok) {
    console.error("Refusing unsupported o1js agent:", o1jsCheck.error);
    return { error: o1jsCheck.error, refused: true };
  }

  const dist = assertPathInside(
    versionDir,
    path.join(versionDir, "dist", "index.js")
  );
  const envPath = assertPathInside(versionDir, path.join(versionDir, ".env"));

  // P4 + P6 + M6: Fail closed when settings capability token is missing; fetch via trusted control-plane
  if (!envToken || !id || !jobId) {
    const errMsg = `error: missing settings capability token for ${developer}/${repo}`;
    console.error("getWorker:", errMsg);
    return { error: errMsg, refused: true };
  }

  let filteredEnv: Record<string, string> = {};
  const envRes = await callLambdaSync<LoadWorkerEnvResult>(
    "sequencer",
    serializeSafeJson({
      task: "getWorkerEnv",
      id,
      jobId,
      developer,
      repo,
      envToken,
    }),
    15_000
  );
  if (!envRes || envRes.ok !== true) {
    const errMsg =
      envRes?.ok === false
        ? envRes.error
        : `error: failed to load settings for ${developer}/${repo}`;
    console.error("getWorker: settings fetch failed:", errMsg);
    return { error: errMsg, refused: true };
  }
  if (envRes.env !== undefined) {
    filteredEnv = filterAgentEnv(envRes.env);
    console.log("Loaded the worker environment from trusted control-plane");
  } else if (await isExist(envPath)) {
    const rawEnv = await fs.readFile(envPath, "utf8");
    const parsedEnv = parseDotenv(rawEnv);
    filteredEnv = filterAgentEnv(parsedEnv);
    console.log("Loaded the worker environment from legacy .env");
  }

  savedDefineProperty(cloud, "env", {
    value: savedObjectFreeze({ ...filteredEnv }),
    enumerable: false,
    configurable: true,
  });

  // HIGH-1(b): When switching to a DIFFERENT o1js agent inside a warm container (async runs),
  // tear down prior rayon worker threads best-effort and schedule clean container recycle right after job completion.
  // Never delete globalThis.__snarkyTsBindings because cached ESM modules do not re-evaluate bindings.js.
  const hasO1js = o1jsCheck.ok && o1jsCheck.version !== undefined;
  const currentAgentKey = `${developer}/${repo}@${version}:${result.timeDeployed ?? 0}`;
  let switchedO1jsAgent = false;
  if (
    hasO1js &&
    loadedO1jsAgentKey !== undefined &&
    loadedO1jsAgentKey !== currentAgentKey
  ) {
    console.log("Switching o1js agent in warm container; scheduling recycle", {
      previous: loadedO1jsAgentKey,
      next: currentAgentKey,
    });
    try {
      await (globalThis as any).terminateWorkers?.();
    } catch {}
    switchedO1jsAgent = true;
    containerTainted = true;
  }
  if (developer !== "DFST") {
    containerTainted = true;
  }
  if (hasO1js) {
    loadedO1jsAgentKey = currentAgentKey;
  }
  const mustRecycleContainer =
    containerTainted || switchedO1jsAgent || developer !== "DFST";

  const restoreEnv = applyScopedProcessEnv(filteredEnv);

  console.log(
    "Running worker",
    `${developer}/${repo}@${version} at ${cloud.chain}`
  );
  const distUrl = `${pathToFileURL(dist).href}?t=${result.timeDeployed ?? 0}`;
  let worker: zkCloudWorker;
  try {
    worker = await withCleanEsmGlobalRequire(async () => {
      const zkcloudworker = await import(distUrl);
      const functionName = "zkcloudworker";
      // Backward compatibility for DFST/mint-worker (devnet & mainnet only per P11)
      if (developer === "DFST" && repo === "mint-worker") {
        const legacyChain = cloud.chain as SupportedChain;
        if (legacyChain === "mina:devnet") {
          (cloud as any).chain = "devnet";
        } else if (legacyChain === "mina:mainnet") {
          (cloud as any).chain = "mainnet";
        } else {
          throw new Error(`Unsupported chain: ${cloud.chain}`);
        }
      }
      return await zkcloudworker[functionName](cloud);
    });
  } catch (error) {
    restoreEnv();
    throw error;
  }
  return { worker, restoreEnv, mustRecycleContainer };
}
