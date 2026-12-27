import fs from "fs/promises";
import path from "node:path";
import { S3File } from "./s3.js";

const DEVELOPER_PATTERN = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_RELATIVE_S3_KEY_BYTES = 890;
export const MINA_PUBLIC_KEY_REGEX = /^B62[1-9A-HJ-NP-Za-km-z]{52}$/;

export function isValidMinaPublicKey(value: unknown): value is string {
  return typeof value === "string" && MINA_PUBLIC_KEY_REGEX.test(value);
}

export function isValidSafeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..") &&
    SAFE_ID_PATTERN.test(value)
  );
}

export function assertValidSafeId(value: unknown, label = "identifier"): string {
  if (!isValidSafeId(value)) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value;
}

export function normalizeSafeRelativeS3Key(filename: unknown): string {
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    Buffer.byteLength(filename, "utf8") > MAX_RELATIVE_S3_KEY_BYTES ||
    filename.includes("\0") ||
    filename.includes("\\") ||
    filename.startsWith("/") ||
    filename.endsWith("/")
  ) {
    throw new Error(`Invalid S3 filename: ${String(filename)}`);
  }
  const segments = filename.split("/");
  if (segments.length === 0) {
    throw new Error(`Invalid S3 filename: ${filename}`);
  }
  if (segments[0] === "__uploads" || segments[0] === "__env") {
    throw new Error(`Reserved S3 prefix not allowed: ${filename}`);
  }
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Invalid S3 filename segment: ${filename}`);
    }
  }
  return segments.join("/");
}

export function assertSafeJobPayloadKey(
  developer: string,
  filename: unknown
): string {
  const safeDeveloper = assertValidDeveloper(developer);
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    filename.length > 256 ||
    filename.includes("..") ||
    filename.includes("\\") ||
    filename.includes("\0")
  ) {
    throw new Error(`Invalid job payload key: ${String(filename)}`);
  }
  const expectedPrefix = `${safeDeveloper}/`;
  if (!filename.startsWith(expectedPrefix)) {
    throw new Error(`Job payload key escapes developer prefix: ${filename}`);
  }
  const remainder = filename.slice(expectedPrefix.length);
  if (
    remainder.includes("/") ||
    (!remainder.startsWith("execute.") &&
      !remainder.startsWith("recursiveProof.")) ||
    !remainder.endsWith(".json") ||
    !SAFE_ID_PATTERN.test(remainder)
  ) {
    throw new Error(`Invalid job payload filename: ${filename}`);
  }
  return filename;
}

export function isValidDeveloper(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..") &&
    DEVELOPER_PATTERN.test(value)
  );
}

export function isValidRepo(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..") &&
    REPO_PATTERN.test(value)
  );
}

export function isValidVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("..") &&
    VERSION_PATTERN.test(value)
  );
}

export function assertValidDeveloper(value: unknown): string {
  if (!isValidDeveloper(value)) {
    throw new Error(`Invalid developer identifier: ${String(value)}`);
  }
  return value;
}

export function assertValidRepo(value: unknown): string {
  if (!isValidRepo(value)) {
    throw new Error(`Invalid repo identifier: ${String(value)}`);
  }
  return value;
}

export function assertValidVersion(value: unknown): string {
  if (!isValidVersion(value)) {
    throw new Error(`Invalid version identifier: ${String(value)}`);
  }
  return value;
}

export function assertPathInside(
  root: string,
  target: string,
  allowEqual: boolean = false
): string {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const isInside = resolvedTarget.startsWith(resolvedRoot + path.sep);
  if (isInside || (allowEqual && resolvedTarget === resolvedRoot)) {
    return resolvedTarget;
  }
  throw new Error(`Path escapes allowed root ${resolvedRoot}: ${target}`);
}

export async function listFiles(
  folder: string,
  isVerbose: boolean = false
): Promise<string[]> {
  try {
    const files = await fs.readdir(folder);
    if (isVerbose) console.log(`${files.length} files in ${folder}`, files);
    else console.log(`${files.length} files in ${folder}`);
    return files;
  } catch (error) {
    console.log(`"Folder ${folder} not found, creating...`);
    try {
      await fs.mkdir(folder, { recursive: true });
      const files = await fs.readdir(folder);
      console.log(`files in ${folder}:`, files.length);
      return files;
    } catch (error) {
      console.log(`"Error creating folder ${folder}`, error);
      return [];
    }
  }
}

