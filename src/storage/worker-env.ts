import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { parse as parseDotenv } from "dotenv";
import { decryptWithPrivateKey } from "./rsa.js";
import { encrypt, decrypt } from "./encrypt.js";
import { S3File } from "./s3.js";
import {
  assertValidDeveloper,
  assertValidRepo,
  assertValidVersion,
} from "./files.js";
import { Workers } from "../table/workers.js";

// H3: Capture intrinsics at module initialization before any untrusted agent runs
const savedObjectEntries = Object.entries;
const savedDefineProperty = Object.defineProperty;
const savedJsonParse = JSON.parse;
const savedJsonStringify = JSON.stringify;

// Exact host environment variables (serverless.yml / env.json) and OS/proxy/TLS hijack keys
const BLOCKED_ENV_EXACT = new Set([
  // Host configuration and secrets (serverless.yml)
  "STAGE",
  "TASKS_TABLE",
  "DEPLOYERS_TABLE",
  "FILES_TABLE",
  "TRANSACTIONS_TABLE",
  "KV_TABLE",
  "JOBS_TABLE",
  "JOB_EVENTS_TABLE",
  "STEPS_TABLE",
  "PROOFS_TABLE",
  "WORKERS_TABLE",
  "DEPLOYMENTS_TABLE",
  "BALANCE_TABLE",
  "RATE_LIMIT_TABLE",
  "BUCKET",
  "BUCKET_NAME",
  "VERIFICATION_BUCKET",
  "VERIFICATION_BUCKET_NAME",
  "COREPACK_HOME",
  "HOME",
  "AWS_KMS_ENCRYPTION_KEY_ID",
  "JWT_PRIVATEKEY",
  "JWT_ACCESS_KEY",
  "ZKCLOUDWORKER_AUTH",
  "ALGOLIA_KEY",
  "ALGOLIA_PROJECT",
  "BLOCKBERRY_API_KEY",
  "ZKCW_WALLET_ADDRESS",
  "EXPLORER_API_KEY",
  "CLI_KEY",
  // OS / dynamic loader / proxy / TLS / prototype-pollution hijack variables
  "PATH",
  "TMPDIR",
  "PWD",
  "SHELL",
  "BASH_ENV",
  "ENV",
  "IFS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "UV_THREADPOOL_SIZE",
  "OPENSSL_CONF",
  "OPENSSL_MODULES",
  "OPENSSL_ENGINES",
  "__PROTO__",
  "CONSTRUCTOR",
  "PROTOTYPE",
]);

// Narrow runtime hijack prefixes only (never broad vendor prefixes like BLOCKBERRY_ or ALGOLIA_)
const BLOCKED_ENV_PREFIXES = [
  "AWS_",
  "_AWS_",
  "LAMBDA_",
  "_HANDLER",
  "NODE_",
  "LD_",
  "DYLD_",
  "NPM_CONFIG_",
];

