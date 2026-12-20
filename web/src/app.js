import { Amplify } from 'aws-amplify';
import { generateClient } from 'aws-amplify/api';
import { fetchAuthSession } from 'aws-amplify/auth';

const OnCandidateUpdatedSubscription = /* GraphQL */ `
  subscription OnCandidateUpdated($eventId: ID!) {
    onCandidateUpdated(eventId: $eventId) {
      id
      eventId
      name
      totalScore
      createdAt
      updatedAt
    }
  }
`;

const $ = (id) => document.getElementById(id);

function getEventIdFromUrl() {
  const sp = new URLSearchParams(window.location.search);
  const raw = (sp.get('eventId') || sp.get('event_id') || '').trim();
  return raw;
}

function getParticipantNameFromUrlHash() {
  const raw = String(window.location.hash || '').replace(/^#/, '').trim();
  if (!raw) return '';

  const sp = new URLSearchParams(raw);
  return (sp.get('name') || '').trim();
}

function getVoterIdFromUrlHash() {
  const raw = String(window.location.hash || '').replace(/^#/, '').trim();
  if (!raw) return '';

  const sp = new URLSearchParams(raw);
  return (sp.get('voter') || '').trim();
}

function generateVoterId() {
  // Per-participant token (not tied to Cognito identityId) so one device can create multiple participants.
  try {
    if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // ignore
  }
  return `v_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
}

function buildParticipantLink(eventId, participantName, voterId) {
  // Best practice: avoid putting personal data in query params (server logs / analytics).
  // Keep eventId in query for routing, and keep participant name in hash.
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set('eventId', String(eventId ?? '').trim());

  const name = normalizeDisplayName(participantName);
  if (name) {
    const sp = new URLSearchParams();
    sp.set('name', name);
    const voter = String(voterId ?? '').trim();
    if (voter) sp.set('voter', voter);
    url.hash = sp.toString();
  }

  return url.toString();
}

function buildEventLink(eventId) {
  const url = new URL(window.location.origin + window.location.pathname);
  url.searchParams.set('eventId', String(eventId ?? '').trim());
  return url.toString();
}

function renderEventLink(root, eventId) {
  const url = buildEventLink(eventId);

  const line1 = document.createElement('div');
  line1.textContent = 'このリンクを共有すると、参加者が名前を登録して参加できます。';
  root.appendChild(line1);

  const a = document.createElement('a');
  a.href = url;
  a.textContent = url;
  root.appendChild(a);
}

function renderJoinLinks(containerId, { eventId, displayName, voterId }) {
  const root = $(containerId);
  if (!root) return;
  root.innerHTML = '';

  renderEventLink(root, eventId);

  const spacer = document.createElement('div');
  spacer.style.height = '10px';
  root.appendChild(spacer);

  const url = buildParticipantLink(eventId, displayName, voterId);
  const line1 = document.createElement('div');
  line1.textContent = 'この専用リンクをブックマークすると、次回も同じ名前で採点を続けられます。';
  root.appendChild(line1);

  const a = document.createElement('a');
  a.href = url;
  a.textContent = url;
  root.appendChild(a);
}

function renderCreateLinks(containerId, eventId) {
  const root = $(containerId);
  if (!root) return;
  root.innerHTML = '';

  const line0 = document.createElement('div');
  line0.textContent = `イベントID: ${String(eventId ?? '').trim()}`;
  root.appendChild(line0);

  const spacer = document.createElement('div');
  spacer.style.height = '10px';
  root.appendChild(spacer);

  renderEventLink(root, eventId);
}

const urlEventId = getEventIdFromUrl();
const state = {
  eventId: urlEventId || localStorage.getItem('eventId') || '',
  participant: null,
  event: null,
  candidates: [],
  scoresLoaded: false,
  savingScores: false,
  resultsRequest: 0,
  subs: [],
};

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function firstErrorMessage(errors) {
  const first = errors?.[0];
  if (!first) return '不明なエラーが発生しました';

  const msg = typeof first.message === 'string' ? first.message.trim() : '';
  if (msg) return msg;

  const type = typeof first.errorType === 'string' ? first.errorType.trim() : '';
  if (type) return type;

  try {
    return JSON.stringify(first);
  } catch {
    return '不明なエラーが発生しました';
  }
}

function toErrorMessage(e) {
  if (!e) return '不明なエラーが発生しました';
  if (e instanceof Error) return e.message || '不明なエラーが発生しました';
  if (typeof e === 'string') return e || '不明なエラーが発生しました';
  if (typeof e === 'object' && typeof e.message === 'string' && e.message.trim()) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return '不明なエラーが発生しました';
  }
}

function setParticipantModeUI() {
  const hasEventInUrl = Boolean(getEventIdFromUrl());
  $('create-section').hidden = hasEventInUrl;
  $('join-event-id').closest('label').hidden = hasEventInUrl;
}

function rememberParticipant(participant) {
  const { eventId, displayName, voterId } = participant;
  const url = buildParticipantLink(eventId, displayName, voterId);
  window.history.replaceState(window.history.state, '', url);

  state.eventId = eventId;
  state.participant = participant;
  localStorage.setItem('eventId', eventId);
  localStorage.setItem('participantName', displayName);
  localStorage.setItem('voterId', voterId);

  setParticipantModeUI();
  renderJoinLinks('join-result', participant);
}

function parseLines(text) {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function requireNonBlank(label, value) {
  const v = String(value ?? '').trim();
  if (!v) throw new Error(`${label}を入力してください`);
  return v;
}

function normalizeDisplayName(name) {
  return String(name ?? '').trim();
}

function competitionRankDesc(pairs) {
  // pairs: [{ id, score }]
  const sorted = [...pairs].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.id).localeCompare(String(b.id));
  });

  const ranks = new Map();
  let lastScore = null;
  let lastRank = null;

  for (let i = 0; i < sorted.length; i++) {
    const position = i + 1;
    const { id, score } = sorted[i];
    if (lastScore !== null && score === lastScore) {
      ranks.set(id, lastRank);
      continue;
    }
    ranks.set(id, position);
    lastScore = score;
    lastRank = position;
  }

  return ranks;
}

async function loadAmplifyOutputs() {
  const res = await fetch('/amplify_outputs.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('amplify_outputs.json not found. Run `npx ampx sandbox`.');
  return res.json();
}

async function ensureAmplifyConfigured() {
  const outputs = await loadAmplifyOutputs();
  Amplify.configure(outputs);

  // Ensure the generated client picks up the configured backend and uses
  // the correct default authorization provider for this app (guest IAM).
  if (!client) {
    client = generateClient({ authMode: 'iam' });
  }
}

async function ensureIdentity() {
  const session = await fetchAuthSession();
  if (!session.identityId) throw new Error('identityId not available (guest access disabled?)');
}

let client;

async function createEvent(title, entryNames) {
  if (!title.trim()) throw new Error('タイトルを入力してください');
  if (!entryNames.length) throw new Error('採点対象を1件以上入力してください');

  const { data: event, errors } = await client.models.Event.create({ title });
  if (errors?.length) throw new Error(errors[0].message);
  if (!event) throw new Error('failed to create event');

  const candidates = [];
  for (const name of entryNames) {
    const { data: cand, errors: candErrors } = await client.models.Candidate.create({
      eventId: event.id,
      name,
      totalScore: 0,
    });
    if (candErrors?.length) throw new Error(candErrors[0].message);
    if (cand) candidates.push(cand);
  }

  return { eventId: event.id, candidates };
}

async function listAll(query, args) {
  const rows = [];
  let nextToken;
  do {
    const page = await query({ ...args, nextToken });
    if (page.errors?.length) throw new Error(firstErrorMessage(page.errors));
    rows.push(...(page.data ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return rows;
}

function latestByKey(rows, keyOf) {
  const latest = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const previous = latest.get(key);
    const updatedAt = row.updatedAt ?? row.createdAt ?? '';
    const previousUpdatedAt = previous?.updatedAt ?? previous?.createdAt ?? '';
    if (!previous || updatedAt > previousUpdatedAt || (updatedAt === previousUpdatedAt && row.id > previous.id)) {
      latest.set(key, row);
    }
  }
  return latest;
}

async function registerParticipant(eventId, displayName, voterId) {
  const [{ data: event, errors: eventErrors }, participants] = await Promise.all([
    client.models.Event.get({ id: eventId }),
    listAll(client.models.Participant.listParticipantsByEvent, { eventId }),
  ]);
  if (eventErrors?.length) throw new Error(firstErrorMessage(eventErrors));
  if (!event) throw new Error('イベントが見つかりません');

  const existing = latestByKey(participants, (p) => p.voterId).get(voterId);
  if (existing && normalizeDisplayName(existing.displayName) === displayName) return existing;
  if (participants.some((p) => normalizeDisplayName(p.displayName) === displayName)) {
    throw new Error('同じ名前の参加者が既にいるため参加できません。別の名前にしてください');
  }

  const { data, errors } = await client.models.Participant.create({ eventId, voterId, displayName });
  if (errors?.length) throw new Error(firstErrorMessage(errors));
  if (!data) throw new Error('参加登録を確認できませんでした');
  return data;
}

async function resumeParticipant(eventId, voterId) {
  const participants = await listAll(client.models.Participant.listParticipantsByEvent, { eventId });
  const participant = latestByKey(participants, (p) => p.voterId).get(voterId);

  if (!normalizeDisplayName(participant?.displayName)) {
    throw new Error('このイベントの参加者が見つかりません');
  }
  return participant;
}

function loadParticipantVotes({ eventId, voterId }) {
  return listAll(client.models.Vote.listVotesByEventAndVoter, { eventId, voterId: { eq: voterId } });
}

async function loadEventAndCandidates() {
  if (!state.eventId) return;

  const { eventId, participant } = state;
  state.scoresLoaded = false;
  $('btn-save-scores').disabled = true;

  const [{ data: event, errors: eventErrors }, candidates] = await Promise.all([
    client.models.Event.get({ id: eventId }),
    listAll(client.models.Candidate.listCandidatesByEvent, { eventId }),
  ]);
  if (eventErrors?.length) throw new Error(firstErrorMessage(eventErrors));

  state.event = event;
  state.candidates = candidates;
  showSections();
  setupRealtime();
  if (!event || !participant) return;

  const votes = latestByKey(await loadParticipantVotes(participant), (v) => v.candidateId);
  renderScoreForm(votes);
  state.scoresLoaded = true;
  $('btn-save-scores').disabled = false;
}

function showSections() {
  const { event, eventId, participant } = state;
  $('results-section').hidden = !event;
  $('score-section').hidden = !event || !participant;
  $('score-form').replaceChildren();

  if (event && participant) {
    setText('score-meta', 'イベント: ' + event.title + ' / あなた: ' + participant.displayName);
  }

  $('join-event-id').value = eventId;
  if (participant) $('join-name').value = participant.displayName;
}

function renderScoreForm(votes) {
  const root = $('score-form');

  for (const entry of state.candidates) {
    const row = document.createElement('div');
    row.className = 'score-row';

    const name = document.createElement('div');
    name.textContent = entry.name;

    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.inputMode = 'numeric';
    input.placeholder = '0以上の整数';
    input.dataset.candidateId = entry.id;
    const vote = votes.get(entry.id);
    if (vote) input.value = String(vote.score);

    row.appendChild(name);
    row.appendChild(input);
    root.appendChild(row);
  }
}

function readScoresFromForm() {
  const inputs = $('score-form').querySelectorAll('input[data-candidate-id]');
  const scores = [];
  for (const input of inputs) {
    const candidateId = input.dataset.candidateId;
    if (!candidateId) throw new Error('候補IDが取得できませんでした（再読み込みしてください）');
    const v = input.value === '' ? 0 : Number(input.value);
    if (!Number.isFinite(v) || v < 0) throw new Error('score must be a non-negative integer');
    scores.push({ candidateId, score: Math.trunc(v) });
  }
  return scores;
}

async function upsertVotesViaModels(participant, scores) {
  const { eventId, voterId } = participant;
  const existingVotes = latestByKey(await loadParticipantVotes(participant), (v) => v.candidateId);

  for (const { candidateId, score } of scores) {
    const existing = existingVotes.get(candidateId);
    if (existing?.score === score) continue;

    const { errors } = existing
      ? await client.models.Vote.update({ id: existing.id, score })
      : await client.models.Vote.create({
          id: [eventId, candidateId, voterId].join('#'),
          eventId,
          candidateId,
          voterId,
          score,
        });
    if (errors?.length) throw new Error(firstErrorMessage(errors));
  }
}

function renderTable(headers, rows) {
  const table = document.createElement('table');
  table.className = 'table';

  const thead = document.createElement('thead');
  const trh = document.createElement('tr');
  for (const h of headers) {
    const th = document.createElement('th');
    th.textContent = h;
    trh.appendChild(th);
  }
  thead.appendChild(trh);

  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (const c of r) {
      const td = document.createElement('td');
      td.textContent = String(c);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }

  table.appendChild(thead);
  table.appendChild(tbody);
  return table;
}

async function refreshResults() {
  const eventId = state.eventId;
  if (!eventId) return;
  const request = ++state.resultsRequest;

  const [candidates, participants, votes] = await Promise.all([
    listAll(client.models.Candidate.listCandidatesByEvent, { eventId }),
    listAll(client.models.Participant.listParticipantsByEvent, { eventId }),
    listAll(client.models.Vote.listVotesByEvent, { eventId }),
  ]);
  if (request !== state.resultsRequest || eventId !== state.eventId) return;

  const registeredByVoter = latestByKey(participants, (p) => p.voterId);
  const votesByVoter = new Map();
  for (const vote of votes) {
    if (!normalizeDisplayName(registeredByVoter.get(vote.voterId)?.displayName)) continue;
    if (!votesByVoter.has(vote.voterId)) votesByVoter.set(vote.voterId, []);
    votesByVoter.get(vote.voterId).push(vote);
  }

  const participantResults = [];
  const totals = new Map(candidates.map((candidate) => [candidate.id, 0]));
  for (const participant of registeredByVoter.values()) {
    if (!normalizeDisplayName(participant.displayName)) continue;
    const votesByCandidate = latestByKey(votesByVoter.get(participant.voterId) ?? [], (v) => v.candidateId);
    const scores = new Map();
    for (const candidate of candidates) {
      const score = Number(votesByCandidate.get(candidate.id)?.score ?? 0);
      scores.set(candidate.id, score);
      totals.set(candidate.id, totals.get(candidate.id) + score);
    }
    participantResults.push({ participant, scores });
  }

  const content = document.createDocumentFragment();
  const heading = document.createElement('h3');
  heading.textContent = '全員合計（合計点と順位）';
  content.appendChild(heading);
  content.appendChild(renderTable(['順位', '対象', '合計点'], rankingRows(candidates, totals)));

  participantResults.sort((a, b) => a.participant.displayName.localeCompare(b.participant.displayName));
  for (const { participant, scores } of participantResults) {
    const heading = document.createElement('h3');
    heading.textContent = participant.displayName + ' の順位';
    content.appendChild(heading);
    content.appendChild(renderTable(['順位', '対象', '点数'], rankingRows(candidates, scores)));
  }

  $('results').replaceChildren(content);
}

function rankingRows(candidates, scores) {
  const rows = candidates.map(({ id, name }) => ({ id, name, score: scores.get(id) ?? 0 }));
  const ranks = competitionRankDesc(rows);
  return rows
    .sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)))
    .map(({ id, name, score }) => [ranks.get(id), name, score]);
}

function teardownRealtime() {
  for (const sub of state.subs) {
    try {
      sub.unsubscribe();
    } catch {
      // ignore
    }
  }
  state.subs = [];
}

function setupRealtime() {
  teardownRealtime();
  if (!state.eventId) return;

  // NOTE: Custom subscription is not included in model_introspection, so use graphql() directly.
  const observable = client.graphql({
    query: OnCandidateUpdatedSubscription,
    variables: { eventId: state.eventId },
    authMode: 'iam',
  });

  const sub = observable.subscribe({
    next: async ({ data }) => {
      if (!data) return;
      try {
        await refreshResults();
      } catch (e) {
        console.warn('failed to refresh results after subscription event', e);
      }
    },
    error: (err) => {
      console.warn('subscription error', err);
    },
  });

  state.subs.push(sub);
}


$('btn-create').addEventListener('click', async () => {
  setText('create-result', '');
  try {
    const title = requireNonBlank('タイトル', $('create-title').value);
    const entries = parseLines($('create-entries').value);

    const r = await createEvent(title, entries);
    state.eventId = r.eventId;
    state.participant = null;
    localStorage.setItem('eventId', state.eventId);

    renderCreateLinks('create-result', state.eventId);

    await loadEventAndCandidates();
    await refreshResults();
  } catch (e) {
    setText('create-result', `失敗: ${e.message}`);
  }
});

$('btn-join').addEventListener('click', async () => {
  const button = $('btn-join');
  if (button.disabled || state.savingScores) return;
  button.disabled = true;
  $('btn-save-scores').disabled = true;
  setText('join-result', '');

  try {
    const eventId = requireNonBlank('イベントID', $('join-event-id').value);
    const name = requireNonBlank('名前', $('join-name').value);
    const active = state.participant;
    const voterId = active?.eventId === eventId && normalizeDisplayName(active.displayName) === name
      ? active.voterId
      : generateVoterId();

    const participant = await registerParticipant(eventId, name, voterId);
    rememberParticipant(participant);

    await loadEventAndCandidates();
    await refreshResults();
  } catch (e) {
    setText('join-result', '失敗: ' + toErrorMessage(e));
  } finally {
    button.disabled = false;
    $('btn-save-scores').disabled = !state.scoresLoaded;
  }
});

$('btn-save-scores').addEventListener('click', async () => {
  const participant = state.participant;
  const button = $('btn-save-scores');
  if (button.disabled || !participant || participant.eventId !== state.eventId || !state.scoresLoaded || state.savingScores) return;

  state.savingScores = true;
  button.disabled = true;
  setText('score-result', '');
  try {
    await upsertVotesViaModels(participant, readScoresFromForm());
    setText('score-result', '保存しました');
    await refreshResults();
  } catch (e) {
    setText('score-result', '失敗: ' + toErrorMessage(e));
  } finally {
    state.savingScores = false;
    button.disabled = !state.scoresLoaded;
  }
});

$('btn-refresh-results').addEventListener('click', async () => {
  try {
    await refreshResults();
  } catch (e) {
    $('results').textContent = `失敗: ${e.message}`;
  }
});

(async function boot() {
  try {
    setParticipantModeUI();
    $('join-event-id').value = state.eventId;

    await ensureAmplifyConfigured();
    await ensureIdentity();

    const voterFromHash = getVoterIdFromUrlHash();
    const nameFromHash = getParticipantNameFromUrlHash();
    if (urlEventId && (voterFromHash || nameFromHash)) {
      try {
        const rememberedVoter = localStorage.getItem('eventId') === urlEventId
          && localStorage.getItem('participantName') === nameFromHash
          ? localStorage.getItem('voterId')
          : '';
        const voterId = voterFromHash || rememberedVoter;
        const participant = voterId
          ? await resumeParticipant(urlEventId, voterId)
          : await registerParticipant(urlEventId, nameFromHash, generateVoterId());
        rememberParticipant(participant);
      } catch (e) {
        setText('join-result', '参加情報を復元できませんでした: ' + toErrorMessage(e));
      }
    }

    await loadEventAndCandidates();
    await refreshResults();
  } catch (e) {
    setText(state.participant ? 'score-result' : 'join-result', '読み込み失敗: ' + toErrorMessage(e));
  } finally {
    $('btn-join').disabled = false;
    $('btn-create').disabled = false;
  }
})();