export async function createFolders(
  folders: string[],
  isVerbose: boolean = false
) {
  if (isVerbose) console.log("createFolders", folders);
  for (const folder of folders) {
    try {
      if ((await isExist(folder)) === false) {
        await fs.mkdir(folder, { recursive: true });
      }
    } catch (error) {
      console.log(`"Error creating folder ${folder}`, error);
    }
  }
}

export async function copyFiles(params: {
  bucket: string;
  developer: string;
  folder: string;
  files: string[];
  overwrite?: boolean;
  move?: boolean;
}): Promise<void> {
  const { bucket, folder, files, overwrite, move } = params;
  const safeDeveloper = assertValidDeveloper(params.developer);
  const developerFolder = assertPathInside(
    folder,
    path.join(folder, safeDeveloper)
  );
  console.log(`copying files`, { ...params, developer: safeDeveloper });
  const existingFiles = await listFiles(developerFolder, true);
  for (const file of files) {
    if (
      typeof file !== "string" ||
      file.length === 0 ||
      file.includes("/") ||
      file.includes("\\") ||
      file.includes("\0") ||
      file === "." ||
      file === ".." ||
      file.includes("..")
    ) {
      throw new Error(`Invalid filename in copyFiles: ${String(file)}`);
    }
    const targetPath = assertPathInside(
      developerFolder,
      path.join(developerFolder, file)
    );
    if (overwrite === true || !existingFiles.includes(file)) {
      try {
        if (existingFiles.includes(file)) {
          console.log(`deleting ${file}`);
          await fs.unlink(targetPath);
          await listFiles(developerFolder, true);
        }
        console.log(`downloading ${file}`);
        const s3File = new S3File(bucket, `${safeDeveloper}/${file}`);
        const data = await s3File.get();
        if (data?.Body) await fs.writeFile(targetPath, data.Body as any);
        else console.error(`Error reading ${file} from S3`);
        console.log(`downloaded ${file}`);
        if (move === true) {
          console.log(`removing ${file} from cache`);
          await s3File.remove();
        }
      } catch (error) {
        console.log(`error downloading ${file}`, error);
      }
    } else {
      console.log(`file ${file} already exists`);
    }
  }
}

export async function moveZip(params: {
  bucket: string;
  key: string;
  folder: string;
  file: string;
  remove?: boolean;
}): Promise<void> {
  const { bucket, key, folder, file, remove = false } = params;
  const targetPath = assertPathInside(folder, path.join(folder, file));
  try {
    if (await isExist(targetPath)) {
      console.log(`deleting ${targetPath}`);
      await fs.unlink(targetPath);
    }
    const s3File = new S3File(bucket, key);
    const data = await s3File.get();
    if (!data?.Body) {
      throw new Error(`Error reading ${file} from S3 (key: ${key})`);
    }
    await fs.writeFile(targetPath, data.Body as any);
    if (remove) await s3File.remove();
  } catch (error) {
    console.error(`error moving ${file}`, error);
    throw error;
  }
}

export async function copyZip(params: {
  bucket: string;
  key: string;
  folder: string;
  file: string;
}): Promise<void> {
  const { bucket, key, folder, file } = params;
  const sourcePath = assertPathInside(folder, path.join(folder, file));
  try {
    const data = await fs.readFile(sourcePath);
    const s3File = new S3File(bucket, key);
    await s3File.put(data, "application/zip");
  } catch (error) {
    console.error(`error copying ${file}`, error);
    throw error;
  }
}

export async function isExist(name: string): Promise<boolean> {
  try {
    await fs.access(name);
    return true;
  } catch {
    return false;
  }
}
