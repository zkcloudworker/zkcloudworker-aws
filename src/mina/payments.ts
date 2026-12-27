import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import {
  getSystemDataByKey,
  KeyValue,
  saveSystemDataByKey,
} from "../table/kv.js";
import { topup } from "../table/balance.js";
import { publishPayment } from "../publish/algolia.js";

const BLOCKBERRY_API_KEY = process.env.BLOCKBERRY_API_KEY;
const zkcwWalletAddress = process.env.ZKCW_WALLET_ADDRESS;
const MAX_PAYMENT_PAGES = 10;
const PAYMENT_PAGE_SIZE = 20;

async function getIncomingPaymentsPage(params: {
  account: string;
  page: number;
}): Promise<any> {
  const { account, page } = params;
  if (BLOCKBERRY_API_KEY === undefined) {
    console.error("BLOCKBERRY_API_KEY is not defined");
    return undefined;
  }
  const options: RequestInit = {
    method: "GET",
    headers: {
      accept: "application/json",
      "x-api-key": BLOCKBERRY_API_KEY,
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  };

  try {
    const response = await fetch(
      `https://api.blockberry.one/mina-mainnet/v1/accounts/${account}/txs?page=${page}&size=${PAYMENT_PAGE_SIZE}&orderBy=DESC&sortBy=AGE&direction=IN`,
      options
    );
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error(
        `getIncomingPayments HTTP error: ${response.status} ${response.statusText}`,
        errText.slice(0, 200)
      );
      return undefined;
    }
    return await response.json();
  } catch (err) {
    console.error(err);
    return undefined;
  }
}

async function claimPaymentAtomic(
  kvTable: KeyValue,
  paymentKey: string
): Promise<"claimed" | "already_exists" | "error"> {
  try {
    await kvTable.client.send(
      new PutItemCommand({
        TableName: kvTable.name,
        Item: marshall({
          repoId: "system",
          keyId: paymentKey,
          valueJSON: "processed",
        }),
        ConditionExpression:
          "attribute_not_exists(repoId) AND attribute_not_exists(keyId)",
      })
    );
    return "claimed";
  } catch (err: any) {
    if (err?.name === "ConditionalCheckFailedException") {
      return "already_exists";
    }
    console.error("claimPaymentAtomic error:", { paymentKey, err });
    return "error";
  }
}

export async function processIncomingPayments() {
  if (zkcwWalletAddress === undefined) {
    console.error("ZKCW_WALLET_ADDRESS is not defined");
    return;
  }
  const kvTableName = process.env.KV_TABLE;
  if (!kvTableName) {
    console.error("KV_TABLE is not defined");
    return;
  }
  const kvTable = new KeyValue(kvTableName);
  const parsedHeight = parseInt(
    (await getSystemDataByKey("lastBlockHeight")) ?? "0",
    10
  );
  const lastBlockHeight =
    Number.isFinite(parsedHeight) && parsedHeight >= 0 ? parsedHeight : 0;

  const collected: any[] = [];
  let paginationComplete = true;
  for (let page = 0; page < MAX_PAYMENT_PAGES; page++) {
    const response = await getIncomingPaymentsPage({
      account: zkcwWalletAddress,
      page,
    });
    if (response === undefined || !Array.isArray(response?.data)) {
      console.error("processIncomingPayments: pagination aborted on page", {
        page,
      });
      paginationComplete = false;
      break;
    }
    const list = response.data;
    if (list.length === 0) break;
    collected.push(...list);
    const lowestOnPage = list.reduce(
      (min: number, item: any) =>
        typeof item?.blockHeight === "number" && item.blockHeight < min
          ? item.blockHeight
          : min,
      Infinity
    );
    if (lowestOnPage <= lastBlockHeight || list.length < PAYMENT_PAGE_SIZE) {
      break;
    }
    if (page === MAX_PAYMENT_PAGES - 1) {
      console.warn(
        "processIncomingPayments: reached MAX_PAYMENT_PAGES without hitting lastBlockHeight; holding watermark"
      );
      paginationComplete = false;
    }
  }

  const validPayments = collected
    .filter(
      (item: any) =>
        item &&
        item.type === "payment" &&
        item.direction === "IN" &&
        item.status === "Applied" &&
        typeof item.blockHeight === "number" &&
        Number.isFinite(item.blockHeight) &&
        item.blockHeight > lastBlockHeight &&
        typeof item.amount === "number" &&
        Number.isFinite(item.amount) &&
        item.amount > 0 &&
        typeof item.txHash === "string" &&
        item.txHash.length > 0 &&
        typeof item.accountAddress === "string" &&
        item.accountAddress.length > 0
    )
    .sort((a: any, b: any) => a.blockHeight - b.blockHeight);

  // Deduplicate within batch by txHash and group by ascending blockHeight
  const seenInBatch = new Set<string>();
  const byHeight = new Map<number, any[]>();
  for (const item of validPayments) {
    if (seenInBatch.has(item.txHash)) continue;
    seenInBatch.add(item.txHash);
    const group = byHeight.get(item.blockHeight) ?? [];
    group.push(item);
    byHeight.set(item.blockHeight, group);
  }

  for (const [height, items] of byHeight.entries()) {
    let heightFailed = false;
    for (const item of items) {
      const from = item.accountAddress;
      const amount = item.amount;
      const paymentKey = `payment:${item.txHash}`;

      // Atomically claim the txHash BEFORE crediting balance to prevent concurrent double-credits
      const claimStatus = await claimPaymentAtomic(kvTable, paymentKey);
      if (claimStatus === "already_exists") {
        continue;
      }
      if (claimStatus === "error") {
        heightFailed = true;
        continue;
      }

      try {
        console.log("topup:", { from, amount, txHash: item.txHash, height });
        await topup({ id: from, amount });
      } catch (err) {
        console.error("Failed crediting incoming payment, releasing claim:", {
          from,
          amount,
          txHash: item.txHash,
          height,
          err,
        });
        await kvTable.remove({ repoId: "system", keyId: paymentKey });
        heightFailed = true;
        continue;
      }

      try {
        await publishPayment({
          txHash: item.txHash,
          account: from,
          amount,
        });
      } catch (err) {
        console.error("publishPayment error after topup:", {
          txHash: item.txHash,
          err,
        });
      }
    }
    if (heightFailed) {
      break;
    }
    if (paginationComplete) {
      await saveSystemDataByKey("lastBlockHeight", height.toString());
    }
  }
}
