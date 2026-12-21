import type { Schema } from '../../data/resource';
import {
  DynamoDBClient, GetItemCommand, QueryCommand, TransactWriteItemsCommand,
  type AttributeValue, type TransactWriteItem,
} from '@aws-sdk/client-dynamodb';

const ddb = new DynamoDBClient({});

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function getItem(table: string, id: string) {
  const result = await ddb.send(new GetItemCommand({
    TableName: table, Key: { id: { S: id } }, ConsistentRead: true,
  }));
  return result.Item;
}

// Older callers supplied only the guest identity. They still need a registration.
async function findRegistration(table: string, eventId: string, voterId: string) {
  let cursor: Record<string, AttributeValue> | undefined;
  do {
    const page = await ddb.send(new QueryCommand({
      TableName: table, IndexName: 'participantsByEventIdAndVoterId',
      KeyConditionExpression: 'eventId = :event AND voterId = :voter',
      ExpressionAttributeValues: { ':event': { S: eventId }, ':voter': { S: voterId } },
      ExclusiveStartKey: cursor,
    }));
    if (page.Items?.length) return page.Items[0];
    cursor = page.LastEvaluatedKey;
  } while (cursor);
}

export const handler: Schema['upsertVote']['functionHandler'] = async (event) => {
  const participants = requiredEnv('PARTICIPANT_TABLE_NAME');
  const votes = requiredEnv('VOTE_TABLE_NAME');
  const candidates = requiredEnv('CANDIDATE_TABLE_NAME');
  const { eventId, candidateId, participantId, score } = event.arguments;
  const identity = event.identity as { cognitoIdentityId?: string; cognito_identity_id?: string; sub?: string; username?: string } | null;
  const voterId = event.arguments.voterId ?? identity?.cognitoIdentityId
    ?? identity?.cognito_identity_id ?? identity?.sub ?? identity?.username;

  if (!Number.isInteger(score) || score < 0 || score > 2147483647) {
    throw new Error('点数は0以上の整数で入力してください');
  }
  if (!voterId?.trim() || !candidateId.trim() || !eventId.trim()) throw new Error('投票先が不明です');

  const participant = participantId
    ? await getItem(participants, participantId)
    : await findRegistration(participants, eventId, voterId);
  if (!participant?.id?.S || participant.eventId?.S !== eventId ||
      participant.voterId?.S !== voterId || !participant.displayName?.S?.trim()) {
    throw new Error('このイベントの参加登録を確認できませんでした');
  }

  // Keep existing IDs (including legacy UUIDs). New votes always have a deterministic key.
  const canonicalId = [eventId, candidateId, voterId].join('#');
  const id = event.arguments.voteId ?? canonicalId;
  const previous = await getItem(votes, id);
  if (previous && (previous.eventId?.S !== eventId || previous.candidateId?.S !== candidateId ||
      previous.voterId?.S !== voterId)) {
    throw new Error('保存済みの投票が一致しません。再読み込みしてください');
  }
  if (!previous && id !== canonicalId) throw new Error('更新対象の票が見つかりません');
  const oldScore = Number(previous?.score?.N ?? 0);
  // A modern form without a voteId saw an empty field. A repeated identical write is safe.
  if (previous && participantId && !event.arguments.voteId && oldScore !== score) {
    throw new Error('別の端末で採点されました。点数を確認して再度保存してください');
  }
  const ts = new Date().toISOString();
  const key = { id: { S: id } };
  const owner = { ':event': { S: eventId }, ':voter': { S: voterId } };
  const writeVote: TransactWriteItem = previous ? {
    Update: {
      TableName: votes, Key: key,
      UpdateExpression: 'SET score = :score, updatedAt = :ts',
      ConditionExpression: 'eventId = :event AND voterId = :voter AND candidateId = :candidate AND score = :oldScore',
      ExpressionAttributeValues: {
        ...owner, ':candidate': { S: candidateId }, ':oldScore': { N: String(oldScore) },
        ':score': { N: String(score) }, ':ts': { S: ts },
      },
    },
  } : {
    Put: {
      TableName: votes,
      Item: {
        ...key, eventId: { S: eventId }, candidateId: { S: candidateId },
        voterId: { S: voterId }, score: { N: String(score) },
        createdAt: { S: ts }, updatedAt: { S: ts },
      },
      ConditionExpression: 'attribute_not_exists(id)',
    },
  };

  await ddb.send(new TransactWriteItemsCommand({
    TransactItems: [
      {
        ConditionCheck: {
          TableName: participants, Key: { id: participant.id },
          ConditionExpression: 'eventId = :event AND voterId = :voter AND displayName = :name',
          ExpressionAttributeValues: { ...owner, ':name': participant.displayName },
        },
      },
      writeVote,
      {
        Update: {
          TableName: candidates, Key: { id: { S: candidateId } },
          ConditionExpression: 'eventId = :event',
          UpdateExpression: 'SET updatedAt = :ts ADD totalScore :delta',
          ExpressionAttributeValues: {
            ':event': { S: eventId }, ':delta': { N: String(score - oldScore) }, ':ts': { S: ts },
          },
        },
      },
    ],
  }));

  const item = await getItem(candidates, candidateId);
  if (!item) throw new Error('candidate not found');
  return {
    id: item.id.S!, eventId: item.eventId.S!, name: item.name.S!,
    totalScore: Number(item.totalScore.N ?? '0'),
    createdAt: item.createdAt.S!, updatedAt: item.updatedAt.S!,
  };
};
