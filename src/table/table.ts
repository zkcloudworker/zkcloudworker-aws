import {
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
  GetItemCommand,
  DeleteItemCommand,
  UpdateItemCommand,
  UpdateItemCommandInput,
  QueryCommand,
  QueryCommandInput,
  ReturnValue,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";

export class Table<T> {
  private _client: DynamoDBClient;
  private tableName: string;

  constructor(tableName: string) {
    const options = {};
    this._client = new DynamoDBClient(options);
    this.tableName = tableName;
  }

  get client(): DynamoDBClient {
    return this._client;
  }

  get name(): string {
    return this.tableName;
  }

  public async create(item: T): Promise<void> {
    try {
      const params = {
        TableName: this.tableName,
        Item: marshall(item, {
          removeUndefinedValues: true,
        }),
      };
      const command = new PutItemCommand(params);
      await this._client.send(command);
    } catch (error: any) {
      throw Error(`Error: Table: create ${error}`);
    }
  }

  public async scan(): Promise<T[]> {
    try {
      const result: T[] = [];
      let lastEvaluatedKey: Record<string, any> | undefined = undefined;
      let pages = 0;
      do {
        const command: ScanCommand = new ScanCommand({
          TableName: this.tableName,
          ConsistentRead: true,
          ExclusiveStartKey: lastEvaluatedKey,
        });
        const data = await this._client.send(command);
        if (data.Items !== undefined) {
          for (let i = 0; i < data.Items.length; i++) {
            result.push(unmarshall(data.Items[i]) as T);
          }
        }
        lastEvaluatedKey = data.LastEvaluatedKey;
        pages++;
      } while (lastEvaluatedKey !== undefined && pages < 100);
      return result;
    } catch (error: any) {
      console.error("Error: Table: scan", error);
      return [];
    }
  }

  public async get(
    key: any,
    rethrowOnError: boolean = false
  ): Promise<T | undefined> {
    try {
      const params = {
        TableName: this.tableName,
        Key: marshall(key),
        ConsistentRead: true,
      };
      const command = new GetItemCommand(params);
      const data = await this._client.send(command);
      if (data.Item === undefined) return undefined;
      return unmarshall(data.Item) as T;
    } catch (error: any) {
      console.log("Cannot get item:", key, "Table: get error", error);
      if (rethrowOnError) throw error;
      return undefined;
    }
  }

  public async update(item: T): Promise<void> {
    await this.create(item);
  }

  public async remove(
    key: any,
    rethrowOnError: boolean = false
  ): Promise<void> {
    try {
      const params = {
        TableName: this.tableName,
        Key: marshall(key),
      };
      const command = new DeleteItemCommand(params);
      await this._client.send(command);
    } catch (error: any) {
      console.error("Error: Table: remove", error);
      if (rethrowOnError) throw error;
    }
  }

  public async updateData(
    key: any,
    names: any,
    values: any,
    updateExpression: string,
    conditionExpression?: string,
    returnValues: ReturnValue = "ALL_NEW",
    rethrowOnError: boolean = false
  ): Promise<T | undefined> {
    try {
      const params: UpdateItemCommandInput = {
        TableName: this.tableName,
        Key: marshall(key),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: marshall(values, {
          removeUndefinedValues: true,
        }),
        UpdateExpression: updateExpression,
        ReturnValues: returnValues,
      };
      if (conditionExpression !== undefined) {
        params.ConditionExpression = conditionExpression;
      }
      const command = new UpdateItemCommand(params);
      const data = await this._client.send(command);
      if (returnValues === "NONE") return {} as T;
      if (data.Attributes === undefined) return undefined;
      return unmarshall(data.Attributes) as T;
    } catch (error: any) {
      console.error("Error: Table: updateData", error);
      if (rethrowOnError) throw error;
      return undefined;
    }
  }

  public async queryData(
    keyConditionExpression: string,
    expressionAttributeValues: any,
    projectionExpression: string = "",
    indexName?: string,
    rethrowOnError: boolean = false
  ): Promise<T[]> {
    try {
      const params: QueryCommandInput = {
        TableName: this.tableName,
        ConsistentRead: indexName === undefined,
        KeyConditionExpression: keyConditionExpression,
        ExpressionAttributeValues: marshall(expressionAttributeValues),
      };
      if (indexName !== undefined) params.IndexName = indexName;
      if (projectionExpression !== "")
        params.ProjectionExpression = projectionExpression;
      const command = new QueryCommand(params);
      let data = await this._client.send(command);
      const result: T[] = [];
      if (data.Items === undefined) return result;
      for (let i = 0; i < data.Items.length; i++) {
        result.push(unmarshall(data.Items[i]) as T);
      }
      let count = 0;
      while (data.LastEvaluatedKey !== undefined && count < 100) {
        const command1 = new QueryCommand({
          ...params,
          ExclusiveStartKey: data.LastEvaluatedKey,
        });
        data = await this._client.send(command1);
        if (data.Items === undefined) return result;
        for (let i = 0; i < data.Items.length; i++) {
          result.push(unmarshall(data.Items[i]) as T);
        }
        count++;
      }
      return result;
    } catch (error: any) {
      console.error("Error: Table: queryData", error);
      if (rethrowOnError) throw error;
      return [];
    }
  }
}
