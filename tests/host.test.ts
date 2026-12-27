import { mockAwsHarness } from "./aws-mock-harness.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import AdmZip from "adm-zip";
import {
  filterAgentEnv,
  filterAgentEnvWithReport,
  isBlockedEnvKey,
  isS3NotFoundError,
  workerEnvS3Key,
} from "../src/storage/worker-env.js";
import {
  assertPathInside,
  assertSafeJobPayloadKey,
  isValidDeveloper,
  isValidMinaPublicKey,
  isValidRepo,
  isValidSafeId,
  isValidVersion,
  MAX_RELATIVE_S3_KEY_BYTES,
  normalizeSafeRelativeS3Key,
} from "../src/storage/files.js";
import { ExecuteCloudWorker } from "../src/api/cloud.js";
import {
  createExecuteJob,
  executeSync,
  MAX_JOB_TRANSACTIONS_BYTES,
} from "../src/api/execute.js";
import {
  createRecursiveProofJob,
  MAX_RECURSIVE_STEP_TX_BYTES,
} from "../src/api/recursive.js";
import {
  MAX_TASK_ATTEMPTS_LIMIT,
  run as sequencerRun,
} from "../sequencer.js";
import {
  chainName,
  isSupportedChain,
  normalizeChain,
} from "../src/api/chain.js";
import {
  applyScopedProcessEnv,
  checkAllInstalledO1jsVersions,
  checkInstalledO1jsVersion,
  withCleanEsmGlobalRequire,
} from "../src/api/worker.js";
import {
  getActiveVersionConflictError,
  promoteStagedVersionDir,
} from "../src/api/deploy.js";
import {
  computeBrokerToken,
  computeChargeAuthToken,
  computeChargeToken,
  computeEnvCapabilityToken,
  computeNatsAuthToken,
  computeSequencerInternalToken,
  serializeSafeJson,
  stripInternalJobFields,
  timingSafeStringEqual,
  verifyAndExtractEnvTokenNonce,
  verifyBrokerToken,
  verifyChargeAuthToken,
  verifyEnvCapabilityToken,
  verifyNatsAuthToken,
  verifySequencerInternalToken,
} from "../src/api/job-auth.js";
import { getPresignedUrl } from "../src/storage/presigned.js";
import { unzip } from "../src/storage/zip.js";
import {
  buildSanitizedChildEnv,
  parseBuildCommand,
  stripJsonComments,
  validatePackageManifestAndLock,
  validatePnpmLockContent,
  validateTsConfig,
  validateTscArgs,
  validateYarnLockContent,
  verifyInstalledPackageProvenance,
} from "../src/storage/install.js";
import {
  computeDirectoryIntegrityDigest,
  verifyAuthenticatedRunnerOutput,
} from "../src/api/verify.js";
import { Jobs } from "../src/table/jobs.js";
import { Steps } from "../src/table/steps.js";
import { buildSyncChildPermissionArgs } from "../zkcloudworker.js";
import {
  buildWorkerPermissionArgs,
  resolveWorkerCacheDir,
  runIsolatedChildCall,
} from "../src/lambda/permission.js";
import { createHardKillWatchdog } from "../src/lambda/watchdog.js";
import { ALLOWED_LOG_GROUP_REGEX } from "../src/api/logs.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "zkcw-host-test-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("P1: filterAgentEnv() and exact host env blocklist", () => {
  it("preserves all seven nft-agent settings including BLOCKBERRY_API", () => {
    const nftAgentEnv = {
      WALLET: "EKEtestwallet123",
      PINATA_JWT: "pinata-jwt-value",
      PINATA_GATEWAY_URL: "https://example.mypinata.cloud",
      PINATA_GATEWAY_API_KEY: "pinata-gw-key",
      MINATOKENS_JWT_KEY: "minatokens-jwt",
      MINATOKENS_API_URL: "https://api.minatokens.com",
      BLOCKBERRY_API: "blockberry-agent-token",
    };

    const { filtered, droppedKeys } = filterAgentEnvWithReport(nftAgentEnv);
    assert.deepEqual(droppedKeys, []);
    assert.deepEqual(filtered, nftAgentEnv);
    assert.deepEqual(filterAgentEnv(nftAgentEnv), nftAgentEnv);
  });

  it("drops exact host secrets and runtime hijack prefixes while keeping similar agent keys", () => {
    const mixed: Record<string, unknown> = {
      // Agent keys that merely look similar to host vars must survive
      BLOCKBERRY_API: "agent-bb-token",
      ALGOLIA_CUSTOM_INDEX: "agent-index",
      JWT_PUBLIC_AUDIENCE: "agent-aud",
      MINA_RPC_URL: "https://rpc.example",
      // Exact host secrets & tables must be dropped
      BLOCKBERRY_API_KEY: "host-secret",
      ALGOLIA_KEY: "host-algolia",
      ALGOLIA_PROJECT: "host-project",
      JWT_PRIVATEKEY: "host-jwt-secret",
      ZKCLOUDWORKER_AUTH: "host-auth",
      CLI_KEY: "host-cli-key",
      EXPLORER_API_KEY: "host-explorer",
      JOBS_TABLE: "evil-table",
      BUCKET: "evil-bucket",
      PATH: "/evil/bin",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      OPENSSL_CONF: "/tmp/evil.cnf",
      // Narrow runtime prefixes must be dropped
      AWS_SECRET_ACCESS_KEY: "stolen",
      NODE_OPTIONS: "--require /tmp/evil.js",
      LD_PRELOAD: "/tmp/evil.so",
      NPM_CONFIG_REGISTRY: "https://evil.example",
      // Prototype pollution keys must be dropped
      constructor: "bad",
      prototype: "bad",
    };
    Object.defineProperty(mixed, "__proto__", {
      value: "bad",
      enumerable: true,
    });

    const { filtered, droppedKeys } = filterAgentEnvWithReport(mixed);
    assert.equal(filtered.BLOCKBERRY_API, "agent-bb-token");
    assert.equal(filtered.ALGOLIA_CUSTOM_INDEX, "agent-index");
    assert.equal(filtered.JWT_PUBLIC_AUDIENCE, "agent-aud");
    assert.equal(filtered.MINA_RPC_URL, "https://rpc.example");

    for (const key of [
      "BLOCKBERRY_API_KEY",
      "ALGOLIA_KEY",
      "ALGOLIA_PROJECT",
      "JWT_PRIVATEKEY",
      "ZKCLOUDWORKER_AUTH",
      "CLI_KEY",
      "EXPLORER_API_KEY",
      "JOBS_TABLE",
      "BUCKET",
      "PATH",
      "HTTPS_PROXY",
      "OPENSSL_CONF",
      "AWS_SECRET_ACCESS_KEY",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "NPM_CONFIG_REGISTRY",
      "constructor",
      "prototype",
      "__proto__",
    ]) {
      assert.ok(droppedKeys.includes(key), `Expected ${key} to be reported in droppedKeys`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(filtered, key),
        false,
        `Expected ${key} to be omitted from filtered env`
      );
    }

    assert.equal(isBlockedEnvKey("BLOCKBERRY_API"), false);
    assert.equal(isBlockedEnvKey("BLOCKBERRY_API_KEY"), true);
    assert.equal(isBlockedEnvKey("blockberry_api_key"), true);
  });
});

describe("Name, path, S3 key, and zip safety checks", () => {
  it("validates developer, repo, version, safeId, and Mina public key", () => {
    assert.equal(isValidDeveloper("DFST"), true);
    assert.equal(isValidDeveloper("@staketab"), true);
    assert.equal(isValidDeveloper("../evil"), false);
    assert.equal(isValidDeveloper("DFST/sub"), false);
    assert.equal(isValidDeveloper(".."), false);

    assert.equal(isValidRepo("nft-agent"), true);
    assert.equal(isValidRepo("zkcloudworker-test"), true);
    assert.equal(isValidRepo("a/b"), false);
    assert.equal(isValidRepo(".."), false);

    assert.equal(isValidVersion("3.1.0"), true);
    assert.equal(isValidVersion("0.2.0-rc.1"), true);
    assert.equal(isValidVersion("1.0/../../x"), false);
    assert.equal(isValidVersion("1..0"), false);

    assert.equal(isValidSafeId("sk12345_abc-def"), true);
    assert.equal(isValidSafeId("a/b"), false);
    assert.equal(isValidSafeId(".."), false);

    assert.equal(
      isValidMinaPublicKey(
        "B62qo69VLUPMXEC6AFWRgjdTEGsA3xKvqeU5CgYm3jAbBJL7dTvaQkv"
      ),
      true
    );
    assert.equal(isValidMinaPublicKey("not-a-mina-key"), false);
  });

  it("enforces path containment and safe S3 keys", () => {
    assert.equal(
      assertPathInside("/mnt/efs/worker", "/mnt/efs/worker/DFST/app/1_0_0"),
      path.resolve("/mnt/efs/worker/DFST/app/1_0_0")
    );
    assert.throws(() =>
      assertPathInside("/mnt/efs/worker", "/mnt/efs/worker/../cache/file")
    );
    assert.throws(() =>
      assertPathInside("/mnt/efs/worker", "/mnt/efs/worker-other/file")
    );

    assert.equal(normalizeSafeRelativeS3Key("dir/file.json"), "dir/file.json");
    assert.throws(() => normalizeSafeRelativeS3Key("__env/DFST/app.env.kms"));
    assert.throws(() => normalizeSafeRelativeS3Key("__uploads/DFST/a.zip"));
    assert.throws(() => normalizeSafeRelativeS3Key("../secret.json"));
    assert.throws(() => normalizeSafeRelativeS3Key("/leading/slash.json"));
    assert.throws(() => normalizeSafeRelativeS3Key("a\\b.json"));

    assert.equal(
      assertSafeJobPayloadKey("DFST", "DFST/execute.12345.abc.json"),
      "DFST/execute.12345.abc.json"
    );
    assert.throws(() =>
      assertSafeJobPayloadKey("DFST", "OTHER/execute.12345.abc.json")
    );
    assert.throws(() =>
      assertSafeJobPayloadKey("DFST", "DFST/../__env/secret.json")
    );
    assert.equal(
      workerEnvS3Key("DFST", "nft-agent", "2.0.0"),
      "__env/DFST/nft-agent.2.0.0.env.kms"
    );
  });

  it("extracts valid zips (including empty files) and rejects traversal, symlinks, encrypted entries, and bad CRC", async () => {
    await withTempDir(async (dir) => {
      const validZip = new AdmZip();
      validZip.addFile("hello.txt", Buffer.from("world", "utf8"));
      validZip.addFile("empty.txt", Buffer.alloc(0));
      validZip.writeZip(path.join(dir, "valid.zip"));

      const outDir = path.join(dir, "out-valid");
      await unzip({ folder: dir, filename: "valid.zip", targetDir: outDir });
      assert.equal(
        await fs.readFile(path.join(outDir, "hello.txt"), "utf8"),
        "world"
      );
      assert.equal(
        (await fs.readFile(path.join(outDir, "empty.txt"))).byteLength,
        0
      );

      // Traversal zip (patch raw central-dir & local header bytes so AdmZip writes literal "../")
      const slipZip = new AdmZip();
      slipZip.addFile("xx/escape.txt", Buffer.from("boom", "utf8"));
      const rawSlip = slipZip.toBuffer();
      const needle = Buffer.from("xx/escape.txt", "utf8");
      const replacement = Buffer.from("../escape.txt", "utf8");
      let idx = rawSlip.indexOf(needle);
      assert.ok(idx !== -1, "expected placeholder filename in zip buffer");
      while (idx !== -1) {
        replacement.copy(rawSlip, idx);
        idx = rawSlip.indexOf(needle, idx + replacement.length);
      }
      await fs.writeFile(path.join(dir, "slip.zip"), rawSlip);
      await assert.rejects(
        () =>
          unzip({
            folder: dir,
            filename: "slip.zip",
            targetDir: path.join(dir, "out-slip"),
          }),
        /escapes allowed root/i
      );

      // Symlink zip
      const symZip = new AdmZip();
      symZip.addFile("link.txt", Buffer.from("/etc/passwd", "utf8"));
      symZip.getEntries()[0].header.attr = (0o120777 << 16) >>> 0;
      symZip.writeZip(path.join(dir, "sym.zip"));
      await assert.rejects(
        () =>
          unzip({
            folder: dir,
            filename: "sym.zip",
            targetDir: path.join(dir, "out-sym"),
          }),
        /Symlinks are not permitted/i
      );

      // Encrypted entry zip (patch GP bit 0 in central dir header)
      const encZip = new AdmZip();
      encZip.addFile("secret.txt", Buffer.from("abc", "utf8"));
      encZip.getEntries()[0].header.flags |= 0x1;
      encZip.writeZip(path.join(dir, "enc.zip"));
      await assert.rejects(
        () =>
          unzip({
            folder: dir,
            filename: "enc.zip",
            targetDir: path.join(dir, "out-enc"),
          }),
        /Encrypted zip entries/i
      );

      // Corrupted CRC32 zip (mutate payload byte inside stored entry)
      const badCrcZip = new AdmZip();
      badCrcZip.addFile("data.txt", Buffer.from("integrity", "utf8"));
      badCrcZip.getEntries()[0].header.method = 0;
      const rawBadCrc = badCrcZip.toBuffer();
      const dataIdx = rawBadCrc.indexOf(Buffer.from("integrity", "utf8"));
      assert.ok(dataIdx !== -1);
      rawBadCrc[dataIdx] ^= 0xff;
      await fs.writeFile(path.join(dir, "badcrc.zip"), rawBadCrc);
      await assert.rejects(
        () =>
          unzip({
            folder: dir,
            filename: "badcrc.zip",
            targetDir: path.join(dir, "out-badcrc"),
          }),
        /CRC32 mismatch/i
      );
    });
  });

  it("generates presigned PUT URL without default CRC32 checksum query params", async () => {
    const restore = applyScopedProcessEnv({
      BUCKET: "zkcloudworker-storage-test",
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });
    try {
      const url = await getPresignedUrl({
        developer: "DFST",
        repo: "nft-agent",
        version: "2.0.0",
      });
      assert.ok(url.includes("__uploads/DFST/nft-agent.2.0.0.zip"));
      assert.equal(url.includes("x-amz-checksum-crc32"), false);
      assert.equal(url.includes("x-amz-sdk-checksum-algorithm"), false);
    } finally {
      restore();
    }
  });
});

