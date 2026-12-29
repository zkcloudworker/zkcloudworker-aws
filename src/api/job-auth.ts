import crypto from "node:crypto";
import type { JobData } from "@silvana-one/prover";
import type { Jobs } from "../table/jobs.js";

export const WORKER_DEAD_JOB_TIMEOUT_MS = Math.round(15.5 * 60 * 1000); // 15.5 minutes (930,000 ms)
export const DEAD_WORKER_JOB_ERROR =
  "error: worker timed out or stopped before completing the job; you can send the job again";

export type InternalJobData = JobData & {
  chargeToken?: string;
  parentJobId?: string;
  chargedAt?: number;
  chargedDuration?: number;
  sequencerStartedAt?: number;
  workerStartedAt?: number;
  handoverCount?: number;
  staleFinalizedAt?: number;
  stepFailedAt?: number;
  agentEnvLoaded?: boolean;
  usedEnvNonces?: Set<string> | string[];
  deployerLeaseCount?: number;
  leasedDeployers?: Set<string> | string[];
  childJobsCount?: number;
  managedTasksCount?: number;
  spawnDepth?: number;
};

export type BrokerTokenScope =
  | "worker-lifecycle"
  | "step-lifecycle"
  | "cloud"
  | "deploy";

// CRITICAL-4: Capture intrinsics at module init so serializeSafeJson is immune to Object.prototype.toJSON,
// Array.prototype.toJSON, and globalThis.JSON.stringify monkey-patching by untrusted agents.
const savedJsonStringify = JSON.stringify;
const savedArrayIsArray = Array.isArray;
const savedObjectKeys = Object.keys;
const savedNumberIsFinite = Number.isFinite;

export function serializeSafeJson(value: unknown, depth = 0): string {
  if (depth > 32) {
    throw new Error("serializeSafeJson: maximum nesting depth exceeded");
  }
  if (value === null || value === undefined) return "null";
  const t = typeof value;
  if (t === "string") {
    // On a primitive string, ECMAScript SerializeJSONProperty never consults prototype toJSON
    return savedJsonStringify(value);
  }
  if (t === "number") {
    return savedNumberIsFinite(value) ? "" + value : "null";
  }
  if (t === "boolean") {
    return value ? "true" : "false";
  }
  if (savedArrayIsArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ",";
      const elem = value[i];
      if (
        elem === undefined ||
        typeof elem === "function" ||
        typeof elem === "symbol"
      ) {
        out += "null";
      } else {
        out += serializeSafeJson(elem, depth + 1);
      }
    }
    return out + "]";
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = savedObjectKeys(obj);
    let out = "{";
    let first = true;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") {
        continue;
      }
      if (!first) out += ",";
      first = false;
      out += savedJsonStringify(k) + ":" + serializeSafeJson(v, depth + 1);
    }
    return out + "}";
  }
  return "null";
}

function getInternalHmacSecret(): string | undefined {
  const secret = process.env.JWT_PRIVATEKEY;
  if (!secret || secret.trim() === "") return undefined;
  return secret;
}

export function timingSafeStringEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || b.length === 0) return false;
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB) && a.length === b.length;
}

export function computeChargeToken(
  id: string,
  jobId: string
): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  return crypto
    .createHmac("sha256", secret)
    .update(`zkcw-job-charge-v1:${id}:${jobId}`)
    .digest("hex");
}

export function computeChargeAuthToken(params: {
  id: string;
  jobId: string;
  billedDuration: number;
  isRecursive?: boolean;
}): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  const rounded = Math.max(1, Math.ceil(params.billedDuration));
  const rec = params.isRecursive ? "1" : "0";
  return crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-charge-auth-v1:${params.id}:${params.jobId}:${rounded}:${rec}`
    )
    .digest("hex");
}

export function verifyChargeAuthToken(params: {
  token: unknown;
  id: string;
  jobId: string;
  billedDuration: number;
  isRecursive?: boolean;
}): boolean {
  if (typeof params.token !== "string" || params.token.length === 0) {
    return false;
  }
  const expected = computeChargeAuthToken({
    id: params.id,
    jobId: params.jobId,
    billedDuration: params.billedDuration,
    isRecursive: params.isRecursive,
  });
  return expected !== undefined && timingSafeStringEqual(params.token, expected);
}

export function computeBrokerToken(params: {
  scope: BrokerTokenScope;
  id: string;
  jobId: string;
  stepId?: string;
  handoverCount?: number;
  developer: string;
  repo: string;
  chain: string;
  ttlMs?: number;
}): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  const expiresAt = Date.now() + (params.ttlMs ?? 17 * 60 * 1000);
  const rawHandovers = params.handoverCount ?? 0;
  if (
    params.scope === "worker-lifecycle" &&
    (!Number.isInteger(rawHandovers) || rawHandovers < 0)
  ) {
    throw new Error(`Invalid handoverCount: ${String(params.handoverCount)}`);
  }
  const stepPart =
    params.scope === "worker-lifecycle"
      ? rawHandovers > 0
        ? `ho:${rawHandovers}`
        : ""
      : (params.stepId ?? "");
  const mac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-broker-v2:${params.scope}:${expiresAt}:${params.id}:${params.jobId}:${stepPart}:${params.developer}:${params.repo}:${params.chain}`
    )
    .digest("hex");
  return `${expiresAt}.${mac}`;
}

