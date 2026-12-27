import { VerificationAnswer } from "../api/verify.js";
import { publishVerificationNats } from "./nats.js";
import { publishVerificationAlgolia } from "./algolia.js";

export async function publishVerification(params: {
  chain: string;
  account: string;
  metadata: VerificationAnswer;
  developer: string;
  repo: string;
  id?: string;
  jobId?: string;
}): Promise<void> {
  await publishVerificationNats({
    chain: params.chain,
    account: params.account,
    metadata: params.metadata,
    developer: params.developer,
    repo: params.repo,
  });
  await publishVerificationAlgolia(params);
}