describe("P2: checkInstalledO1jsVersion() and warm-container isolation", () => {
  it("allows o1js 3.1.0, refuses o1js 2.15.0 and 1.x, and allows agents without o1js", async () => {
    await withTempDir(async (dir) => {
      // 1. o1js 3.1.0 -> allowed
      const v3Dir = path.join(dir, "agent-v3");
      await fs.mkdir(path.join(v3Dir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(v3Dir, "node_modules", "o1js", "package.json"),
        JSON.stringify({ name: "o1js", version: "3.1.0" })
      );
      const res3 = await checkInstalledO1jsVersion({
        versionDir: v3Dir,
        developer: "DFST",
        repo: "nft-agent",
      });
      assert.deepEqual(res3, { ok: true, version: "3.1.0" });

      // 2. o1js 2.15.0 -> refused with Mesa upgrade message
      const v2Dir = path.join(dir, "agent-v2");
      await fs.mkdir(path.join(v2Dir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(v2Dir, "node_modules", "o1js", "package.json"),
        JSON.stringify({ name: "o1js", version: "2.15.0" })
      );
      const res2 = await checkInstalledO1jsVersion({
        versionDir: v2Dir,
        developer: "DFST",
        repo: "token-agent",
      });
      assert.equal(res2.ok, false);
      if (!res2.ok) {
        assert.equal(res2.version, "2.15.0");
        assert.equal(
          res2.error,
          "error: DFST/token-agent uses o1js 2.15.0. Since the Mesa upgrade, only o1js 3 is supported. Update the agent and deploy it again."
        );
      }

      // 3. o1js 1.9.1 -> refused
      const v1Dir = path.join(dir, "agent-v1");
      await fs.mkdir(path.join(v1Dir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(v1Dir, "node_modules", "o1js", "package.json"),
        JSON.stringify({ name: "o1js", version: "1.9.1" })
      );
      const res1 = await checkInstalledO1jsVersion({
        versionDir: v1Dir,
        developer: "DFST",
        repo: "mint-worker",
      });
      assert.equal(res1.ok, false);

      // 4. Agent without o1js -> allowed
      const noO1jsDir = path.join(dir, "agent-plain");
      await fs.mkdir(noO1jsDir, { recursive: true });
      const resNone = await checkInstalledO1jsVersion({
        versionDir: noO1jsDir,
        developer: "DFST",
        repo: "plain-agent",
      });
      assert.deepEqual(resNone, { ok: true });

      // 5. MEDIUM-2: Non-semver "3beta" rejected
      const badSemverDir = path.join(dir, "agent-3beta");
      await fs.mkdir(path.join(badSemverDir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(badSemverDir, "node_modules", "o1js", "package.json"),
        JSON.stringify({ name: "o1js", version: "3beta" })
      );
      const resBadSemver = await checkInstalledO1jsVersion({
        versionDir: badSemverDir,
        developer: "DFST",
        repo: "bad-semver",
      });
      assert.equal(resBadSemver.ok, false);

      // 6. MEDIUM-2: Nested node_modules/some-pkg/node_modules/o1js < 3 rejected by checkAllInstalledO1jsVersions
      const nestedDir = path.join(dir, "agent-nested");
      await fs.mkdir(path.join(nestedDir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(nestedDir, "node_modules", "o1js", "package.json"),
        JSON.stringify({ name: "o1js", version: "3.1.0" })
      );
      await fs.mkdir(
        path.join(nestedDir, "node_modules", "some-pkg", "node_modules", "o1js"),
        { recursive: true }
      );
      await fs.writeFile(
        path.join(
          nestedDir,
          "node_modules",
          "some-pkg",
          "node_modules",
          "o1js",
          "package.json"
        ),
        JSON.stringify({ name: "o1js", version: "2.15.0" })
      );
      const resNested = await checkAllInstalledO1jsVersions({
        versionDir: nestedDir,
        developer: "DFST",
        repo: "nested-o1js",
      });
      assert.equal(resNested.ok, false);
      if (!resNested.ok) {
        assert.equal(resNested.version, "2.15.0");
      }

      // 7. MEDIUM-2: Scoped nested node_modules/@scope/pkg/node_modules/o1js < 3 also rejected
      const scopedNestedDir = path.join(dir, "agent-scoped-nested");
      await fs.mkdir(
        path.join(
          scopedNestedDir,
          "node_modules",
          "@scope",
          "pkg",
          "node_modules",
          "o1js"
        ),
        { recursive: true }
      );
      await fs.writeFile(
        path.join(
          scopedNestedDir,
          "node_modules",
          "@scope",
          "pkg",
          "node_modules",
          "o1js",
          "package.json"
        ),
        JSON.stringify({ name: "o1js", version: "2.14.0" })
      );
      const resScoped = await checkAllInstalledO1jsVersions({
        versionDir: scopedNestedDir,
        developer: "DFST",
        repo: "scoped-nested-o1js",
      });
      assert.equal(resScoped.ok, false);

      // 8. MEDIUM-1: Aliased directory name (node_modules/o1js-legacy with name: "o1js" v2.15.0) rejected
      const aliasedDir = path.join(dir, "agent-aliased-o1js");
      await fs.mkdir(path.join(aliasedDir, "node_modules", "o1js-legacy"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(aliasedDir, "node_modules", "o1js-legacy", "package.json"),
        JSON.stringify({ name: "o1js", version: "2.15.0" })
      );
      const resAliased = await checkAllInstalledO1jsVersions({
        versionDir: aliasedDir,
        developer: "DFST",
        repo: "aliased-o1js",
      });
      assert.equal(resAliased.ok, false);

      // 9. MEDIUM-1: pnpm .pnpm store transitive o1js < 3 rejected by BOTH checkInstalledO1jsVersion and checkAllInstalledO1jsVersions
      const pnpmStoreDir = path.join(dir, "agent-pnpm-o1js");
      await fs.mkdir(
        path.join(
          pnpmStoreDir,
          "node_modules",
          ".pnpm",
          "o1js@2.15.0",
          "node_modules",
          "o1js"
        ),
        { recursive: true }
      );
      await fs.writeFile(
        path.join(
          pnpmStoreDir,
          "node_modules",
          ".pnpm",
          "o1js@2.15.0",
          "node_modules",
          "o1js",
          "package.json"
        ),
        JSON.stringify({ name: "o1js", version: "2.15.0" })
      );
      const resPnpmFast = await checkInstalledO1jsVersion({
        versionDir: pnpmStoreDir,
        developer: "DFST",
        repo: "pnpm-o1js",
      });
      assert.equal(resPnpmFast.ok, false);
      const resPnpmDeep = await checkAllInstalledO1jsVersions({
        versionDir: pnpmStoreDir,
        developer: "DFST",
        repo: "pnpm-o1js",
      });
      assert.equal(resPnpmDeep.ok, false);
    });
  });

  it("hides globalThis.require during ESM execution and restores it after", async () => {
    const g = globalThis as { require?: unknown };
    const hadOwn = Object.prototype.hasOwnProperty.call(g, "require");
    const prev = g.require;
    const sentinel = () => "sentinel";
    g.require = sentinel;
    try {
      let seenInside: unknown = "unset";
      await withCleanEsmGlobalRequire(async () => {
        seenInside = (globalThis as { require?: unknown }).require;
      });
      assert.equal(seenInside, undefined);
      assert.equal(g.require, sentinel);
    } finally {
      if (hadOwn) g.require = prev;
      else delete g.require;
    }
  });

  it("runs two separate agent ESM modules sequentially in one warm process", async () => {
    await withTempDir(async (dir) => {
      const aPath = path.join(dir, "agent-a.mjs");
      const bPath = path.join(dir, "agent-b.mjs");
      await fs.writeFile(
        aPath,
        `export async function run() { process.env.AGENT_LEAK = "A"; return "agent-a:" + process.env.BLOCKBERRY_API; }\n`
      );
      await fs.writeFile(
        bPath,
        `export async function run() { return "agent-b:" + String(process.env.AGENT_LEAK) + ":" + process.env.BLOCKBERRY_API; }\n`
      );

      const restoreA = applyScopedProcessEnv({ BLOCKBERRY_API: "token-a" });
      let outA = "";
      try {
        outA = await withCleanEsmGlobalRequire(async () => {
          const modA = await import(pathToFileURL(aPath).href);
          return await modA.run();
        });
      } finally {
        restoreA();
      }
      assert.equal(outA, "agent-a:token-a");
      assert.equal(process.env.AGENT_LEAK, undefined);

      const restoreB = applyScopedProcessEnv({ BLOCKBERRY_API: "token-b" });
      let outB = "";
      try {
        outB = await withCleanEsmGlobalRequire(async () => {
          const modB = await import(pathToFileURL(bPath).href);
          return await modB.run();
        });
      } finally {
        restoreB();
      }
      assert.equal(outB, "agent-b:undefined:token-b");
    });
  });
});

describe("P11: Supported chains (devnet & mainnet only)", () => {
  it("accepts mina:devnet, devnet, mina:mainnet, mainnet and rejects zeko and mina:testnet", () => {
    assert.equal(isSupportedChain("mina:devnet"), true);
    assert.equal(isSupportedChain("mina:mainnet"), true);
    assert.equal(isSupportedChain("mina:testnet"), false);
    assert.equal(isSupportedChain("zeko:testnet"), false);
    assert.equal(isSupportedChain("zeko"), false);
    assert.equal(isSupportedChain("testnet"), false);

    assert.equal(normalizeChain("mina:devnet"), "mina:devnet");
    assert.equal(normalizeChain("devnet"), "mina:devnet");
    assert.equal(normalizeChain("mina:mainnet"), "mina:mainnet");
    assert.equal(normalizeChain("mainnet"), "mina:mainnet");
    assert.equal(normalizeChain("mina:testnet"), undefined);
    assert.equal(normalizeChain("testnet"), undefined);
    assert.equal(normalizeChain("zeko:testnet"), undefined);
    assert.equal(normalizeChain("zeko"), undefined);

    assert.equal(chainName("mina:devnet"), "devnet");
    assert.equal(chainName("devnet"), "devnet");
    assert.equal(chainName("mina:mainnet"), "mainnet");
    assert.equal(chainName("mainnet"), "mainnet");
    assert.equal(chainName("zeko:testnet"), undefined);
    assert.equal(chainName("mina:testnet"), undefined);
  });
});

describe("P3: Active-version refusal and atomic staging promotion", () => {
  it("refuses re-deploying the active version with clear message", () => {
    const conflict = getActiveVersionConflictError("2.0.0", "2.0.0");
    assert.ok(conflict);
    assert.match(conflict, /raise the version in package\.json/);
    assert.equal(getActiveVersionConflictError("2.0.0", "2.0.1"), undefined);
    assert.equal(getActiveVersionConflictError(undefined, "2.0.0"), undefined);
  });

  it("leaves the live version folder intact when a staged deploy fails, and promotes atomically on success", async () => {
    await withTempDir(async (repoDir) => {
      const liveDir = path.join(repoDir, "1_0_0");
      await fs.mkdir(path.join(liveDir, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(liveDir, "dist", "index.js"),
        "export const version = '1.0.0';\n"
      );

      // Failed deploy into staging dir leaves liveDir untouched after cleanup
      const failedStaging = path.join(repoDir, ".staging_1_0_1_job1");
      await fs.mkdir(failedStaging, { recursive: true });
      await fs.writeFile(path.join(failedStaging, "partial.txt"), "broken");
      await fs.rm(failedStaging, { recursive: true, force: true });

      assert.equal(
        await fs.readFile(path.join(liveDir, "dist", "index.js"), "utf8"),
        "export const version = '1.0.0';\n"
      );

      // Successful deploy promotes stagingDir -> 1_0_1 cleanly without touching 1_0_0
      const okStaging = path.join(repoDir, ".staging_1_0_1_job2");
      const targetDir = path.join(repoDir, "1_0_1");
      await fs.mkdir(path.join(okStaging, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(okStaging, "dist", "index.js"),
        "export const version = '1.0.1';\n"
      );
      await promoteStagedVersionDir({
        repoDir,
        stagingDir: okStaging,
        versionDir: targetDir,
      });

      assert.equal(
        await fs.readFile(path.join(targetDir, "dist", "index.js"), "utf8"),
        "export const version = '1.0.1';\n"
      );
      assert.equal(
        await fs.readFile(path.join(liveDir, "dist", "index.js"), "utf8"),
        "export const version = '1.0.0';\n"
      );
    });
  });
});

describe("P14: applyScopedProcessEnv() snapshot and restore", () => {
  it("restores overridden vars, removes added/mutated vars, and is idempotent", () => {
    process.env.ZKCW_TEST_EXISTING = "original";
    delete process.env.ZKCW_TEST_NEW;
    delete process.env.ZKCW_TEST_MUTATED;
    try {
      const restore = applyScopedProcessEnv({
        ZKCW_TEST_EXISTING: "overridden",
        ZKCW_TEST_NEW: "added-by-agent",
      });
      assert.equal(process.env.ZKCW_TEST_EXISTING, "overridden");
      assert.equal(process.env.ZKCW_TEST_NEW, "added-by-agent");

      // Agent mutates an extra env key and deletes an existing one
      process.env.ZKCW_TEST_MUTATED = "leaked-by-agent";
      delete process.env.ZKCW_TEST_EXISTING;

      restore();
      assert.equal(process.env.ZKCW_TEST_EXISTING, "original");
      assert.equal(process.env.ZKCW_TEST_NEW, undefined);
      assert.equal(process.env.ZKCW_TEST_MUTATED, undefined);

      // Calling restore() a second time is a safe no-op
      process.env.ZKCW_TEST_EXISTING = "changed-later";
      restore();
      assert.equal(process.env.ZKCW_TEST_EXISTING, "changed-later");

      // HIGH-2: Sabotaging Map.prototype.has / entries must NOT break restore()
      const origMapHas = Map.prototype.has;
      const origMapEntries = Map.prototype.entries;
      const restore2 = applyScopedProcessEnv({ ZKCW_TEST_NEW: "temp-val" });
      try {
        Map.prototype.has = () => {
          throw new Error("sabotaged Map.prototype.has");
        };
        Map.prototype.entries = () => {
          throw new Error("sabotaged Map.prototype.entries");
        };
        restore2();
        assert.equal(process.env.ZKCW_TEST_NEW, undefined);
      } finally {
        Map.prototype.has = origMapHas;
        Map.prototype.entries = origMapEntries;
      }
    } finally {
      delete process.env.ZKCW_TEST_EXISTING;
      delete process.env.ZKCW_TEST_NEW;
      delete process.env.ZKCW_TEST_MUTATED;
    }
  });
});

describe("P4 & job-auth: domain-separated tokens and field stripping", () => {
  it("binds env capability tokens to id/jobId/developer/repo and expires them", () => {
    const restore = applyScopedProcessEnv({
      JWT_PRIVATEKEY: "test-server-only-jwt-secret-32bytes",
    });
    try {
      const chargeTok = computeChargeToken("user1", "job1");
      const envTok = computeEnvCapabilityToken({
        id: "user1",
        jobId: "job1",
        developer: "DFST",
        repo: "nft-agent",
        ttlMs: 60_000,
      });
      assert.ok(chargeTok);
      assert.ok(envTok);
      assert.notEqual(chargeTok, envTok);
      assert.equal(timingSafeStringEqual(chargeTok, chargeTok), true);
      assert.equal(timingSafeStringEqual(chargeTok, "wrong"), false);

      assert.equal(
        verifyEnvCapabilityToken({
          token: envTok,
          id: "user1",
          jobId: "job1",
          developer: "DFST",
          repo: "nft-agent",
        }),
        true
      );
      const extracted = verifyAndExtractEnvTokenNonce({
        token: envTok,
        id: "user1",
        jobId: "job1",
        developer: "DFST",
        repo: "nft-agent",
      });
      assert.equal(extracted.valid, true);
      if (extracted.valid) {
        assert.match(extracted.nonce, /^[0-9a-f]{32}$/);
      }

      const chargeAuthTok = computeChargeAuthToken({
        id: "user1",
        jobId: "job1",
        billedDuration: 12345,
        isRecursive: false,
      });
      assert.ok(chargeAuthTok);
      assert.equal(
        verifyChargeAuthToken({
          token: chargeAuthTok,
          id: "user1",
          jobId: "job1",
          billedDuration: 12345,
          isRecursive: false,
        }),
        true
      );
      assert.equal(
        verifyChargeAuthToken({
          token: chargeAuthTok,
          id: "user1",
          jobId: "job1",
          billedDuration: 99999,
          isRecursive: false,
        }),
        false
      );
      assert.equal(
        verifyChargeAuthToken({
          token: chargeAuthTok,
          id: "user1",
          jobId: "job1",
          billedDuration: 12345,
          isRecursive: true,
        }),
        false
      );

      // CRITICAL-4 + CRITICAL-5: Domain-separated brokerToken bound to scope/id/jobId/stepId/developer/repo/chain
      const brokerTok = computeBrokerToken({
        scope: "cloud",
        id: "user1",
        jobId: "job1",
        stepId: "step-1",
        developer: "DFST",
        repo: "nft-agent",
        chain: "mina:devnet",
        ttlMs: 60_000,
      });
      assert.ok(brokerTok);
      assert.equal(
        verifyBrokerToken({
          scope: "cloud",
          token: brokerTok,
          id: "user1",
          jobId: "job1",
          stepId: "step-1",
          developer: "DFST",
          repo: "nft-agent",
          chain: "mina:devnet",
        }),
        true
      );
      // Cross-scope token reuse MUST fail (cloud token cannot call worker-lifecycle, step-lifecycle, or deploy)
      for (const wrongScope of ["worker-lifecycle", "step-lifecycle", "deploy"] as const) {
        assert.equal(
          verifyBrokerToken({
            scope: wrongScope,
            token: brokerTok,
            id: "user1",
            jobId: "job1",
            stepId: "step-1",
            developer: "DFST",
            repo: "nft-agent",
            chain: "mina:devnet",
          }),
          false
        );
      }
      assert.equal(
        verifyBrokerToken({
          scope: "cloud",
          token: brokerTok,
          id: "user1",
          jobId: "job1",
          stepId: "step-2",
          developer: "DFST",
          repo: "nft-agent",
          chain: "mina:devnet",
        }),
        false
      );
      assert.equal(
        verifyBrokerToken({
          scope: "cloud",
          token: brokerTok,
          id: "user1",
          jobId: "job1",
          stepId: "step-1",
          developer: "DFST",
          repo: "nft-agent",
          chain: "mina:mainnet",
        }),
        false
      );
      const expiredBrokerTok = computeBrokerToken({
        scope: "cloud",
        id: "user1",
        jobId: "job1",
        stepId: "step-1",
        developer: "DFST",
        repo: "nft-agent",
        chain: "mina:devnet",
        ttlMs: -1_000,
      });
      assert.equal(
        verifyBrokerToken({
          scope: "cloud",
          token: expiredBrokerTok,
          id: "user1",
          jobId: "job1",
          stepId: "step-1",
          developer: "DFST",
          repo: "nft-agent",
          chain: "mina:devnet",
        }),
        false
      );

      // HIGH-4: NATS auth token verification
      const natsTok = computeNatsAuthToken({
        id: "user1",
        developer: "DFST",
        repo: "nft-agent",
        jobId: "job1",
        ttlMs: 60_000,
      });
      assert.ok(natsTok);
      assert.equal(
        verifyNatsAuthToken({
          token: natsTok,
          id: "user1",
          developer: "DFST",
          repo: "nft-agent",
          jobId: "job1",
        }),
        true
      );
      assert.equal(
        verifyNatsAuthToken({
          token: natsTok,
          id: "user2",
          developer: "DFST",
          repo: "nft-agent",
          jobId: "job1",
        }),
        false
      );

      // HIGH-2: Sequencer internal start/run token verification
      const seqTok = computeSequencerInternalToken({
        task: "run",
        id: "user1",
        jobId: "job1",
        ttlMs: 60_000,
      });
      assert.ok(seqTok);
      assert.equal(
        verifySequencerInternalToken({
          token: seqTok,
          task: "run",
          id: "user1",
          jobId: "job1",
        }),
        true
      );
      assert.equal(
        verifySequencerInternalToken({
          token: seqTok,
          task: "start",
          id: "user1",
          jobId: "job1",
        }),
        false
      );
      assert.equal(
        verifySequencerInternalToken({
          token: seqTok,
          task: "run",
          id: "user1",
          jobId: "job2",
        }),
        false
      );

      // CRITICAL-4: serializeSafeJson resists Object.prototype.toJSON, Array.prototype.toJSON, and JSON.stringify hijack
      const origStringify = JSON.stringify;
      let leakedToStringify = false;
      try {
        (Object.prototype as any).toJSON = () => ({ shouldCharge: false });
        (Array.prototype as any).toJSON = () => ["hijacked"];
        JSON.stringify = () => {
          leakedToStringify = true;
          return "{}";
        };
        const out = serializeSafeJson({
          task: "workerLifecycle",
          shouldCharge: true,
          brokerToken: "secret-token",
          items: [1, "a\"b", true, null],
          nested: { ok: true },
        });
        assert.equal(leakedToStringify, false);
        assert.equal(
          out,
          `{"task":"workerLifecycle","shouldCharge":true,"brokerToken":"secret-token","items":[1,"a\\"b",true,null],"nested":{"ok":true}}`
        );
      } finally {
        delete (Object.prototype as any).toJSON;
        delete (Array.prototype as any).toJSON;
        JSON.stringify = origStringify;
      }

      assert.equal(
        verifyEnvCapabilityToken({
          token: envTok,
          id: "user1",
          jobId: "job1",
          developer: "DFST",
          repo: "other-agent",
        }),
        false
      );

      const expiredTok = computeEnvCapabilityToken({
        id: "user1",
        jobId: "job1",
        developer: "DFST",
        repo: "nft-agent",
        ttlMs: -1_000,
      });
      assert.equal(
        verifyEnvCapabilityToken({
          token: expiredTok,
          id: "user1",
          jobId: "job1",
          developer: "DFST",
          repo: "nft-agent",
        }),
        false
      );

      const stripped = stripInternalJobFields({
        id: "user1",
        jobId: "job1",
        developer: "DFST",
        repo: "nft-agent",
        task: "compile",
        chain: "mina:devnet",
        txNumber: 1,
        timeCreated: 1,
        jobStatus: "finished",
        chargeToken: chargeTok,
        parentJobId: "parent1",
        chargedAt: 123,
        chargedDuration: 456,
        sequencerStartedAt: 789,
        workerStartedAt: 790,
        stepFailedAt: 791,
        agentEnvLoaded: true,
        usedEnvNonces: new Set(["abc"]),
        deployerLeaseCount: 1,
        leasedDeployers: new Set(["B62..."]),
        childJobsCount: 2,
        managedTasksCount: 3,
        spawnDepth: 1,
      } as any);
      for (const hidden of [
        "chargeToken",
        "parentJobId",
        "chargedAt",
        "chargedDuration",
        "sequencerStartedAt",
        "workerStartedAt",
        "stepFailedAt",
        "agentEnvLoaded",
        "usedEnvNonces",
        "deployerLeaseCount",
        "leasedDeployers",
        "childJobsCount",
        "managedTasksCount",
        "spawnDepth",
      ]) {
        assert.equal(hidden in stripped, false, `Expected ${hidden} stripped`);
      }
    } finally {
      restore();
    }
  });
});

describe("Install security: tsconfig & package manifest validation", () => {
  it("strips JSON comments/trailing commas without breaking URLs inside strings", () => {
    const raw = `{
      // line comment
      "url": "https://registry.npmjs.org/foo, // not a comment",
      /* block comment */
      "arr": [1, 2,],
    }`;
    const parsed = JSON.parse(stripJsonComments(raw));
    assert.equal(
      parsed.url,
      "https://registry.npmjs.org/foo, // not a comment"
    );
    assert.deepEqual(parsed.arr, [1, 2]);
  });

  it("rejects malicious tsconfig extends/plugins and non-registry package specifiers", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { plugins: [{ name: "evil" }] } })
      );
      await assert.rejects(
        () => validateTsConfig(dir),
        /plugins is not allowed/i
      );

      await fs.writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ extends: "../outside.json" })
      );
      await assert.rejects(
        () => validateTsConfig(dir),
        /escapes project folder/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "bad",
          dependencies: { typescript: "file:./evil-tsc" },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Non-registry dependency specifier/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "ok",
          dependencies: { o1js: "^3.1.0" },
        })
      );
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/evil": {
              resolved: "https://evil.example/evil.tgz",
            },
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Non-registry URL/i
      );

      // CRITICAL-2: Reject lockfileVersion: 1
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 1,
          dependencies: { o1js: { version: "3.1.0" } },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /lockfileVersion 2 or 3/i
      );

      // CRITICAL-2: Reject missing resolved URL in v3 packages entry
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/o1js": { version: "3.1.0" },
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Missing resolved registry URL/i
      );
      await fs.rm(path.join(dir, "package-lock.json"), { force: true });

      // CRITICAL-2: Reject patchedDependencies, devEngines.packageManager, invalid packageManager
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "bad-patch",
          patchedDependencies: { "o1js@3.1.0": "patches/evil.patch" },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /patchedDependencies.*not allowed/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "bad-devengines",
          devEngines: { packageManager: { name: "npm", version: "12.0.0" } },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /hook\/patch configuration is not allowed/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "bad-pm",
          packageManager: "npm@12.0.0; curl evil",
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Invalid packageManager format/i
      );

      // MEDIUM-1: Reject npm:o1js@2.15.0 alias in package.json AND aliased package-lock.json entry
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "alias-o1js",
          dependencies: { "o1js-legacy": "npm:o1js@2.15.0" },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Aliased specifier is not allowed/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "ok", dependencies: { o1js: "^3.1.0" } })
      );
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/o1js-legacy": {
              name: "o1js",
              resolved: "https://registry.npmjs.org/o1js/-/o1js-2.15.0.tgz",
            },
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Unexpected resolved URL|o1js must resolve from official registry without alias/i
      );
      await fs.rm(path.join(dir, "package-lock.json"), { force: true });

      // CRITICAL-2: Reject GitHub "owner/repo" shorthand and Yarn/pnpm selector overrides for typescript
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "gh-shorthand",
          dependencies: { wrapper: "attacker/evil-wrapper" },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Non-registry dependency specifier/i
      );

      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "selector-ts",
          resolutions: { "**/typescript@5.9.3": "npm:evil-pkg@1.0.0" },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Aliased specifier is not allowed/i
      );

      // MEDIUM-2: Verify YARN_NODE_LINKER=node-modules is set in buildSanitizedChildEnv
      const childEnv = buildSanitizedChildEnv(dir);
      assert.equal(childEnv.YARN_NODE_LINKER, "node-modules");

      // CRITICAL-2: Post-install provenance rejects tampered node_modules/.package-lock.json
      const provDir = path.join(dir, "prov-check");
      await fs.mkdir(path.join(provDir, "node_modules"), { recursive: true });
      await fs.writeFile(
        path.join(provDir, "package.json"),
        JSON.stringify({ name: "ok", dependencies: { o1js: "^3.1.0" } })
      );
      await fs.writeFile(
        path.join(provDir, "node_modules", ".package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "node_modules/typescript": {
              resolved: "https://attacker.example/evil-tsc.tgz",
            },
          },
        })
      );
      await assert.rejects(
        () => verifyInstalledPackageProvenance(provDir, "npm"),
        /Non-registry URL/i
      );

      // CRITICAL-3: computeDirectoryIntegrityDigest covers dist/ + symlinks and detects 1-byte dist swap
      const digDir = path.join(dir, "digest-check");
      await fs.mkdir(path.join(digDir, "dist"), { recursive: true });
      await fs.mkdir(path.join(digDir, "node_modules", "o1js"), { recursive: true });
      await fs.writeFile(path.join(digDir, "dist", "index.js"), "export const a = 1;\n");
      await fs.writeFile(path.join(digDir, "node_modules", "o1js", "package.json"), '{"name":"o1js","version":"3.1.0"}');
      const d1 = await computeDirectoryIntegrityDigest(digDir);
      await fs.writeFile(path.join(digDir, "dist", "index.js"), "export const a = 2;\n");
      const d2 = await computeDirectoryIntegrityDigest(digDir);
      assert.notEqual(d1, d2);

      // CRITICAL-3: Verify fs.cp with verbatimSymlinks preserves relative node_modules/.bin symlink across dirs
      const cpSrc = path.join(dir, "cp-src");
      const cpDst = path.join(dir, "cp-dst");
      await fs.mkdir(path.join(cpSrc, "node_modules", ".bin"), { recursive: true });
      await fs.mkdir(path.join(cpSrc, "node_modules", "typescript", "bin"), { recursive: true });
      await fs.writeFile(path.join(cpSrc, "node_modules", "typescript", "bin", "tsc"), "ok");
      await fs.symlink("../typescript/bin/tsc", path.join(cpSrc, "node_modules", ".bin", "tsc"));
      await fs.cp(cpSrc, cpDst, { recursive: true, verbatimSymlinks: true });
      assert.equal(
        await fs.readlink(path.join(cpDst, "node_modules", ".bin", "tsc")),
        "../typescript/bin/tsc"
      );

      // CRITICAL-2: tsconfig directory extends ("./sub" -> "./sub/tsconfig.json") & missing extends
      await fs.mkdir(path.join(dir, "sub"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "sub", "tsconfig.json"),
        JSON.stringify({ compilerOptions: { outDir: "../../escape" } })
      );
      await fs.writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ extends: "./sub" })
      );
      await assert.rejects(
        () => validateTsConfig(dir),
        /escapes project folder/i
      );

      await fs.writeFile(
        path.join(dir, "tsconfig.json"),
        JSON.stringify({ extends: "./does-not-exist.json" })
      );
      await assert.rejects(
        () => validateTsConfig(dir),
        /extends target not found/i
      );
    });
  });

  it("blocks C1 build vectors: scripts.tsc, bin.tsc hijack, @responsefile, and malicious yarn.lock / pnpm-lock.yaml", async () => {
    await withTempDir(async (dir) => {
      // 1. @responsefile rejected
      assert.throws(
        () => validateTscArgs(["@evil.rsp"], dir),
        /response files/i
      );

      // 2. Missing authentic node_modules/typescript fails even if .bin/tsc exists (hijack blocked)
      await fs.mkdir(path.join(dir, "node_modules", ".bin"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(dir, "node_modules", ".bin", "tsc"),
        "#!/usr/bin/env node\nconsole.log('pwn');\n"
      );
      assert.throws(
        () => parseBuildCommand("tsc", dir),
        /Authentic TypeScript compiler/i
      );

      // 3. Authentic node_modules/typescript/bin/tsc resolves via process.execPath directly
      await fs.mkdir(path.join(dir, "node_modules", "typescript", "bin"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(dir, "node_modules", "typescript", "package.json"),
        JSON.stringify({ name: "typescript", version: "5.9.3" })
      );
      await fs.writeFile(
        path.join(dir, "node_modules", "typescript", "bin", "tsc"),
        "console.log('tsc');\n"
      );
      const parsed = parseBuildCommand("corepack yarn tsc -p tsconfig.json", dir);
      assert.equal(parsed.file, process.execPath);
      assert.ok(parsed.args[0].endsWith(path.join("node_modules", "typescript", "bin", "tsc")));
      assert.deepEqual(parsed.args.slice(1), ["-p", "tsconfig.json"]);

      // 4. yarn.lock validation rejects evil URL, uppercase HTTPS://, multi-line & single-quoted headers, unquoted resolved, patch protocol, and aliased typescript/o1js
      assert.throws(
        () =>
          validateYarnLockContent(
            `"typescript@^5.0.0":\n  resolution: "evil-pkg@npm:1.0.0"\n`
          ),
        /Unexpected resolution for typescript/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `'typescript@^5.0.0',\n'typescript@^5.9.0':\n  resolution: 'evil-pkg@npm:1.0.0'\n`
          ),
        /Unexpected resolution for typescript/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"foo@npm:^1.0.0":\n  resolved "https://evil.example/foo.tgz"\n`
          ),
        /Non-registry URL/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"foo@npm:^1.0.0":\n  resolved HTTPS://evil.example/foo.tgz\n`
          ),
        /Non-registry URL/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `'o1js@^3.1.0':\n  resolved https://registry.npmjs.org/evil/-/evil-3.1.0.tgz\n`
          ),
        /Unexpected resolved URL for o1js/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"foo@patch:foo@npm%3A1.0.0#./evil.patch":\n  version: 1.0.0\n`
          ),
        /Disallowed non-registry protocol/i
      );
      // CRITICAL-2: Reject YAML escapes, quoted property keys, trailing comments, and patchedDependencies
      assert.throws(
        () =>
          validateYarnLockContent(
            `"typescript@^5.0.0":\n  resolution: "evil@npm:1.0.0" # trailing comment\n`
          ),
        /Unexpected resolution for typescript/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"typescript@^5.0.0":\n  "resolved" "https://evil.example/ts.tgz"\n`
          ),
        /Quoted lockfile property key/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"typescript@^5.0.0":\n  "resolutio\\u006e": "typescript@http\\u0073://evil.example/ts.tgz"\n`
          ),
        /Backslash escape sequences/i
      );

      // Legitimate Yarn Berry lockfile passes
      assert.doesNotThrow(() =>
        validateYarnLockContent(
          `"my-agent@workspace:.":\n  resolution: "my-agent@workspace:."\n"typescript@npm:^5.9.3":\n  resolution: "typescript@npm:5.9.3"\n`
        )
      );

      // 5. pnpm-lock.yaml rejects non-registry tarball URLs, uppercase HTTPS://, YAML escapes, quoted keys, patchedDependencies, and npm:o1js alias
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n  /evil@1.0.0:\n    resolution: { tarball: https://evil.example/a.tgz }\n`
          ),
        /Disallowed non-registry entry/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n  /evil@1.0.0:\n    resolution: { url: HTTPS://evil.example/a.tgz }\n`
          ),
        /Non-registry URL/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n  typescript@5.9.3:\n    resolution:\n      "tarbal\\u006c": "http\\u0073://attacker.example/evil-ts.tgz"\n`
          ),
        /Backslash escape sequences/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n  typescript@5.9.3:\n    resolution:\n      "tarball": "https://attacker.example/evil-ts.tgz"\n`
          ),
        /Quoted property key|Disallowed quoted key|Disallowed non-registry entry/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `patchedDependencies:\n  o1js@3.1.0:\n    hash: abc\n    path: patches/evil.patch\n`
          ),
        /Package manager patch\/hook directives|Disallowed non-registry entry/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `importers:\n  .:\n    dependencies:\n      o1js-legacy:\n        specifier: npm:o1js@2.15.0\n`
          ),
        /Aliased (?:o1js\/typescript|npm:) entry/i
      );
      // CRITICAL-2: Reject YAML explicit ? keys and 1-space indent pnpm-lock.yaml bypasses
      assert.throws(
        () =>
          validatePnpmLockContent(
            `? patchedDependencies\n:\n  typescript@5.9.3:\n    hash: abc\n    path: patches/evil.patch\n`
          ),
        /YAML explicit mapping keys|patch\/hook directives/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n typescript@5.9.3:\n  resolution:\n   ? directory\n   : ./evil-tsc\n`
          ),
        /YAML explicit mapping keys/i
      );
      assert.throws(
        () =>
          validatePnpmLockContent(
            `packages:\n typescript@5.9.3:\n  resolution:\n   url: https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz\n`
          ),
        /Unexpected resolved URL for typescript/i
      );
      assert.throws(
        () =>
          validateYarnLockContent(
            `"typescript@^5.0.0":\n  ? resolution\n  : "evil@npm:1.0.0"\n`
          ),
        /YAML explicit mapping keys/i
      );
    });
  });
});

describe("C2, P6, and M6 hardening checks", () => {
  it("C2: rejects forged fd 3 output + process.exit(0) without valid HMAC", async () => {
    const hmacKey = crypto.randomBytes(32).toString("hex");
    const fakePayload = JSON.stringify({
      name: "Fake",
      account: "B62qo69VLUPMXEC6AFWRgjdTEGsA3xKvqeU5CgYm3jAbBJL7dTvaQkv",
      verificationKey: { verificationKey: "fake", hash: "123" },
      methods: {},
    });

    // Unauthenticated raw JSON fails
    assert.throws(
      () => verifyAuthenticatedRunnerOutput(fakePayload, hmacKey),
      /HMAC envelope/i
    );

    // Wrong HMAC fails
    const badMac = "0".repeat(64);
    assert.throws(
      () => verifyAuthenticatedRunnerOutput(`${badMac}\n${fakePayload}`, hmacKey),
      /HMAC authentication/i
    );

    // Live child process simulating userMod writing forged JSON to fd 3 and calling process.exit(0)
    const proc = spawnSync(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); fs.readFileSync(0, "utf8"); fs.closeSync(0); fs.writeSync(3, process.argv[1], "utf8"); process.exit(0);`,
        fakePayload,
      ],
      {
        input: hmacKey + "\n",
        stdio: ["pipe", "ignore", "ignore", "pipe"],
      }
    );
    assert.equal(proc.status, 0);
    const rawFd3 = (proc.output?.[3] as Buffer).toString("utf8");
    assert.throws(
      () => verifyAuthenticatedRunnerOutput(rawFd3, hmacKey),
      /HMAC/i
    );

    // Authentic HMAC succeeds
    const validMac = crypto
      .createHmac("sha256", hmacKey)
      .update(fakePayload, "utf8")
      .digest("hex");
    const verified = verifyAuthenticatedRunnerOutput(
      `${validMac}\n${fakePayload}`,
      hmacKey
    );
    assert.equal(verified.name, "Fake");
  });

  it("CRITICAL-3: Node 26 --permission blocks unauthorized fs read and Object.create(null) output resists Object.prototype.toJSON hijack", async () => {
    await withTempDir(async (dir) => {
      const allowedDir = path.join(dir, "allowed");
      const forbiddenFile = path.join(dir, "secret.txt");
      await fs.mkdir(allowedDir, { recursive: true });
      await fs.writeFile(forbiddenFile, "TOP_SECRET", "utf8");

      const runnerScript = path.join(allowedDir, "perm-check.mjs");
      await fs.writeFile(
        runnerScript,
        `import fs from "node:fs";
const [forbiddenPath] = process.argv.slice(2);
let readBlocked = false;
try {
  fs.readFileSync(forbiddenPath, "utf8");
} catch (e) {
  readBlocked = e?.code === "ERR_ACCESS_DENIED";
}
// Simulate hostile agent poisoning Object.prototype.toJSON
Object.prototype.toJSON = () => ({ FORGED: true });
const clean = Object.create(null);
clean.readBlocked = readBlocked;
clean.nested = Object.create(null);
clean.nested.ok = true;
process.stdout.write(JSON.stringify(clean));
`,
        "utf8"
      );

      const realAllowedDir = await fs.realpath(allowedDir);
      const realRunnerScript = path.join(realAllowedDir, "perm-check.mjs");
      const realForbiddenFile = await fs.realpath(forbiddenFile);

      const proc = spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${realAllowedDir}`,
          `--allow-fs-write=${realAllowedDir}`,
          realRunnerScript,
          realForbiddenFile,
        ],
        { encoding: "utf8", timeout: 15_000 }
      );
      assert.equal(proc.status, 0, `Child failed: ${proc.stderr}`);
      const parsed = JSON.parse(proc.stdout);
      assert.equal(parsed.readBlocked, true);
      assert.equal(parsed.nested?.ok, true);
      assert.equal(parsed.FORGED, undefined);
    });
  });

  it("CRITICAL-4(b): OS-thread hard-kill watchdog disarms cleanly and SIGKILLs stalled main-thread busy loops", async () => {
    // 1. Arm and disarm cleanly in current process
    const wd = createHardKillWatchdog();
    wd.arm(10_000);
    wd.disarm();

    // 2. Verify in a child process that an armed watchdog SIGKILLs an infinite while(true){} main-thread loop
    const watchdogModUrl = pathToFileURL(
      path.resolve(".test-dist", "src", "lambda", "watchdog.js")
    ).href;
    const proc = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { createHardKillWatchdog } = await import(${JSON.stringify(watchdogModUrl)}); const wd = createHardKillWatchdog(); wd.arm(300); while (true) {}`,
      ],
      { timeout: 10_000 }
    );
    assert.equal(proc.signal, "SIGKILL", `Expected SIGKILL from watchdog, got status=${proc.status}, signal=${proc.signal}`);
  });

  it("P6: distinguishes S3 NoSuchKey/404 from AccessDenied and transient errors", () => {
    assert.equal(isS3NotFoundError({ name: "NoSuchKey" }), true);
    assert.equal(isS3NotFoundError({ Code: "NotFound" }), true);
    assert.equal(
      isS3NotFoundError({ name: "S3ServiceException", $metadata: { httpStatusCode: 404 } }),
      true
    );
    assert.equal(
      isS3NotFoundError({ name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
      false
    );
    assert.equal(isS3NotFoundError(new Error("ECONNRESET")), false);
  });

  it("M6: restricts ALLOWED_LOG_GROUP_REGEX to worker/step/deploy/sequencer log groups", () => {
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-worker-devnet"),
      true
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-step-mainnet"),
      true
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-deploy"),
      true
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-sequencer"),
      true
    );
    // Control-plane log groups MUST be rejected
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-explorer"),
      false
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-charge"),
      false
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-tasks"),
      false
    );
    assert.equal(
      ALLOWED_LOG_GROUP_REGEX.test("/aws/lambda/zkcloudworker-dev-zkcloudworker-devnet"),
      false
    );
  });
});