export function verifyBrokerToken(params: {
  scope: BrokerTokenScope;
  token: unknown;
  id: string;
  jobId: string;
  stepId?: string;
  handoverCount?: number;
  developer: string;
  repo: string;
  chain: string;
}): boolean {
  const secret = getInternalHmacSecret();
  if (!secret || typeof params.token !== "string") return false;
  const dot = params.token.indexOf(".");
  if (dot <= 0) return false;
  const expiresStr = params.token.slice(0, dot);
  const providedMac = params.token.slice(dot + 1);
  if (!/^\d{10,16}$/.test(expiresStr)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;

  const rawHandovers = params.handoverCount ?? 0;
  if (
    params.scope === "worker-lifecycle" &&
    (typeof rawHandovers !== "number" ||
      !Number.isInteger(rawHandovers) ||
      rawHandovers < 0)
  ) {
    return false;
  }
  const stepPart =
    params.scope === "worker-lifecycle"
      ? rawHandovers > 0
        ? `ho:${rawHandovers}`
        : ""
      : (params.stepId ?? "");
  const expectedMac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-broker-v2:${params.scope}:${expiresAt}:${params.id}:${params.jobId}:${stepPart}:${params.developer}:${params.repo}:${params.chain}`
    )
    .digest("hex");
  return timingSafeStringEqual(providedMac, expectedMac);
}

export function computeNatsAuthToken(params: {
  id: string;
  developer: string;
  repo: string;
  jobId?: string;
  ttlMs?: number;
}): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  const expiresAt = Date.now() + (params.ttlMs ?? 2 * 60 * 1000);
  const jobPart = params.jobId ?? "";
  const mac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-nats-v1:${expiresAt}:${params.id}:${params.developer}:${params.repo}:${jobPart}`
    )
    .digest("hex");
  return `${expiresAt}.${mac}`;
}

export function verifyNatsAuthToken(params: {
  token: unknown;
  id: string;
  developer: string;
  repo: string;
  jobId?: string;
}): boolean {
  const secret = getInternalHmacSecret();
  if (!secret || typeof params.token !== "string") return false;
  const dot = params.token.indexOf(".");
  if (dot <= 0) return false;
  const expiresStr = params.token.slice(0, dot);
  const providedMac = params.token.slice(dot + 1);
  if (!/^\d{10,16}$/.test(expiresStr)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;

  const jobPart = params.jobId ?? "";
  const expectedMac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-nats-v1:${expiresAt}:${params.id}:${params.developer}:${params.repo}:${jobPart}`
    )
    .digest("hex");
  return timingSafeStringEqual(providedMac, expectedMac);
}

// HIGH-2: Authenticate internal sequencer task: "start" | "run" invocations so untrusted workers cannot DoS sequencer concurrency
export function computeSequencerInternalToken(params: {
  task: "start" | "run";
  id: string;
  jobId: string;
  ttlMs?: number;
}): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  const expiresAt = Date.now() + (params.ttlMs ?? 15 * 60 * 1000);
  const mac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-seq-internal-v1:${params.task}:${expiresAt}:${params.id}:${params.jobId}`
    )
    .digest("hex");
  return `${expiresAt}.${mac}`;
}

