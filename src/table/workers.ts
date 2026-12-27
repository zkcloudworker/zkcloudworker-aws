import { Table } from "./table.js";
import { WorkersData } from "../model/workersData.js";

export class Workers extends Table<WorkersData> {
  async timeUsed(params: {
    developer: string;
    repo: string;
  }): Promise<void> {
    const { developer, repo } = params;
    // H4: Atomic update with attribute_exists condition (never upserts phantom records)
    await this.updateData(
      {
        developer,
        repo,
      },
      {
        "#T": "timeUsed",
        "#C": "countUsed",
      },
      {
        ":t": Date.now(),
        ":one": 1,
      },
      "SET #T = :t ADD #C :one",
      "attribute_exists(developer) AND attribute_exists(repo)",
      "NONE"
    );
  }
}

export async function isDeveloperNamespaceOwnedByOther(params: {
  developer: string;
  id: string;
  workersTable: Workers;
}): Promise<boolean> {
  const { developer, id, workersTable } = params;
  const existingForDeveloper = await workersTable.queryData(
    "developer = :d",
    { ":d": developer }
  );
  return existingForDeveloper.some(
    (worker) => worker.id !== undefined && worker.id !== id
  );
}
