import AdmZip from "adm-zip";
import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { assertPathInside } from "./files.js";

export const MAX_ZIP_COMPRESSED_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_ZIP_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_ZIP_ENTRIES = 2_000;

export async function unzip(params: {
  folder: string;
  filename: string;
  targetDir: string;
}): Promise<void> {
  const { folder, filename, targetDir } = params;
  const zipPath = assertPathInside(folder, path.join(folder, filename));
  const resolvedTargetDir = path.resolve(targetDir);

  try {
    const stat = await fs.stat(zipPath);
    if (stat.size > MAX_ZIP_COMPRESSED_BYTES) {
      throw new Error(
        `Zip file exceeds maximum compressed size (${stat.size} > ${MAX_ZIP_COMPRESSED_BYTES} bytes)`
      );
    }

    const file = await fs.readFile(zipPath);
    const zipFile = new AdmZip(file);
    const entries = zipFile.getEntries();

    if (entries.length > MAX_ZIP_ENTRIES) {
      throw new Error(
        `Zip archive exceeds maximum entry count (${entries.length} > ${MAX_ZIP_ENTRIES})`
      );
    }

    await fs.mkdir(resolvedTargetDir, { recursive: true });

    let totalUncompressedBytes = 0;

    for (const entry of entries) {
      const entryName = entry.entryName;
      if (
        !entryName ||
        entryName.includes("\0") ||
        entryName.includes("\\") ||
        entryName.startsWith("/")
      ) {
        throw new Error(`Invalid zip entry name: ${entryName}`);
      }

      if ((entry.header.flags & 0x1) !== 0) {
        throw new Error(`Encrypted zip entries are not supported: ${entryName}`);
      }

      // Reject Unix symlinks (mode S_IFLNK = 0o120000 in upper 16 bits of external attr)
      const unixMode = (entry.header.attr >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new Error(`Symlinks are not permitted in zip archive: ${entryName}`);
      }

      const destPath = assertPathInside(
        resolvedTargetDir,
        path.resolve(resolvedTargetDir, entryName),
        entry.isDirectory
      );

      if (entry.isDirectory) {
        await fs.mkdir(destPath, { recursive: true });
        continue;
      }

      const remainingBudget =
        MAX_ZIP_UNCOMPRESSED_BYTES - totalUncompressedBytes;
      if (remainingBudget <= 0) {
        throw new Error(
          `Zip archive exceeds maximum uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`
        );
      }

      const compressed = entry.getCompressedData();
      let content: Buffer;
      if (entry.header.method === 0) {
        if (compressed.byteLength > remainingBudget) {
          throw new Error(
            `Zip archive exceeds maximum uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`
          );
        }
        content = compressed;
      } else if (entry.header.method === 8) {
        if (compressed.byteLength === 0 && entry.header.size === 0) {
          content = Buffer.alloc(0);
        } else {
          content = zlib.inflateRawSync(compressed, {
            maxOutputLength: remainingBudget,
          });
        }
      } else {
        throw new Error(
          `Unsupported zip compression method ${entry.header.method} for ${entryName}`
        );
      }

      const actualCrc = zlib.crc32(content) >>> 0;
      const expectedCrc = entry.header.crc >>> 0;
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `CRC32 mismatch for zip entry ${entryName} (expected ${expectedCrc}, got ${actualCrc})`
        );
      }

      totalUncompressedBytes += content.byteLength;
      if (totalUncompressedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error(
          `Zip archive exceeds maximum uncompressed size (${MAX_ZIP_UNCOMPRESSED_BYTES} bytes)`
        );
      }

      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.writeFile(destPath, content);
    }
  } catch (error: any) {
    console.error("Error: unzip", error);
    throw error;
  }
}
