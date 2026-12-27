import {
  listFiles,
  moveZip,
  createFolders,
  assertValidDeveloper,
  assertValidRepo,
  assertValidVersion,
  assertValidSafeId,
  assertPathInside,
  isExist,
} from "../storage/files.js";
import { MAX_ZIP_COMPRESSED_BYTES, unzip } from "../storage/zip.js";
import { install } from "../storage/install.js";
import { S3File } from "../storage/s3.js";
import { checkAllInstalledO1jsVersions } from "./worker.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Jobs } from "../table/jobs.js";
import {
  isDeveloperNamespaceOwnedByOther,
  Workers,
} from "../table/workers.js";
import { Deployments } from "../table/deployments.js";
import { Memory, sleep } from "@silvana-one/prover";
import { callLambdaSync } from "../lambda/lambda.js";
import { SupportedChain } from "./chain.js";

const { BUCKET } = process.env;
const WORKERS_TABLE = process.env.WORKERS_TABLE!;
const DEPLOYMENTS_TABLE = process.env.DEPLOYMENTS_TABLE!;

export function getActiveVersionConflictError(
  existingVersion: string | undefined,
  requestedVersion: string
): string | undefined {
  if (existingVersion !== undefined && existingVersion === requestedVersion) {
    return `error: version ${requestedVersion} is already deployed; raise the version in package.json`;
  }
  return undefined;
}

export async function promoteStagedVersionDir(params: {
  repoDir: string;
  stagingDir: string;
  versionDir: string;
}): Promise<void> {
  const safeStaging = assertPathInside(params.repoDir, params.stagingDir);
  const safeVersion = assertPathInside(params.repoDir, params.versionDir);
  if (await isExist(safeVersion)) {
    await fs.rm(safeVersion, { recursive: true, force: true });
  }
  await fs.rename(safeStaging, safeVersion);
}