export function isBlockedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (BLOCKED_ENV_EXACT.has(upper)) return true;
  return BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function filterAgentEnvWithReport(raw: Record<string, unknown>): {
  filtered: Record<string, string>;
  droppedKeys: string[];
} {
  const filtered: Record<string, string> = {};
  const droppedKeys: string[] = [];
  for (const [k, v] of savedObjectEntries(raw)) {
    if (typeof v !== "string") continue;
    if (
      k === "__proto__" ||
      k === "constructor" ||
      k === "prototype" ||
      isBlockedEnvKey(k)
    ) {
      droppedKeys.push(k);
      console.warn(
        `Ignoring blocked platform/runtime env key from agent .env: ${k}`
      );
      continue;
    }
    savedDefineProperty(filtered, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { filtered, droppedKeys };
}

export function filterAgentEnv(
  raw: Record<string, unknown>
): Record<string, string> {
  return filterAgentEnvWithReport(raw).filtered;
}

export function workerEnvS3Key(
  developer: string,
  repo: string,
  version: string
): string {
  const safeDeveloper = assertValidDeveloper(developer);
  const safeRepo = assertValidRepo(repo);
  const safeVersion = assertValidVersion(version);
  return `__env/${safeDeveloper}/${safeRepo}.${safeVersion}.env.kms`;
}

export async function storeEncryptedWorkerEnv(params: {
  developer: string;
  repo: string;
  version: string;
  id: string;
  rsaEncryptedEnv: string;
}): Promise<{ droppedKeys: string[] }> {
  const { id, rsaEncryptedEnv } = params;
  const developer = assertValidDeveloper(params.developer);
  const repo = assertValidRepo(params.repo);
  const version = assertValidVersion(params.version);
  const cliKey = process.env.CLI_KEY;
  if (!cliKey || cliKey.trim() === "") {
    throw new Error("CLI_KEY is not set");
  }
  const bucket = process.env.BUCKET;
  if (!bucket) {
    throw new Error("BUCKET is not set");
  }

  const plaintext = decryptWithPrivateKey({
    encryptedData: rsaEncryptedEnv,
    privateKey: cliKey,
  });
  const parsed = parseDotenv(plaintext);
  const { filtered, droppedKeys } = filterAgentEnvWithReport(parsed);

  const kmsCiphertext = await encrypt({
    data: savedJsonStringify(filtered),
    context: "worker-env",
    developer,
    repo,
    id,
  });
  if (!kmsCiphertext) {
    throw new Error("Failed to KMS-encrypt worker .env");
  }

  const key = workerEnvS3Key(developer, repo, version);
  const file = new S3File(bucket, key);
  await file.put(kmsCiphertext, "application/json");
  return { droppedKeys };
}

export async function deleteEncryptedWorkerEnv(params: {
  developer: string;
  repo: string;
  version: string;
}): Promise<void> {
  const bucket = process.env.BUCKET;
  if (!bucket) return;
  const key = workerEnvS3Key(params.developer, params.repo, params.version);
  const file = new S3File(bucket, key);
  await file.remove();
}

export type LoadWorkerEnvResult =
  | { ok: true; env: Record<string, string> | undefined }
  | { ok: false; error: string };

export function isS3NotFoundError(error: any): boolean {
  const name = error?.name ?? error?.Code ?? "";
  const status = error?.$metadata?.httpStatusCode;
  return name === "NoSuchKey" || name === "NotFound" || status === 404;
}

export async function loadWorkerEnvForControlPlane(params: {
  developer: string;
  repo: string;
}): Promise<LoadWorkerEnvResult> {
  const developer = assertValidDeveloper(params.developer);
  const repo = assertValidRepo(params.repo);
  const workersTableName = process.env.WORKERS_TABLE;
  const bucket = process.env.BUCKET;
  if (!workersTableName || !bucket) {
    return {
      ok: false,
      error: `error: host configuration missing for loading settings of ${developer}/${repo}`,
    };
  }

  const workersTable = new Workers(workersTableName);
  const workerRecord = await workersTable.get({ developer, repo });
  if (
    !workerRecord ||
    typeof workerRecord.version !== "string" ||
    typeof workerRecord.id !== "string" ||
    workerRecord.id.length === 0
  ) {
    return {
      ok: false,
      error: `error: worker metadata not found for ${developer}/${repo}`,
    };
  }

  const key = workerEnvS3Key(developer, repo, workerRecord.version);
  const client = new S3Client({ forcePathStyle: true });
  let raw: string | undefined;
  try {
    const obj = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key })
    );
    raw = await obj.Body?.transformToString("utf8");
  } catch (error: any) {
    if (isS3NotFoundError(error)) {
      return { ok: true, env: undefined };
    }
    console.error("loadWorkerEnvForControlPlane S3 error:", {
      developer,
      repo,
      code: error?.name ?? error?.Code,
      message: error?.message,
    });
    return {
      ok: false,
      error: `error: failed to read encrypted settings for ${developer}/${repo}`,
    };
  }

  if (!raw) {
    return {
      ok: false,
      error: `error: encrypted settings file is empty for ${developer}/${repo}`,
    };
  }

  const decrypted = await decrypt({
    data: raw,
    context: "worker-env",
    developer,
    repo,
    id: workerRecord.id,
  });
  if (!decrypted) {
    console.error("loadWorkerEnvForControlPlane: KMS decrypt failed", {
      developer,
      repo,
    });
    return {
      ok: false,
      error: `error: failed to decrypt settings for ${developer}/${repo}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = savedJsonParse(decrypted);
  } catch {
    return {
      ok: false,
      error: `error: invalid JSON in settings for ${developer}/${repo}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `error: invalid settings format for ${developer}/${repo}`,
    };
  }

  return {
    ok: true,
    env: filterAgentEnv(parsed as Record<string, unknown>),
  };
}
