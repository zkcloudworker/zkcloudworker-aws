import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  assertValidDeveloper,
  assertValidRepo,
  assertValidVersion,
} from "./files.js";

const { BUCKET } = process.env;

export async function getPresignedUrl(params: {
  developer: string;
  repo: string;
  version: string;
}): Promise<string> {
  const developer = assertValidDeveloper(params.developer);
  const repo = assertValidRepo(params.repo);
  const version = assertValidVersion(params.version);
  const bucket = process.env.BUCKET ?? BUCKET;
  if (!bucket) {
    throw new Error("BUCKET is not set");
  }
  const client = new S3Client({
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
  const s3params = {
    Bucket: bucket,
    Key: "__uploads/" + developer + "/" + repo + "." + version + ".zip",
    ContentType: "application/zip",
  };
  const command = new PutObjectCommand(s3params);
  const url = await getSignedUrl(client, command, { expiresIn: 60 * 10 }); // 10 minutes
  return url;
}