export async function deploy(params: {
  developer: string;
  repo: string;
  id: string;
  jobId: string;
  args: string;
  chain?: SupportedChain;
  brokerToken?: string;
}): Promise<boolean> {
  console.time("deployed");
  const { developer, repo, id, jobId, args, chain, brokerToken } = params;
  const {
    packageManager = "yarn",
    version,
    size,
    protect,
    build,
    droppedEnvKeys,
  } = JSON.parse(args);
  console.log("deploy", {
    developer,
    repo,
    packageManager,
    version,
    size,
    protect,
    build,
  });
  if (Array.isArray(droppedEnvKeys) && droppedEnvKeys.length > 0) {
    console.warn(
      "WARNING: Dropped reserved host/runtime .env keys during deploy:",
      droppedEnvKeys
    );
  }
  const timeStarted = Date.now();

  Memory.info("start");
  const JobsTable = new Jobs(process.env.JOBS_TABLE!);
  const workersTable = new Workers(WORKERS_TABLE);
  let localBuildRoot: string | undefined;
  let stagingDir: string | undefined;

  try {
    const safeDeveloper = assertValidDeveloper(developer);
    const safeRepo = assertValidRepo(repo);
    const safeVersion = assertValidVersion(version);
    const safeJobId = assertValidSafeId(jobId, "jobId");

    if (
      await isDeveloperNamespaceOwnedByOther({
        developer: safeDeveloper,
        id,
        workersTable,
      })
    ) {
      const msg = "Developer namespace belongs to another owner";
      console.error(msg, { developer: safeDeveloper, repo: safeRepo });
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: msg,
        billedDuration: 0,
      });
      Memory.info("deploy error");
      console.timeEnd("deployed");
      await sleep(1000);
      return false;
    }

    const existingWorker = await workersTable.get({
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (
      existingWorker !== undefined &&
      (existingWorker.protected === true || existingWorker.id !== id)
    ) {
      console.error(
        "Worker already exists and is protected or owned by another user",
        {
          developer: safeDeveloper,
          repo: safeRepo,
          version: safeVersion,
        }
      );
      await JobsTable.updateStatus({
        id,
        jobId: jobId,
        status: "failed",
        result: "Worker already exists and is protected",
        billedDuration: 0,
      });
      Memory.info("deploy error");
      console.timeEnd("deployed");
      await sleep(1000);
      return false;
    }

    // P3: Refuse re-deploying the active version
    const versionConflict = getActiveVersionConflictError(
      existingWorker?.version,
      safeVersion
    );
    if (versionConflict !== undefined) {
      console.error(versionConflict, { developer: safeDeveloper, repo: safeRepo });
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: versionConflict,
        billedDuration: 0,
      });
      Memory.info("deploy error");
      console.timeEnd("deployed");
      await sleep(1000);
      return false;
    }

    if (BUCKET === undefined) throw new Error("BUCKET is undefined");

    const workersDirRoot = "/mnt/efs/worker";
    const developerDir = assertPathInside(
      workersDirRoot,
      path.join(workersDirRoot, safeDeveloper)
    );
    const repoDir = assertPathInside(
      developerDir,
      path.join(developerDir, safeRepo)
    );
    const versionStr = safeVersion.replaceAll(".", "_");
    const versionDir = assertPathInside(
      repoDir,
      path.join(repoDir, versionStr)
    );
    // CRITICAL-3: Build entirely in deploy Lambda's private /tmp (isolated from shared /mnt/efs)
    // so concurrent workers cannot perform parent-dir .yarnrc/pnpm-workspace traversal or tsc TOCTOU overwrite.
    localBuildRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "zkcw-deploy-build-")
    );
    const localZipDir = assertPathInside(
      localBuildRoot,
      path.join(localBuildRoot, "zip")
    );
    const localBuildDir = assertPathInside(
      localBuildRoot,
      path.join(localBuildRoot, "pkg")
    );
    const localDistDir = assertPathInside(
      localBuildDir,
      path.join(localBuildDir, "dist")
    );
    await createFolders([localZipDir, localBuildDir]);

    const filename = safeRepo + "." + safeVersion + ".zip";
    const uploadKey = `__uploads/${safeDeveloper}/${filename}`;

    const s3Meta = await new S3File(BUCKET, uploadKey).metadataStrict();
    if (!s3Meta) {
      throw new Error(`Uploaded zip not found in S3: ${uploadKey}`);
    }
    if (s3Meta.size > MAX_ZIP_COMPRESSED_BYTES) {
      throw new Error(
        `Uploaded zip exceeds maximum allowed size (${s3Meta.size} > ${MAX_ZIP_COMPRESSED_BYTES} bytes)`
      );
    }

    console.time(`moved ${filename} to private /tmp`);
    await moveZip({
      bucket: BUCKET,
      key: uploadKey,
      folder: localZipDir,
      file: filename,
      remove: true,
    });
    console.timeEnd(`moved ${filename} to private /tmp`);

    console.time("unzipped");
    await unzip({
      folder: localZipDir,
      filename,
      targetDir: localBuildDir,
    });
    console.timeEnd("unzipped");
    await fs.rm(localZipDir, { recursive: true, force: true });

    // Never keep plaintext .env files on shared EFS
    await fs.rm(
      assertPathInside(localBuildDir, path.join(localBuildDir, ".env")),
      { force: true }
    );

    console.time("installed");
    await install({
      folder: localBuildDir,
      packageManager,
      buildCommand: build,
    });
    console.timeEnd("installed");

    // P2 + MEDIUM-1 + MEDIUM-2: Refuse deploying agents with any installed o1js < 3 (root, nested, aliased, or .pnpm)
    const o1jsCheck = await checkAllInstalledO1jsVersions({
      versionDir: localBuildDir,
      developer: safeDeveloper,
      repo: safeRepo,
    });
    if (!o1jsCheck.ok) {
      console.error("deploy refused due to unsupported o1js:", o1jsCheck.error);
      await JobsTable.updateStatus({
        id,
        jobId,
        status: "failed",
        result: o1jsCheck.error,
        billedDuration: 0,
      });
      const deploymentsTable = new Deployments(DEPLOYMENTS_TABLE);
      await deploymentsTable.add({
        developer: safeDeveloper,
        repo: safeRepo,
        timestamp: Date.now(),
        version: safeVersion,
        size: s3Meta.size,
        success: false,
        error: o1jsCheck.error,
      });
      Memory.info("deploy refused");
      console.timeEnd("deployed");
      await sleep(1000);
      return false;
    }

    const localDistIndex = assertPathInside(
      localDistDir,
      path.join(localDistDir, "index.js")
    );
    if (!(await isExist(localDistIndex))) {
      throw new Error("Compiled output dist/index.js not found after build");
    }
    await listFiles(localDistDir, true);

    // P3 + CRITICAL-3: Copy validated build from private /tmp to EFS staging folder, then atomically promote
    stagingDir = assertPathInside(
      repoDir,
      path.join(repoDir, `.staging_${versionStr}_${safeJobId}`)
    );
    await createFolders([developerDir, repoDir]);
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.cp(localBuildDir, stagingDir, {
      recursive: true,
      verbatimSymlinks: true,
    });
    await promoteStagedVersionDir({ repoDir, stagingDir, versionDir });
    stagingDir = undefined;

    await workersTable.create({
      id,
      developer: safeDeveloper,
      repo: safeRepo,
      version: safeVersion,
      size: s3Meta.size,
      protected: Boolean(protect),
      timeDeployed: Date.now(),
      timeUsed: 0,
      countUsed: 0,
    });

    const deploymentsTable = new Deployments(DEPLOYMENTS_TABLE);
    await deploymentsTable.add({
      developer: safeDeveloper,
      repo: safeRepo,
      timestamp: Date.now(),
      version: safeVersion,
      size: s3Meta.size,
      success: true,
    });
    const billedDuration = Math.max(1, Date.now() - timeStarted);
    // C3: Persist terminal jobStatus BEFORE invoking trusted sequencer billing
    await JobsTable.updateStatus({
      id,
      jobId: jobId,
      status: "finished",
      result: "deployed",
      billedDuration,
      maxAttempts: 1,
    });
    if (brokerToken && chain) {
      await callLambdaSync(
        "sequencer",
        JSON.stringify({
          task: "billDeployJob",
          id,
          jobId,
          developer: safeDeveloper,
          repo: safeRepo,
          chain,
          billedDuration,
          brokerToken,
        }),
        15_000
      );
    }

    console.time("cleared old deployment");
    const folders = await listFiles(repoDir, false);
    console.log("deployed versions:", folders);
    const staleStagingCutoffMs = Date.now() - 60 * 60 * 1000;
    for (const folder of folders) {
      try {
        if (folder !== versionStr) {
          const oldPath = assertPathInside(repoDir, path.join(repoDir, folder));
          // M4: Never clobber an active concurrent deploy's .staging_* directory
          if (folder.startsWith(".staging_")) {
            const st = await fs.stat(oldPath).catch(() => undefined);
            if (!st || st.mtimeMs > staleStagingCutoffMs) {
              continue;
            }
          }
          console.log("deleting old version", folder);
          await fs.rm(oldPath, { recursive: true, force: true });
        }
      } catch (err: any) {
        console.error("error deleting old version", err.message);
      }
    }
    await listFiles(repoDir, true);
    console.timeEnd("cleared old deployment");
    Memory.info("deployed");
    console.timeEnd("deployed");
    await sleep(1000);
    return true;
  } catch (err: any) {
    console.error(err);
    console.error("Error deploying package");
    const msg = err?.message ?? err?.toString();
    if (jobId !== "test")
      await JobsTable.updateStatus({
        id,
        jobId: jobId,
        status: "failed",
        result:
          "deploy error: " +
          (msg && typeof msg === "string"
            ? msg
            : "exception while installing dependencies and compiling"),
        billedDuration: 0,
      });
    const deploymentsTable = new Deployments(DEPLOYMENTS_TABLE);
    await deploymentsTable.add({
      developer,
      repo,
      timestamp: Date.now(),
      version,
      size,
      success: false,
      error: msg,
    });
    Memory.info("deploy error");
    console.timeEnd("deployed");
    await sleep(1000);
    return false;
  } finally {
    if (localBuildRoot) {
      await fs
        .rm(localBuildRoot, { recursive: true, force: true })
        .catch(() => {});
    }
    if (stagingDir) {
      await fs
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }
}
