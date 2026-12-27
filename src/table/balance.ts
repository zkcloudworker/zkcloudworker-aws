import { Table } from "./table.js";
import { BalanceData } from "../model/balanceData.js";
import { callLambda } from "../lambda/lambda.js";

const BALANCE_TABLE = process.env.BALANCE_TABLE;

export async function charge(params: {
  id: string;
  billedDuration: number;
  jobId: string;
  chargeAuthToken?: string;
  isRecursive?: boolean;
}): Promise<void> {
  await callLambda("charge", JSON.stringify(params));
}

export async function chargeInternal(params: {
  id: string;
  amount: number;
}): Promise<void> {
  const { id, amount } = params;
  if (!BALANCE_TABLE) throw new Error("BALANCE_TABLE is not defined");
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("chargeInternal: invalid id");
  }
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(`chargeInternal: invalid amount ${amount}`);
  }
  const balance = new Workers(BALANCE_TABLE);
  await balance.charge({ id, amount });
}

export async function topup(params: {
  id: string;
  amount: number;
}): Promise<void> {
  const { id, amount } = params;
  if (!BALANCE_TABLE) throw new Error("BALANCE_TABLE is not defined");
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("topup: invalid id");
  }
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new Error(`topup: invalid amount ${amount}`);
  }
  const balance = new Workers(BALANCE_TABLE);
  await balance.topup({ id, amount });
}

export async function getBalance(id: string): Promise<number> {
  if (!BALANCE_TABLE) throw new Error("BALANCE_TABLE is not defined");
  const balance = new Workers(BALANCE_TABLE);
  const result = await balance.get({ id });
  return result?.balance ?? 0;
}

export async function getBalances(): Promise<object> {
  if (!BALANCE_TABLE) throw new Error("BALANCE_TABLE is not defined");
  const balance = new Workers(BALANCE_TABLE);
  const result = await balance.scan();
  return result;
}

export async function createAccount(params: {
  id: string;
  initialBalance: number;
}) {
  const { id, initialBalance } = params;
  if (!BALANCE_TABLE) throw new Error("BALANCE_TABLE is not defined");
  const balance = new Workers(BALANCE_TABLE);
  const item = await balance.get({ id });
  if (item) {
    console.log("Account already exists", id);
  } else {
    await balance.create({
      id,
      balance: initialBalance,
      timeUpdated: Date.now(),
      countUpdated: 1,
    } as BalanceData);
  }
}

class Workers extends Table<BalanceData> {
  async charge(params: { id: string; amount: number }): Promise<void> {
    const { id, amount } = params;
    const updated = await this.updateData(
      {
        id,
      },
      {
        "#T": "timeUpdated",
        "#C": "countUpdated",
        "#B": "balance",
      },
      {
        ":t": Date.now(),
        ":b": -amount,
        ":c": 1,
      },
      "SET #T = :t ADD #C :c, #B :b",
      undefined,
      "ALL_NEW",
      true
    );
    if (updated === undefined) {
      throw new Error(`Failed to charge balance for ${id}`);
    }
  }

  async topup(params: { id: string; amount: number }): Promise<void> {
    const { id, amount } = params;
    const updated = await this.updateData(
      {
        id,
      },
      {
        "#T": "timeUpdated",
        "#C": "countUpdated",
        "#B": "balance",
      },
      {
        ":t": Date.now(),
        ":b": amount,
        ":c": 1,
      },
      "SET #T = :t ADD #C :c, #B :b",
      undefined,
      "ALL_NEW",
      true
    );
    if (updated === undefined) {
      throw new Error(`Failed to topup balance for ${id}`);
    }
  }
}
