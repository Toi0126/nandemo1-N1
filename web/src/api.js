import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/api';
import { fetchAuthSession } from 'aws-amplify/auth';
import { registrations } from './scoring.js';

let client;

export async function connect() {
  const res = await fetch('/amplify_outputs.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('amplify_outputs.json が見つかりません');
  Amplify.configure(await res.json());
  client = generateClient({ authMode: 'iam' });
  const session = await fetchAuthSession();
  if (!session.identityId) throw new Error('ゲスト認証に失敗しました');
}

function dataOf({ data, errors }, missing = 'データを取得できませんでした') {
  if (errors?.length) throw new Error(errors[0].message || errors[0].errorType || missing);
  if (!data) throw new Error(missing);
  return data;
}

async function listAll(query, eventId) {
  const rows = [];
  let nextToken;
  do {
    const page = await query({ eventId, nextToken });
    rows.push(...dataOf(page).filter(row => row.eventId === eventId));
    nextToken = page.nextToken;
  } while (nextToken);
  return rows;
}

export async function createEvent(title, entries) {
  if (!entries.length) throw new Error('採点対象を1件以上入力してください');
  const event = dataOf(await client.models.Event.create({ title }));
  for (const name of entries) {
    dataOf(await client.models.Candidate.create({ eventId: event.id, name, totalScore: 0 }));
  }
  return event;
}

export async function getEvent(id) {
  return dataOf(await client.models.Event.get({ id }), 'イベントが見つかりません');
}

export function listParticipants(eventId) {
  return listAll(client.models.Participant.listParticipantsByEvent, eventId);
}

export async function register(eventId, displayName, voterId, participants) {
  const existing = registrations(participants).get(voterId);
  if (existing?.displayName.trim() === displayName) return existing;
  if (participants.some(p => p.displayName?.trim() === displayName)) {
    throw new Error('同じ名前の参加者が既にいるため参加できません。別の名前にしてください');
  }
  // Concurrent registrations can both miss the index read. Their creates must target one key.
  const id = JSON.stringify([eventId, displayName]);
  const participant = dataOf(await client.models.Participant.create({ id, eventId, voterId, displayName }),
    '参加登録を確認できませんでした');
  if (!participant.id || participant.eventId !== eventId || participant.voterId !== voterId ||
      participant.displayName?.trim() !== displayName) throw new Error('参加登録が一致しません');
  return participant;
}

export async function loadResults(eventId, knownParticipants) {
  const [candidates, participants, votes] = await Promise.all([
    listAll(client.models.Candidate.listCandidatesByEvent, eventId),
    knownParticipants ?? listParticipants(eventId),
    listAll(client.models.Vote.listVotesByEvent, eventId),
  ]);
  return { candidates, participants, votes };
}

// AppSync forwards only fields selected by the mutation to subscribers.
const candidateFields = 'id eventId name totalScore createdAt updatedAt';

export async function saveVote({ eventId, id, voterId }, candidateId, score, voteId) {
  const result = await client.graphql({
    query: `mutation UpsertVote($eventId: ID!, $candidateId: ID!, $score: Int!,
      $participantId: ID, $voterId: String, $voteId: ID) {
      upsertVote(eventId: $eventId, candidateId: $candidateId, score: $score,
        participantId: $participantId, voterId: $voterId, voteId: $voteId) { ${candidateFields} }
    }`,
    variables: { eventId, candidateId, score, participantId: id, voterId, voteId },
    authMode: 'iam',
  });
  const saved = dataOf(result).upsertVote;
  if (saved?.id !== candidateId || saved.eventId !== eventId) throw new Error('保存を確認できませんでした');
}

export function subscribe(eventId, next, error) {
  return client.graphql({
    query: `subscription OnCandidateUpdated($eventId: ID!) {
      onCandidateUpdated(eventId: $eventId) { ${candidateFields} }
    }`,
    variables: { eventId },
    authMode: 'iam',
  }).subscribe({ next, error });
}