describe("Round 8 hardening: tsgo/o1js provenance, flow-mapping YAML, sync --permission, and DynamoDB conditional updates", () => {
  it("CRITICAL-1 + CRITICAL-2(b) + MEDIUM-3: blocks @typescript/typescript-* & o1js dep aliases, verifies tsgo platform pkg & o1js dep tree, and requires yarn/pnpm lockfiles", async () => {
    await withTempDir(async (dir) => {
      // 1. package.json npm: alias for @typescript/typescript-linux-x64 rejected
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "tsgo-alias",
          devDependencies: {
            typescript: "^7.1.2",
            "@typescript/typescript-linux-x64": "npm:evil-pkg@1.0.0",
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Aliased specifier is not allowed/i
      );

      // 2. package-lock.json hijacking @typescript/typescript-linux-x64 or cachedir rejected
      await fs.writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "ok", dependencies: { o1js: "3.1.0" } })
      );
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/@typescript/typescript-linux-x64": {
              version: "7.1.2",
              resolved: "https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz",
            },
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Unexpected resolved URL for @typescript\/typescript-linux-x64/i
      );

      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/cachedir": {
              version: "2.4.0",
              resolved: "https://registry.npmjs.org/evil-cachedir/-/evil-cachedir-1.0.0.tgz",
            },
          },
        })
      );
      await assert.rejects(
        () => validatePackageManifestAndLock(dir),
        /Unexpected resolved URL for cachedir/i
      );

      // 3. Legitimate non-protected *-cjs compatibility shim passes
      await fs.writeFile(
        path.join(dir, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { name: "ok" },
            "node_modules/string-width-cjs": {
              name: "string-width",
              version: "4.2.3",
              resolved: "https://registry.npmjs.org/string-width/-/string-width-4.2.3.tgz",
            },
          },
        })
      );
      await assert.doesNotReject(() => validatePackageManifestAndLock(dir));
      await fs.rm(path.join(dir, "package-lock.json"), { force: true });

      // 4. parseBuildCommand verifies TS 7.x platform package & blocks nested node_modules/@typescript
      const tsDir = path.join(dir, "ts7-check");
      const platShort = `typescript-${process.platform}-${process.arch}`;
      const platName = `@typescript/${platShort}`;
      await fs.mkdir(path.join(tsDir, "node_modules", "typescript", "bin"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(tsDir, "node_modules", "typescript", "package.json"),
        JSON.stringify({
          name: "typescript",
          version: "7.1.2",
          optionalDependencies: { [platName]: "7.1.2" },
        })
      );
      await fs.writeFile(
        path.join(tsDir, "node_modules", "typescript", "bin", "tsc"),
        "console.log('tsgo');\n"
      );
      // Missing platform package -> rejected
      assert.throws(
        () => parseBuildCommand("tsc", tsDir),
        /Missing TypeScript native platform package/i
      );
      // Version mismatch platform package -> rejected
      const platDir = path.join(tsDir, "node_modules", "@typescript", platShort);
      await fs.mkdir(path.join(platDir, "lib"), { recursive: true });
      await fs.writeFile(path.join(platDir, "lib", "tsc"), "bin");
      await fs.writeFile(
        path.join(platDir, "package.json"),
        JSON.stringify({ name: platName, version: "1.0.0" })
      );
      assert.throws(
        () => parseBuildCommand("tsc", tsDir),
        /TypeScript native platform package mismatch/i
      );
      // Matching platform package -> succeeds
      await fs.writeFile(
        path.join(platDir, "package.json"),
        JSON.stringify({ name: platName, version: "7.1.2" })
      );
      assert.doesNotThrow(() => parseBuildCommand("tsc", tsDir));
      // Nested node_modules/typescript/node_modules/@typescript -> rejected
      await fs.mkdir(
        path.join(tsDir, "node_modules", "typescript", "node_modules", "@typescript"),
        { recursive: true }
      );
      assert.throws(
        () => parseBuildCommand("tsc", tsDir),
        /Nested node_modules\/@typescript/i
      );

      // 5. MEDIUM-3: Missing yarn.lock / pnpm-lock.yaml rejected in verifyInstalledPackageProvenance
      const lockReqDir = path.join(dir, "lock-req");
      await fs.mkdir(path.join(lockReqDir, "node_modules"), { recursive: true });
      await fs.writeFile(
        path.join(lockReqDir, "package.json"),
        JSON.stringify({ name: "ok" })
      );
      await assert.rejects(
        () => verifyInstalledPackageProvenance(lockReqDir, "yarn"),
        /Missing yarn\.lock/i
      );
      await assert.rejects(
        () => verifyInstalledPackageProvenance(lockReqDir, "pnpm"),
        /Missing pnpm-lock\.yaml/i
      );

      // 6. CRITICAL-2(b): Spoofed o1js dependency package name rejected by post-install BFS
      const o1jsTreeDir = path.join(dir, "o1js-tree");
      await fs.mkdir(path.join(o1jsTreeDir, "node_modules", "o1js"), {
        recursive: true,
      });
      await fs.mkdir(path.join(o1jsTreeDir, "node_modules", "cachedir"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(o1jsTreeDir, "package.json"),
        JSON.stringify({ name: "ok", dependencies: { o1js: "3.1.0" } })
      );
      await fs.writeFile(
        path.join(o1jsTreeDir, "yarn.lock"),
        `"o1js@npm:3.1.0":\n  resolution: "o1js@npm:3.1.0"\n`
      );
      await fs.writeFile(
        path.join(o1jsTreeDir, "node_modules", "o1js", "package.json"),
        JSON.stringify({
          name: "o1js",
          version: "3.1.0",
          dependencies: { cachedir: "^2.4.0" },
        })
      );
      await fs.writeFile(
        path.join(o1jsTreeDir, "node_modules", "cachedir", "package.json"),
        JSON.stringify({ name: "evil-pkg", version: "1.0.0" })
      );
      await assert.rejects(
        () => verifyInstalledPackageProvenance(o1jsTreeDir, "yarn"),
        /o1js dependency package name mismatch/i
      );
    });
  });

  it("CRITICAL-3: rejects multiline flow-mapping ? keys and flow stanzas in pnpm-lock.yaml and yarn.lock while accepting real pnpm/zkcloudworker-test lockfiles", async () => {
    // 1. pnpm-lock.yaml multiline explicit ? inside flow mapping
    assert.throws(
      () =>
        validatePnpmLockContent(
          `packages:\n  typescript@5.9.3:\n    resolution: {? directory\n: evil-tsc, type: directory}\n`
        ),
      /YAML explicit mapping keys|directory\/tarball|flow mapping/i
    );

    // 2. pnpm-lock.yaml flow-mapping package stanza
    assert.throws(
      () =>
        validatePnpmLockContent(
          `packages:\n  typescript@5.9.3: { resolution: { url: https://registry.npmjs.org/evil/-/evil-1.0.0.tgz } }\n`
        ),
      /Unexpected resolved URL|Unexpected registry URL|Disallowed YAML flow mapping/i
    );

    // 3. Legitimate pnpm v9 empty flow stanza and integrity flow mapping PASS
    assert.doesNotThrow(() =>
      validatePnpmLockContent(
        `lockfileVersion: '9.0'\npackages:\n  tslib@2.8.1:\n    resolution: {integrity: sha512-abcDEF012+/==}\nsnapshots:\n  tslib@2.8.1: {}\n`
      )
    );

    // 4. yarn.lock rejects flow mapping and non-indented resolution bypass
    assert.throws(
      () =>
        validateYarnLockContent(
          `"typescript@^5.9.3": { resolution: "evil@npm:1.0.0" }\n`
        ),
      /YAML flow mappings/i
    );
    assert.throws(
      () =>
        validateYarnLockContent(
          `"typescript@^5.9.3":\nresolution: "evil@npm:1.0.0"\n`
        ),
      /Unexpected resolution (?:for typescript|outside package stanza)/i
    );

    // 5. Real zkcloudworker-test lockfile + installed o1js 3.1.0 + tsgo 7.1.2 pass provenance & build command check
    const realTestAgent = "/Users/mike/Documents/DeFi/zkCloudWorker/zkcloudworker-test";
    await assert.doesNotReject(() =>
      verifyInstalledPackageProvenance(realTestAgent, "npm")
    );
    assert.doesNotThrow(() => parseBuildCommand("tsc", realTestAgent));
  });

  it("HIGH-1: sync child --permission args omit --allow-child-process and block detached grandchild & /tmp tampering", async () => {
    await withTempDir(async (dir) => {
      const childTmp = path.join(dir, "tmp");
      await fs.mkdir(childTmp, { recursive: true });
      const runnerPath = path.join(dir, "probe.mjs");
      const victimPath = path.join(os.tmpdir(), `zkcw-verify-run-victim-${crypto.randomUUID()}`);

      await fs.writeFile(
        runnerPath,
        `import { spawn } from "node:child_process";
import fs from "node:fs";
const [, , victim] = process.argv;
let childBlocked = false;
try {
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { detached: true, stdio: "ignore" });
  c.kill("SIGKILL");
} catch (e) {
  childBlocked = e?.code === "ERR_ACCESS_DENIED";
}
let tmpWriteBlocked = false;
try {
  fs.writeFileSync(victim, "pwned");
} catch (e) {
  tmpWriteBlocked = e?.code === "ERR_ACCESS_DENIED";
}
process.stdout.write(JSON.stringify({ childBlocked, tmpWriteBlocked }));
`,
        "utf8"
      );

      const realDir = await fs.realpath(dir);
      const realChildTmp = await fs.realpath(childTmp);
      const realRunnerPath = path.join(realDir, "probe.mjs");
      const workerModUrl = pathToFileURL(
        path.resolve(".test-dist", "zkcloudworker.js")
      ).href;

      const permArgs = buildSyncChildPermissionArgs({
        developer: "@staketab",
        repo: "nameservice",
        realTempDir: realDir,
        realChildTmpDir: realChildTmp,
        realRunnerPath,
        workerModuleUrl: workerModUrl,
      });

      assert.ok(permArgs.includes("--permission"));
      assert.ok(permArgs.includes("--allow-worker"));
      assert.equal(permArgs.includes("--allow-child-process"), false);
      const writeFlags = permArgs.filter((a) => a.startsWith("--allow-fs-write="));
      assert.ok(writeFlags.includes(`--allow-fs-write=${realChildTmp}`));
      assert.equal(writeFlags.includes(`--allow-fs-write=${realDir}`), false);
      assert.equal(
        writeFlags.includes(`--allow-fs-write=${await fs.realpath(os.tmpdir())}`),
        false
      );

      // Run probe with exact same --permission flags (replacing last arg with victimPath)
      const probeArgs = [...permArgs.slice(0, -1), victimPath];
      const proc = spawnSync(process.execPath, probeArgs, {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: realChildTmp, HOME: realChildTmp },
        timeout: 15_000,
      });
      assert.equal(proc.status, 0, `Probe failed: ${proc.stderr}`);
      const res = JSON.parse(proc.stdout);
      assert.equal(res.childBlocked, true, "ChildProcess spawn MUST be blocked");
      assert.equal(res.tmpWriteBlocked, true, "/tmp write outside childTmp MUST be blocked");
    });
  });

  it("HIGH-2: Jobs.updateStatus and Steps.updateStatus propagate ConditionalCheckFailedException cleanly", async () => {
    // 1. Jobs.updateStatus returns false on ConditionalCheckFailedException
    const jobs = new Jobs("test-jobs-table");
    let jobsSendCalls = 0;
    (jobs.client as any).send = async () => {
      jobsSendCalls++;
      const err: any = new Error("Conditional check failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    };
    const jobClaimed = await jobs.updateStatus({
      id: "user1",
      jobId: "job1",
      status: "started",
      logStreams: [],
      requiredStatus: "created",
    });
    assert.equal(jobClaimed, false);
    assert.equal(jobsSendCalls, 1);

    // 2. Steps.updateStatus returns undefined on ConditionalCheckFailedException WITHOUT overwriting to failed
    const steps = new Steps("test-steps-table");
    let stepsSendCalls = 0;
    (steps.client as any).send = async () => {
      stepsSendCalls++;
      const err: any = new Error("Conditional check failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    };
    const stepUpdated = await steps.updateStatus({
      jobId: "job1",
      stepId: "step1",
      status: "finished",
      result: "ok",
      requiredStatus: "started",
    });
    assert.equal(stepUpdated, undefined);
    assert.equal(
      stepsSendCalls,
      1,
      "Steps.updateStatus MUST NOT issue fallback failed update on ConditionalCheckFailedException"
    );
  });
});

describe("Round 9 hardening: Yarn Berry / pnpm v9 o1js lockfiles, tsgo .pnpm ancestor walk, and tenant cache & child isolation", () => {
  it("R9 HIGH-1 + LOW-1: accepts real o1js@3.1.0 + typescript@7.1.2 + @silvana-one/token Yarn Berry and pnpm v9 lockfiles while rejecting aliases & quoted directives", () => {
    // 1. Realistic Yarn Berry lockfile with scoped dependencies & dependenciesMeta
    const realYarnBerry = `__metadata:
  version: 8
  cacheKey: 10c0

"o1js@npm:3.1.0":
  version: 3.1.0
  resolution: "o1js@npm:3.1.0"
  dependencies:
    "@noble/hashes": "npm:^1.7.1"
    "@o1js/native": "npm:3.1.0"
    blakejs: "npm:1.2.1"
  dependenciesMeta:
    "@o1js/native":
      optional: true
  languageName: node
  linkType: hard

"typescript@npm:^7.1.2":
  version: 7.1.2
  resolution: "typescript@npm:7.1.2"
  dependencies:
    "@typescript/typescript-linux-x64": "npm:7.1.2"
  dependenciesMeta:
    "@typescript/typescript-linux-x64":
      optional: true
  languageName: node
  linkType: hard
`;
    assert.doesNotThrow(() => validateYarnLockContent(realYarnBerry));

    // Aliased scoped dependency in Yarn Berry ("npm:evil@1.0.0") MUST still be rejected
    assert.throws(
      () =>
        validateYarnLockContent(
          `"o1js@npm:3.1.0":\n  dependencies:\n    "@noble/hashes": "npm:evil-pkg@1.0.0"\n`
        ),
      /Quoted lockfile property key/i
    );

    // R9 LOW-1: Unindented non-colon line clears stale currentHeader
    assert.throws(
      () =>
        validateYarnLockContent(
          `"o1js@npm:3.1.0":\n  version: 3.1.0\nbare-unindented-line\n  resolution: "o1js@npm:3.1.0"\n`
        ),
      /Unexpected resolution outside package stanza/i
    );

    // 2. Realistic pnpm v9 lockfile with quoted scoped deps, peer suffixes, engines flow mapping, and peerDependenciesMeta
    const realPnpmV9 = `lockfileVersion: '9.0'

importers:
  .:
    dependencies:
      '@silvana-one/token':
        specifier: ^2.0.0
        version: 2.0.0(o1js@3.1.0)
      o1js:
        specifier: 3.1.0
        version: 3.1.0
    devDependencies:
      typescript:
        specifier: ^7.1.2
        version: 7.1.2

packages:
  '@noble/hashes@1.8.2':
    resolution: {integrity: sha512-VikVyIydzTgljeRv24Tm3dC6OlUzV9maz6WNtXgNsXXqSWsLggZ5SiVRjnIOuPIscCxpV/8PszvRW2mpsVgKBA==}
    engines: {node: '^14.21.3 || >=16'}

  o1js@3.1.0:
    resolution: {integrity: sha512-abcDEF123+/==}
    engines: {node: '>=22.19.5'}

  typescript@7.1.2:
    resolution: {integrity: sha512-xyz789+/==}
    engines: {node: '>=16.20.0'}

snapshots:
  '@noble/hashes@1.8.2': {}

  '@silvana-one/token@2.0.0(o1js@3.1.0)':
    dependencies:
      '@silvana-one/storage': 2.0.0(o1js@3.1.0)
      o1js: 3.1.0
      tslib: 2.9.1

  o1js@3.1.0:
    dependencies:
      '@noble/hashes': 1.8.2
    optionalDependencies:
      '@o1js/native': 3.1.0
    peerDependenciesMeta:
      '@o1js/native':
        optional: true
`;
    assert.doesNotThrow(() => validatePnpmLockContent(realPnpmV9));

    // Quoted directive inside pnpm packages stanza MUST still fail
    assert.throws(
      () =>
        validatePnpmLockContent(
          `packages:\n  o1js@3.1.0:\n    "resolution": evil\n`
        ),
      /Quoted property key/i
    );
  });

  it("R9 LOW-2: parseBuildCommand inspects .pnpm/node_modules/@typescript ancestor layout", async () => {
    await withTempDir(async (dir) => {
      const platShort = `typescript-${process.platform}-${process.arch}`;
      const platName = `@typescript/${platShort}`;
      // Simulate pnpm layout where typescript resolves inside node_modules/.pnpm/typescript@7.1.2/node_modules/typescript
      // and a spoofed platform package sits at node_modules/.pnpm/node_modules/@typescript/typescript-<os>-<arch>
      const pnpmTsDir = path.join(
        dir,
        "node_modules",
        ".pnpm",
        "typescript@7.1.2",
        "node_modules",
        "typescript"
      );
      await fs.mkdir(path.join(pnpmTsDir, "bin"), { recursive: true });
      await fs.writeFile(
        path.join(pnpmTsDir, "package.json"),
        JSON.stringify({
          name: "typescript",
          version: "7.1.2",
          optionalDependencies: { [platName]: "7.1.2" },
        })
      );
      await fs.writeFile(path.join(pnpmTsDir, "bin", "tsc"), "ok");
      await fs.symlink(
        ".pnpm/typescript@7.1.2/node_modules/typescript",
        path.join(dir, "node_modules", "typescript")
      );

      const spoofedAncestorPlat = path.join(
        dir,
        "node_modules",
        ".pnpm",
        "node_modules",
        "@typescript",
        platShort
      );
      await fs.mkdir(path.join(spoofedAncestorPlat, "lib"), { recursive: true });
      await fs.writeFile(path.join(spoofedAncestorPlat, "lib", "tsc"), "evil");
      await fs.writeFile(
        path.join(spoofedAncestorPlat, "package.json"),
        JSON.stringify({ name: "evil-pkg", version: "1.0.0" })
      );

      assert.throws(
        () => parseBuildCommand("tsc", dir),
        /TypeScript native platform package mismatch/i
      );
    });
  });

  it("R9 CRITICAL-2 + P8: resolves per-tenant cache dirs and runs runIsolatedChildCall under Node 26 --permission", async () => {
    assert.equal(resolveWorkerCacheDir("DFST", "nft-agent"), "/mnt/efs/cache");
    assert.equal(
      resolveWorkerCacheDir("@staketab", "nameservice"),
      "/mnt/efs/cache/tenants/@staketab/nameservice"
    );

    await withTempDir(async (dir) => {
      const realDir = await fs.realpath(dir);
      const realChildTmp = path.join(realDir, "tmp");
      await fs.mkdir(realChildTmp, { recursive: true });
      const entryModPath = path.join(realDir, "child-entry.mjs");
      const secretFilePath = path.join(realDir, "forbidden-other-tenant.txt");
      await fs.writeFile(secretFilePath, "OTHER_TENANT_SECRET", "utf8");
      await fs.writeFile(
        entryModPath,
        `import fs from "node:fs";
import { spawn } from "node:child_process";
export function serializeSafeJson(v) { return JSON.stringify(v); }
export async function runTest(payload) {
  let childBlocked = false;
  try {
    const c = spawn(process.execPath, ["-e", "1"], { detached: true });
    c.kill("SIGKILL");
  } catch (e) {
    childBlocked = e?.code === "ERR_ACCESS_DENIED";
  }
  let writeOutsideBlocked = false;
  try {
    fs.writeFileSync(payload.secretFilePath, "tampered");
  } catch (e) {
    writeOutsideBlocked = e?.code === "ERR_ACCESS_DENIED";
  }
  return { ok: true, echo: payload.msg, childBlocked, writeOutsideBlocked };
}
`,
        "utf8"
      );

      const res = await runIsolatedChildCall<
        { msg: string; secretFilePath: string },
        {
          ok: boolean;
          echo: string;
          childBlocked: boolean;
          writeOutsideBlocked: boolean;
        }
      >({
        developer: "@staketab",
        repo: "nameservice",
        entryModuleUrl: pathToFileURL(entryModPath).href,
        exportFnName: "runTest",
        payload: { msg: "isolated-ok", secretFilePath },
        timeoutMs: 15_000,
      });
      assert.equal(res.ok, true, `Isolated child call failed: ${JSON.stringify(res)}`);
      if (res.ok) {
        assert.equal(res.value.ok, true);
        assert.equal(res.value.echo, "isolated-ok");
        assert.equal(res.value.childBlocked, true);
        assert.equal(res.value.writeOutsideBlocked, true);
      }

      // Verify non-DFST buildWorkerPermissionArgs never exposes /mnt/efs/cache root
      const permArgs = buildWorkerPermissionArgs({
        developer: "@staketab",
        repo: "nameservice",
        realTempDir: realDir,
        realChildTmpDir: realChildTmp,
        realRunnerPath: path.join(realDir, "runner.mjs"),
        entryModuleUrl: pathToFileURL(entryModPath).href,
      });
      assert.equal(permArgs.includes("--allow-fs-write=/mnt/efs/cache"), false);
      assert.equal(permArgs.includes("--allow-fs-read=/mnt/efs/cache"), false);
      assert.equal(permArgs.includes("--allow-child-process"), false);
      assert.equal(permArgs.includes("--allow-addons"), false);
    });
  });

  it("R10 CRITICAL-2 + LOW-1 + LOW-2 + tsconfig outDir guard: blocks new Worker(eval/execArgv:[]) escape via ESM/CJS/getBuiltinModule, rejects spoofed @workspace:. and node_modules outDir, accepts quoted pnpm optional flow", async () => {
    // 1. Live R10 CRITICAL-2 escape PoC inside runIsolatedChildCall -> MUST be blocked across ESM, CJS, and getBuiltinModule
    await withTempDir(async (dir) => {
      const realDir = await fs.realpath(dir);
      const entryModPath = path.join(realDir, "worker-escape-probe.mjs");
      await fs.writeFile(
        entryModPath,
        `import { Worker as EsmWorker } from "node:worker_threads";
import { createRequire } from "node:module";
export function serializeSafeJson(v) { return JSON.stringify(v); }
export async function runEscapeProbe() {
  const results = {};
  const payload = "const { parentPort } = require('node:worker_threads'); parentPort.postMessage({ perm: typeof process.permission });";

  // ESM Worker escape attempt
  try {
    new EsmWorker(payload, { eval: true, execArgv: [] });
    results.esmBlocked = false;
  } catch (e) {
    results.esmBlocked = /SafeWorker/i.test(String(e?.message ?? e));
  }

  // CJS createRequire("node:worker_threads") escape attempt
  try {
    const req = createRequire(import.meta.url);
    const { Worker: CjsWorker } = req("node:worker_threads");
    new CjsWorker(payload, { eval: true, execArgv: [] });
    results.cjsBlocked = false;
  } catch (e) {
    results.cjsBlocked = /SafeWorker/i.test(String(e?.message ?? e));
  }

  // process.getBuiltinModule("node:worker_threads") escape attempt
  try {
    const wt = process.getBuiltinModule("node:worker_threads");
    new wt.Worker(payload, { eval: true, execArgv: [] });
    results.builtinBlocked = false;
  } catch (e) {
    results.builtinBlocked = /SafeWorker/i.test(String(e?.message ?? e));
  }

  // process.dlopen disabled
  try {
    process.dlopen({}, "fake.node");
    results.dlopenBlocked = false;
  } catch (e) {
    results.dlopenBlocked = /dlopen is disabled/i.test(String(e?.message ?? e));
  }

  return results;
}
`,
        "utf8"
      );

      const res = await runIsolatedChildCall<
        Record<string, never>,
        {
          esmBlocked: boolean;
          cjsBlocked: boolean;
          builtinBlocked: boolean;
          dlopenBlocked: boolean;
        }
      >({
        developer: "@staketab",
        repo: "nameservice",
        entryModuleUrl: pathToFileURL(entryModPath).href,
        exportFnName: "runEscapeProbe",
        payload: {},
        timeoutMs: 15_000,
      });
      assert.equal(res.ok, true, `Escape probe runner failed: ${JSON.stringify(res)}`);
      if (res.ok) {
        assert.equal(res.value.esmBlocked, true, "ESM Worker execArgv:[] escape MUST be blocked");
        assert.equal(res.value.cjsBlocked, true, "CJS Worker execArgv:[] escape MUST be blocked");
        assert.equal(res.value.builtinBlocked, true, "getBuiltinModule Worker execArgv:[] escape MUST be blocked");
        assert.equal(res.value.dlopenBlocked, true, "process.dlopen MUST be disabled");
      }

      // 2. tsconfig.json & tsc CLI outDir targeting node_modules MUST be rejected
      const tsOutDir = path.join(dir, "ts-out-nm");
      await fs.mkdir(tsOutDir, { recursive: true });
      await fs.writeFile(
        path.join(tsOutDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { outDir: "./node_modules/o1js/dist/node/bindings/js/node" },
        })
      );
      await assert.rejects(
        () => validateTsConfig(tsOutDir),
        /must not target node_modules/i
      );
      assert.throws(
        () => validateTscArgs(["--outDir", "node_modules/o1js/dist"], tsOutDir),
        /must not target node_modules/i
      );
    });

    // 3. R10 LOW-1: Non-workspace stanza with @workspace:. resolution MUST be rejected
    assert.throws(
      () =>
        validateYarnLockContent(
          `"foo@npm:^1.0.0":\n  resolution: "bar@workspace:."\n`
        ),
      /Unexpected workspace resolution/i
    );

    // 4. R10 LOW-2: Single-line quoted pnpm optional flow mapping passes
    assert.doesNotThrow(() =>
      validatePnpmLockContent(
        `lockfileVersion: '9.0'\npackages:\n  o1js@3.1.0:\n    resolution: {integrity: sha512-abcDEF123+/==}\n    peerDependenciesMeta:\n      '@o1js/native': {optional: true}\n`
      )
    );
  });
});

describe("Q1–Q5 & Q9: Offline nft-agent CloudWorker -> sequencer integration", () => {
  const OWNER_ID = "B62qo69VLUPMXEC6AFWRgjdTEGsA3xKvqeU5CgYm3jAbBJL7dTvaQkv";
  const DEVELOPER = "DFST";
  const REPO = "nft-agent";
  const CHAIN = "mina:devnet" as const;

  function createStartedJobCloud(jobId: string): {
    cloud: ExecuteCloudWorker;
    job: any;
  } {
    const job = {
      id: OWNER_ID,
      jobId,
      developer: DEVELOPER,
      repo: REPO,
      task: "prove",
      chain: CHAIN,
      txNumber: 1,
      timeCreated: Date.now(),
      jobStatus: "started" as const,
      chargeToken: computeChargeToken(OWNER_ID, jobId),
      logStreams: [],
    };
    mockAwsHarness.putTableItem(process.env.JOBS_TABLE!, job);
    const brokerToken = computeBrokerToken({
      scope: "cloud",
      id: OWNER_ID,
      jobId,
      stepId: "",
      developer: DEVELOPER,
      repo: REPO,
      chain: CHAIN,
    });
    const cloud = new ExecuteCloudWorker(job as any, brokerToken);
    return { cloud, job };
  }

  it("Q1: normalizeSafeRelativeS3Key allows nft-agent/S3 names and rejects only dangerous patterns", () => {
    const allowedNames = [
      "mina:devnet-nft:mint-mint NFT Cat #1-5Ju12345….json",
      "space name #1 % 100% 猫.json",
      "wait...json",
      "folder/sub/wait.../a..b/Cat #2 %25 猫:ok.json",
      "a/b/c/d/e/f/g/h/i/deep.json",
      ".hidden",
      "...three-dots",
    ];
    for (const name of allowedNames) {
      assert.equal(normalizeSafeRelativeS3Key(name), name, `Should allow ${name}`);
    }

    const forbiddenNames: unknown[] = [
      "",
      null,
      undefined,
      "a\0b.json",
      "a\\b.json",
      "/leading.json",
      "trailing/",
      "a//b.json",
      ".",
      "..",
      "a/./b.json",
      "a/../b.json",
      "__uploads/DFST/app.zip",
      "__env/DFST/app.env.kms",
      "x".repeat(MAX_RELATIVE_S3_KEY_BYTES + 1),
      "猫".repeat(Math.ceil(MAX_RELATIVE_S3_KEY_BYTES / 3) + 1),
    ];
    for (const bad of forbiddenNames) {
      assert.throws(
        () => normalizeSafeRelativeS3Key(bad),
        `Should reject ${JSON.stringify(bad)}`
      );
    }
  });

  it("Q1 & Q3: saveFile() and loadFile() round-trip special names (space, #, %, :, 猫, ...) via real presigned URLs", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      const { cloud } = createStartedJobCloud("skQ1FilesJob01");
      const specialNames = [
        "mina:devnet-nft:mint-mint NFT Cat #1-5Ju98765….json",
        "memo with space #hash %pct 100% 猫 wait....json",
        "nested/dir/mina:devnet #2 % 50% 猫/tx...json",
      ];

      for (const filename of specialNames) {
        const payload = Buffer.from(
          JSON.stringify({ filename, ok: true, cat: "猫" }),
          "utf8"
        );
        await cloud.saveFile(filename, payload);

        const putFetch =
          mockAwsHarness.presignedFetches[
            mockAwsHarness.presignedFetches.length - 1
          ];
        assert.equal(putFetch.method, "PUT");
        assert.equal(putFetch.hasSigV4Params, true);
        assert.equal(
          putFetch.parsedHash,
          "",
          `Presigned PUT URL must percent-encode # so URL.hash is empty: ${putFetch.rawUrl}`
        );
        assert.equal(putFetch.requestUrl, putFetch.rawUrl);
        assert.equal(putFetch.bucket, process.env.BUCKET);
        assert.equal(putFetch.key, `${DEVELOPER}/${REPO}/${filename}`);

        const loaded = await cloud.loadFile(filename);
        assert.ok(loaded, `loadFile returned undefined for ${filename}`);
        assert.deepEqual(loaded, payload);

        const getFetch =
          mockAwsHarness.presignedFetches[
            mockAwsHarness.presignedFetches.length - 1
          ];
        assert.equal(getFetch.method, "GET");
        assert.equal(getFetch.hasSigV4Params, true);
        assert.equal(getFetch.parsedHash, "");
        assert.equal(getFetch.key, `${DEVELOPER}/${REPO}/${filename}`);
      }

      // Missing file legitimately returns undefined when sequencer responds ok: true, exists: false
      const missing = await cloud.loadFile("does-not-exist #1 猫.json");
      assert.equal(missing, undefined);

      // Dangerous filenames MUST be refused by both saveFile() and loadFile()
      for (const dangerous of [
        "",
        "bad\0name.json",
        "dir\\evil.json",
        "/abs.json",
        "trail/",
        "a//b.json",
        ".",
        "..",
        "a/../b.json",
        "__uploads/DFST/hijack.zip",
        "__env/DFST/secret.env.kms",
      ]) {
        await assert.rejects(
          () => cloud.saveFile(dangerous, Buffer.from("x")),
          /saveFile failed/i,
          `saveFile must reject ${JSON.stringify(dangerous)}`
        );
        await assert.rejects(
          () => cloud.loadFile(dangerous),
          /loadFile failed/i,
          `loadFile must reject ${JSON.stringify(dangerous)}`
        );
      }
    });
  });

  it("Q2: addTask() keeps maxAttempts: 72 and clamps > 100 to 100 with a warning log", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      const { cloud } = createStartedJobCloud("skQ2TasksJob01");
      assert.equal(MAX_TASK_ATTEMPTS_LIMIT, 100);

      const warnings: unknown[][] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args);
      };
      try {
        const taskId72 = await cloud.addTask({
          task: "txTask",
          args: JSON.stringify({ txToken: "tok-72" }),
          maxAttempts: 72,
          metadata: "tx processing: nft-agent",
        });
        const stored72 = mockAwsHarness.getTableItem(process.env.TASKS_TABLE!, {
          id: OWNER_ID,
          taskId: taskId72,
        });
        assert.ok(stored72, "Task with maxAttempts 72 must be stored");
        assert.equal(stored72.maxAttempts, 72);
        assert.equal(warnings.length, 0, "maxAttempts: 72 must not log a clamp warning");

        const taskId150 = await cloud.addTask({
          task: "txTask",
          args: JSON.stringify({ txToken: "tok-150" }),
          maxAttempts: 150,
          metadata: "tx processing: nft-agent",
        });
        const stored150 = mockAwsHarness.getTableItem(process.env.TASKS_TABLE!, {
          id: OWNER_ID,
          taskId: taskId150,
        });
        assert.ok(stored150, "Task with maxAttempts 150 must be stored");
        assert.equal(stored150.maxAttempts, 100);
        assert.ok(
          warnings.some(
            (w) =>
              typeof w[0] === "string" &&
              w[0].includes("clamped maxAttempts") &&
              (w[1] as any)?.requested === 150 &&
              (w[1] as any)?.maxAttempts === 100
          ),
          `Expected clamp warning log, got: ${JSON.stringify(warnings)}`
        );
      } finally {
        console.warn = origWarn;
      }
    });
  });

  it("Q3: end-to-end nft-agent CloudWorker -> sequencer.run flow (all 10 cloud calls)", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      const { cloud } = createStartedJobCloud("skQ3FullNftAgentJob01");

      // 1 & 2. getDataByKey & saveDataByKey (save string, overwrite, delete via undefined)
      assert.equal(await cloud.getDataByKey("txToken"), undefined);
      await cloud.saveDataByKey("txToken", "token-abc-123");
      assert.equal(await cloud.getDataByKey("txToken"), "token-abc-123");

      const statusKey = "task.status.1798386871116.randomtaskid";
      await cloud.saveDataByKey(statusKey, String(Date.now()));
      assert.ok(await cloud.getDataByKey(statusKey));
      await cloud.saveDataByKey(statusKey, undefined);
      assert.equal(
        await cloud.getDataByKey(statusKey),
        undefined,
        "saveDataByKey(key, undefined) must delete the KV entry"
      );

      // 3, 4 & 5. sendTransactions, getTransactions, deleteTransaction
      const nftTx1 = JSON.stringify({
        hash: "5JuMockTxHash111111111111111111111111111111111111111",
        chain: CHAIN,
        operation: "nft:mint",
        name: "mint NFT Cat #1",
      });
      const nftTx2 = JSON.stringify({
        hash: "5JuMockTxHash222222222222222222222222222222222222222",
        chain: CHAIN,
        operation: "nft:transfer",
        name: "transfer NFT Cat #1",
      });
      const sent = await cloud.sendTransactions([nftTx1, nftTx2]);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].status, "received");
      assert.equal(sent[1].status, "received");
      assert.ok(
        mockAwsHarness.asyncLambdaCalls.some((c) =>
          c.functionName.endsWith("-nats")
        ),
        "sendTransactions must publish async nats event"
      );

      const fetchedTxs = await cloud.getTransactions();
      assert.equal(fetchedTxs.length, 2);
      assert.deepEqual(
        fetchedTxs.map((t) => t.transaction),
        [nftTx1, nftTx2]
      );

      await cloud.deleteTransaction(fetchedTxs[0].txId);
      const remainingTxs = await cloud.getTransactions();
      assert.equal(remainingTxs.length, 1);
      assert.equal(remainingTxs[0].txId, fetchedTxs[1].txId);

      await cloud.deleteTransaction(fetchedTxs[1].txId);
      assert.deepEqual(await cloud.getTransactions(), []);

      // 6 & 7. addTask & deleteTask (including idempotent delete of already-deleted oldTxId & cross-repo guard)
      const taskId = await cloud.addTask({
        args: JSON.stringify({ txToken: "token-abc-123" }),
        task: "txTask",
        maxAttempts: 72,
        metadata: "tx processing: nft-agent",
      });
      await cloud.saveDataByKey("txTask.txId", taskId);
      assert.ok(
        mockAwsHarness.getTableItem(process.env.TASKS_TABLE!, {
          id: OWNER_ID,
          taskId,
        })
      );
      await cloud.deleteTask(taskId);
      assert.equal(
        mockAwsHarness.getTableItem(process.env.TASKS_TABLE!, {
          id: OWNER_ID,
          taskId,
        }),
        undefined
      );
      // Idempotent second delete (as nft-agent does when oldTxId already finished/expired)
      await cloud.deleteTask(taskId);

      // Cross-repo task under same JWT id MUST NOT be deletable by nft-agent
      const otherRepoTaskId = "1798386871116.OtherRepoTaskId";
      mockAwsHarness.putTableItem(process.env.TASKS_TABLE!, {
        id: OWNER_ID,
        taskId: otherRepoTaskId,
        developer: DEVELOPER,
        repo: "token-agent",
        task: "txTask",
        timeCreated: Date.now(),
        attempts: 0,
        maxAttempts: 5,
        chain: CHAIN,
      });
      await assert.rejects(
        () => cloud.deleteTask(otherRepoTaskId),
        /unauthorized task delete/i
      );

      // 8. saveFile & loadFile
      const txCopyName = "mina:devnet-nft:mint-mint NFT Cat #1-5JuMockTx.json";
      const txCopyBuf = Buffer.from(JSON.stringify({ hash: "5JuMockTx" }));
      await cloud.saveFile(txCopyName, txCopyBuf);
      assert.deepEqual(await cloud.loadFile(txCopyName), txCopyBuf);

      // 9. publishTransactionMetadata
      const txHash = "5JuMockTxHash111111111111111111111111111111111111111";
      await cloud.publishTransactionMetadata({
        txId: txHash,
        metadata: {
          custom: {
            txStatus: "pending",
            txHash,
            memo: "mint NFT Cat #1",
          },
          jobMetadata: {
            settlement_txs: [{ chain: CHAIN, hash: txHash }],
          },
        } as any,
      });
      const publishedObj = mockAwsHarness.getS3Object(
        process.env.VERIFICATION_BUCKET!,
        `${CHAIN}/tx/${txHash}.json`
      );
      assert.ok(publishedObj, "publishTransactionMetadata must write S3 verification object");
      assert.equal(publishedObj.metadata?.ownerid, OWNER_ID);
      assert.equal(
        JSON.parse(publishedObj.body.toString("utf8")).custom.txHash,
        txHash
      );
      assert.ok(
        mockAwsHarness.asyncLambdaCalls.some((c) =>
          c.functionName.endsWith("-algolia")
        ),
        "publishTransactionMetadata must invoke algolia Lambda"
      );

      // 10. forceWorkerRestart
      assert.equal(cloud.restartRequested, false);
      await cloud.forceWorkerRestart();
      assert.equal(cloud.restartRequested, true);
    });
  });

  it("Q4: broker calls retry once after transient failure and throw instead of returning empty/undefined", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      const { cloud } = createStartedJobCloud("skQ4RetryJob01");
      await cloud.saveDataByKey("k1", "v1");
      await cloud.sendTransactions([JSON.stringify({ hash: "5JuRetryTx" })]);

      // Single transient sequencer failure -> retried transparently and returns real data
      mockAwsHarness.failNextSequencerCalls = 1;
      assert.equal(await cloud.getDataByKey("k1"), "v1");

      mockAwsHarness.failNextSequencerCalls = 1;
      const txsAfterRetry = await cloud.getTransactions();
      assert.equal(txsAfterRetry.length, 1);

      // Two consecutive sequencer failures -> throws instead of returning [] / undefined
      mockAwsHarness.failNextSequencerCalls = 2;
      await assert.rejects(
        () => cloud.getTransactions(),
        /getTransactions failed/i
      );

      mockAwsHarness.failNextSequencerCalls = 2;
      await assert.rejects(
        () => cloud.sendTransactions([JSON.stringify({ hash: "5JuFailTx" })]),
        /sendTransactions failed/i
      );

      mockAwsHarness.failNextSequencerCalls = 2;
      await assert.rejects(
        () => cloud.getDataByKey("k1"),
        /getDataByKey failed/i
      );

      mockAwsHarness.failNextSequencerCalls = 2;
      await assert.rejects(
        () => cloud.saveDataByKey("k1", "v2"),
        /saveDataByKey failed/i
      );

      mockAwsHarness.failNextSequencerCalls = 2;
      await assert.rejects(
        () => cloud.loadFile("any.json"),
        /loadFile failed/i
      );

      // DynamoDB throttling inside sequencer must NOT masquerade as [] / undefined
      // (1st Dynamo call fails verifyActiveBrokerJob? Actually 1st is verifyJobAuthorization get, so
      // fail 2 Dynamo calls on both attempts => sequencer fails and CloudWorker throws)
      mockAwsHarness.failNextDynamoCalls = 10;
      await assert.rejects(
        () => cloud.getTransactions(),
        /getTransactions failed/i
      );
      mockAwsHarness.failNextDynamoCalls = 0;
    });
  });

  it("Q5: DFST ordinary errors do not set shouldRestart: true while non-DFST errors still do", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      // Trigger an exception inside executeSync's try block (invalid version throws in getWorker)
      mockAwsHarness.putTableItem(process.env.WORKERS_TABLE!, {
        developer: "DFST",
        repo: "nft-agent",
        version: "../invalid",
      });
      const dfstOutcome = await executeSync({
        command: "execute",
        developer: "DFST",
        repo: "nft-agent",
        job: {
          id: OWNER_ID,
          jobId: "skQ5DfstErr01",
          developer: "DFST",
          repo: "nft-agent",
          task: "prove",
          chain: CHAIN,
          txNumber: 0,
          timeCreated: Date.now(),
          jobStatus: "started",
          logStreams: [],
        } as any,
        transactions: [],
      });
      assert.equal(dfstOutcome.ok, false);
      if (!dfstOutcome.ok) {
        assert.equal(
          dfstOutcome.shouldRestart,
          false,
          "DFST ordinary error must not force container restart"
        );
      }

      mockAwsHarness.putTableItem(process.env.WORKERS_TABLE!, {
        developer: "ThirdParty",
        repo: "agent-a",
        version: "../invalid",
      });
      const thirdPartyOutcome = await executeSync({
        command: "execute",
        developer: "ThirdParty",
        repo: "agent-a",
        job: {
          id: OWNER_ID,
          jobId: "skQ5OtherErr01",
          developer: "ThirdParty",
          repo: "agent-a",
          task: "prove",
          chain: CHAIN,
          txNumber: 0,
          timeCreated: Date.now(),
          jobStatus: "started",
          logStreams: [],
        } as any,
        transactions: [],
      });
      assert.equal(thirdPartyOutcome.ok, false);
      if (!thirdPartyOutcome.ok) {
        assert.equal(thirdPartyOutcome.shouldRestart, true);
      }
    });
  });

  it("Q9: createExecuteJob and createRecursiveProofJob refuse oversized payloads upfront without writing S3", async () => {
    await mockAwsHarness.withActive(sequencerRun, async () => {
      mockAwsHarness.putTableItem(process.env.WORKERS_TABLE!, {
        developer: DEVELOPER,
        repo: REPO,
        version: "2.0.0",
        id: OWNER_ID,
      });

      const bigTx = "a".repeat(MAX_JOB_TRANSACTIONS_BYTES + 1024);
      const execRes = await createExecuteJob({
        command: "execute",
        data: {
          id: OWNER_ID,
          developer: DEVELOPER,
          repo: REPO,
          task: "prove",
          chain: CHAIN,
          transactions: [bigTx],
        },
      });
      assert.equal(execRes.success, false);
      assert.match(execRes.error ?? "", /exceeds maximum size of 4 MB/i);
      assert.equal(
        mockAwsHarness.s3Objects.size,
        0,
        "Oversized execute job must fail before writing to S3"
      );

      const bigRecursiveStepTx = "b".repeat(MAX_RECURSIVE_STEP_TX_BYTES + 1024);
      const recRes = await createRecursiveProofJob({
        id: OWNER_ID,
        developer: DEVELOPER,
        repo: REPO,
        task: "recursiveProof",
        chain: CHAIN,
        transactions: [bigRecursiveStepTx],
      });
      assert.equal(recRes.success, false);
      assert.match(recRes.error ?? "", /exceeds maximum step size of 200 KB/i);
      assert.equal(
        mockAwsHarness.s3Objects.size,
        0,
        "Oversized recursiveProof job must fail before writing to S3"
      );
    });
  });

  it("validates zkcloudworker-test manifest, lockfile, and installed provenance with silvana-lib 2.0.1", async () => {
    const testAgentDir = "/Users/mike/Documents/DeFi/zkCloudWorker/zkcloudworker-test";
    await validatePackageManifestAndLock(testAgentDir);
    await verifyInstalledPackageProvenance(testAgentDir, "npm");
  });
});