export function verifySequencerInternalToken(params: {
  token: unknown;
  task: "start" | "run";
  id: string;
  jobId: string;
}): boolean {
  const secret = getInternalHmacSecret();
  if (!secret || typeof params.token !== "string") return false;
  const dot = params.token.indexOf(".");
  if (dot <= 0) return false;
  const expiresStr = params.token.slice(0, dot);
  const providedMac = params.token.slice(dot + 1);
  if (!/^\d{10,16}$/.test(expiresStr)) return false;
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;

  const expectedMac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-seq-internal-v1:${params.task}:${expiresAt}:${params.id}:${params.jobId}`
    )
    .digest("hex");
  return timingSafeStringEqual(providedMac, expectedMac);
}

export function computeEnvCapabilityToken(params: {
  id: string;
  jobId: string;
  developer: string;
  repo: string;
  ttlMs?: number;
}): string | undefined {
  const secret = getInternalHmacSecret();
  if (!secret) return undefined;
  // M3 + LOW-1: 6-minute TTL + unique random nonce (enforced single-use in sequencer)
  const expiresAt = Date.now() + (params.ttlMs ?? 6 * 60 * 1000);
  const nonce = crypto.randomBytes(16).toString("hex");
  const mac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-env-v2:${expiresAt}:${nonce}:${params.id}:${params.jobId}:${params.developer}:${params.repo}`
    )
    .digest("hex");
  return `${expiresAt}.${nonce}.${mac}`;
}

export function verifyAndExtractEnvTokenNonce(params: {
  token: unknown;
  id: string;
  jobId: string;
  developer: string;
  repo: string;
}): { valid: true; nonce: string } | { valid: false } {
  const secret = getInternalHmacSecret();
  if (!secret || typeof params.token !== "string") return { valid: false };
  const parts = params.token.split(".");
  if (parts.length !== 3) return { valid: false };
  const [expiresStr, nonce, providedMac] = parts;
  if (!/^\d{10,16}$/.test(expiresStr)) return { valid: false };
  if (!/^[0-9a-f]{32}$/.test(nonce)) return { valid: false };
  const expiresAt = Number(expiresStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return { valid: false };
  }

  const expectedMac = crypto
    .createHmac("sha256", secret)
    .update(
      `zkcw-env-v2:${expiresAt}:${nonce}:${params.id}:${params.jobId}:${params.developer}:${params.repo}`
    )
    .digest("hex");
  if (!timingSafeStringEqual(providedMac, expectedMac)) {
    return { valid: false };
  }
  return { valid: true, nonce };
}

export function verifyEnvCapabilityToken(params: {
  token: unknown;
  id: string;
  jobId: string;
  developer: string;
  repo: string;
}): boolean {
  return verifyAndExtractEnvTokenNonce(params).valid;
}

export async function verifyJobAuthorization(params: {
  id: string;
  jobId: string;
  jobsTable: Jobs;
}): Promise<InternalJobData | undefined> {
  const { id, jobId, jobsTable } = params;
  const secret = getInternalHmacSecret();
  if (!secret) {
    console.error("verifyJobAuthorization: JWT_PRIVATEKEY is not set");
    return undefined;
  }

  const rootJob = (await jobsTable.get({ id, jobId })) as
    | InternalJobData
    | undefined;
  if (!rootJob) return undefined;

  let current: InternalJobData | undefined = rootJob;
  const visited = new Set<string>();
  for (let depth = 0; depth <= 3 && current !== undefined; depth++) {
    if (visited.has(current.jobId)) return undefined;
    visited.add(current.jobId);

    const expected = computeChargeToken(id, current.jobId);
    if (
      expected !== undefined &&
      typeof current.chargeToken === "string" &&
      timingSafeStringEqual(current.chargeToken, expected)
    ) {
      return rootJob;
    }

    if (
      typeof current.parentJobId === "string" &&
      current.parentJobId.length > 0 &&
      current.parentJobId !== current.jobId
    ) {
      current = (await jobsTable.get({ id, jobId: current.parentJobId })) as
        | InternalJobData
        | undefined;
    } else {
      break;
    }
  }

  return undefined;
}

export function stripInternalJobFields<T extends JobData>(job: T): JobData {
  const copy = { ...(job as InternalJobData) };
  delete copy.chargeToken;
  delete copy.parentJobId;
  delete copy.chargedAt;
  delete copy.chargedDuration;
  delete copy.sequencerStartedAt;
  delete copy.workerStartedAt;
  delete copy.handoverCount;
  delete copy.staleFinalizedAt;
  delete copy.stepFailedAt;
  delete copy.agentEnvLoaded;
  delete copy.usedEnvNonces;
  delete copy.deployerLeaseCount;
  delete copy.leasedDeployers;
  delete copy.childJobsCount;
  delete copy.managedTasksCount;
  delete copy.spawnDepth;
  return copy;
}
