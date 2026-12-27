import {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";

const MAX_IPFS_FILE_BYTES = 25 * 1024 * 1024;
const MAX_S3_HEAD_ATTEMPTS = 20;

export class IPFS {
  private auth: string;

  constructor(token: string) {
    this.auth = "Bearer " + token;
  }

  public async add(params: any): Promise<string | undefined> {
    try {
      const res = await fetch(
        "https://api.pinata.cloud/pinning/pinJSONToIPFS",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: this.auth,
          },
          body: JSON.stringify(params),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Pinata pinJSONToIPFS failed: ${res.status} ${res.statusText} ${errText}`
        );
      }
      const json = (await res.json()) as { IpfsHash?: string };
      return json.IpfsHash;
    } catch (err) {
      console.error(err);
      return undefined;
    }
  }

  public async addLink(file: string): Promise<string | undefined> {
    try {
      console.log("addLink", file);
      const auth: string = this.auth;
      const client = new S3Client({});

      const params = {
        Bucket: process.env.BUCKET!,
        Key: file,
      };

      let finished = false;
      let headContentLength: number | undefined;
      await sleep(500);
      for (let attempt = 0; attempt < MAX_S3_HEAD_ATTEMPTS && !finished; attempt++) {
        console.log("Waiting for S3", file);
        const headcommand = new HeadObjectCommand(params);
        try {
          const headresponse = await client.send(headcommand);
          headContentLength = headresponse.ContentLength;
          finished = true;
          console.log("S3 is ready:", file, headresponse);
        } catch {
          console.log("S3 is not ready yet", file);
          await sleep(500);
        }
      }
      if (!finished) {
        console.error("addLink error: timed out waiting for S3 object", file);
        return undefined;
      }
      if (
        headContentLength !== undefined &&
        headContentLength > MAX_IPFS_FILE_BYTES
      ) {
        console.error("addLink error: file exceeds 25 MB limit", {
          file,
          size: headContentLength,
        });
        return undefined;
      }

      // Get file metadata to retrieve size and type
      const getcommand = new GetObjectCommand(params);
      const getresponse = await client.send(getcommand);

      if (
        getresponse.ContentLength !== undefined &&
        getresponse.ContentLength > MAX_IPFS_FILE_BYTES
      ) {
        console.error("addLink error: file exceeds 25 MB limit", {
          file,
          size: getresponse.ContentLength,
        });
        return undefined;
      }

      if (!getresponse.Body) {
        console.error("addLink error: empty S3 object body", file);
        return undefined;
      }

      const bytes = await getresponse.Body.transformToByteArray();
      if (bytes.byteLength > MAX_IPFS_FILE_BYTES) {
        console.error("addLink error: downloaded file exceeds 25 MB limit", {
          file,
          size: bytes.byteLength,
        });
        return undefined;
      }

      const formData = new FormData();
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], {
        type: getresponse.ContentType ?? "application/octet-stream",
      });
      formData.append("file", blob, file);

      const response = await fetch(
        "https://api.pinata.cloud/pinning/pinFileToIPFS",
        {
          method: "POST",
          headers: {
            Authorization: auth,
          },
          body: formData,
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        }
      );
      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        console.error(
          "addLink HTTP error",
          response.status,
          response.statusText,
          errText
        );
        return undefined;
      }

      const responseData = (await response.json()) as {
        IpfsHash?: string;
        error?: unknown;
      };
      console.log("addLink result:", responseData);
      if (responseData?.IpfsHash) {
        return responseData.IpfsHash;
      } else {
        console.error("addLink error", responseData?.error);
        return undefined;
      }
    } catch (err) {
      console.error("addLink error 2 - catch", err);
      return undefined;
    }
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
