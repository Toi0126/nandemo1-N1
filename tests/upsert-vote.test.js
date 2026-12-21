import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { handler } from '../amplify/functions/upsert-vote/handler.ts';

process.env.PARTICIPANT_TABLE_NAME = 'participants';
process.env.VOTE_TABLE_NAME = 'votes';
process.env.CANDIDATE_TABLE_NAME = 'candidates';

const args = { eventId: 'e', candidateId: 'x', participantId: 'p', voterId: 'alice', score: 78 };
const participant = { id: { S: 'p' }, eventId: { S: 'e' }, voterId: { S: 'alice' }, displayName: { S: 'Alice' } };
const candidate = { id: { S: 'x' }, eventId: { S: 'e' }, name: { S: 'X' }, totalScore: { N: '78' },
  createdAt: { S: '2025-01-01T00:00:00Z' }, updatedAt: { S: '2025-01-02T00:00:00Z' } };

function stub(t, registration, vote) {
  const writes = [];
  t.mock.method(DynamoDBClient.prototype, 'send', async ({ input }) => {
    if (input.TransactItems) {
      writes.push(input.TransactItems);
      return {};
    }
    if (input.TableName === 'participants') return { Item: registration, Items: registration ? [registration] : [] };
    if (input.TableName === 'votes') return { Item: vote };
    if (input.TableName === 'candidates') return { Item: candidate };
    throw new Error('unknown table');
  });
  return writes;
}

for (const [name, registration] of [
  ['missing', undefined], ['wrong event', { ...participant, eventId: { S: 'other' } }],
  ['wrong token', { ...participant, voterId: { S: 'other' } }],
  ['blank name', { ...participant, displayName: { S: '  ' } }],
]) {
  test('rejects registration: ' + name, async t => {
    const writes = stub(t, registration);
    await assert.rejects(handler({ arguments: args }));
    assert.equal(writes.length, 0);
  });
}

test('rejects invalid scores without writing', async t => {
  const writes = stub(t, participant);
  for (const score of [-1, 1.5, NaN, 2147483648]) {
    await assert.rejects(handler({ arguments: { ...args, score } }));
  }
  assert.equal(writes.length, 0);
});

test('transaction checks registration and event, uses participant token despite shared guest identity', async t => {
  const writes = stub(t, participant);
  const result = await handler({ arguments: args, identity: { cognitoIdentityId: 'guest' } });
  assert.equal(result.eventId, 'e');
  const items = writes[0];
  assert.equal(items.find(i => i.Put).Put.Item.id.S, 'e#x#alice');
  assert.equal(items.find(i => i.ConditionCheck).ConditionCheck.TableName, 'participants');
  assert.match(items.find(i => i.Update).Update.ConditionExpression, /eventId/);
});

test('legacy vote is updated in place with a conditional delta', async t => {
  const old = { id: { S: 'legacy' }, eventId: { S: 'e' }, voterId: { S: 'alice' },
    candidateId: { S: 'x' }, score: { N: '70' } };
  const writes = stub(t, participant, old);
  await handler({ arguments: { ...args, voteId: 'legacy' } });
  const updates = writes[0].map(i => i.Update).filter(Boolean);
  const vote = updates.find(u => u.TableName === 'votes');
  assert.equal(vote.Key.id.S, 'legacy');
  assert.match(vote.ConditionExpression, /:oldScore/);
  assert.equal(updates.find(u => u.TableName === 'candidates').ExpressionAttributeValues[':delta'].N, '8');
});

test('a legacy ID cannot overwrite another participant’s vote', async t => {
  const writes = stub(t, participant, { id: { S: 'legacy' }, voterId: { S: 'bob' }, score: { N: '50' } });
  await assert.rejects(handler({ arguments: { ...args, voteId: 'legacy' } }));
  assert.equal(writes.length, 0);
});

test('legacy identity-only calls still require a matching registration', async t => {
  const writes = stub(t, participant);
  const legacy = { eventId: 'e', candidateId: 'x', score: 7 };
  await assert.rejects(handler({ arguments: legacy }));
  await handler({ arguments: legacy, identity: { cognitoIdentityId: 'alice' } });
  assert.equal(writes.length, 1);
});

test('a stale new-vote form cannot reset another device’s score to zero', async t => {
  const writes = stub(t, participant, { id: { S: 'e#x#alice' }, eventId: { S: 'e' },
    voterId: { S: 'alice' }, candidateId: { S: 'x' }, score: { N: '92' } });
  await assert.rejects(handler({ arguments: { ...args, score: 0 } }));
  assert.equal(writes.length, 0);
});
