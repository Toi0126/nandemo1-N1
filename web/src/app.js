import { connect, createEvent, getEvent, listParticipants, loadResults, register, saveVote, subscribe } from './api.js';
import { aggregate, rankingRows, registrations } from './scoring.js';

const $ = id => document.getElementById(id);
const saveButton = $('btn-save-scores');
const joinButton = $('btn-join');
const createButton = $('btn-create');
let current;

function message(error) {
  return error?.errors?.[0]?.message || error?.message || String(error);
}

function setBusy(busy) {
  joinButton.disabled = createButton.disabled = busy;
  saveButton.disabled = busy || !current?.participant || !$('score-form').childElementCount;
}

function setParticipantModeUI() {
  const shared = Boolean(getEventIdFromUrl());
  $('create-section').hidden = shared;
  $('join-event-id').closest('label').hidden = shared;
}

function getEventIdFromUrl() {
  const sp = new URLSearchParams(window.location.search);
  const raw = (sp.get('eventId') || sp.get('event_id') || '').trim();
  return raw;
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
  const url = new URL(buildEventLink(eventId));

  const name = participantName?.trim();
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

function requireNonBlank(label, value) {
  const v = String(value ?? '').trim();
  if (!v) throw new Error(`${label}を入力してください`);
  return v;
}

function rememberParticipant(participant) {
  const { eventId, displayName, voterId } = participant;
  history.replaceState(history.state, '', buildParticipantLink(eventId, displayName, voterId));
  localStorage.setItem('participantName', displayName);
  localStorage.setItem('voterId', voterId);
  $('join-name').value = displayName;
  setParticipantModeUI();
  renderJoinLinks('join-result', participant);
}

async function restoreParticipant(eventId, participants) {
  const hash = new URLSearchParams(location.hash.slice(1));
  const name = hash.get('name')?.trim();
  const token = hash.get('voter')?.trim();
  if (!name && !token) return null;

  const remembered = localStorage.getItem('eventId') === eventId &&
    localStorage.getItem('participantName') === name && localStorage.getItem('voterId');
  const voterId = token || remembered;
  // Old name-only links allowed joining. Never silently register an unknown token.
  if (!voterId) return register(eventId, name, generateVoterId(), participants);
  const participant = registrations(participants).get(voterId);
  if (participant?.eventId !== eventId) throw new Error('このイベントの参加者が見つかりません');
  return participant;
}

async function openEvent(event, participant = null, participants) {
  clearTimeout(current?.timer);
  current?.subscription?.unsubscribe();
  const session = { eventId: event.id, participant, request: 0 };
  current = session;
  $('join-event-id').value = event.id;
  $('results-section').hidden = false;
  $('score-section').hidden = !participant;
  $('score-form').replaceChildren();
  $('results').replaceChildren();
  $('score-result').textContent = '';
  $('join-result').replaceChildren();
  localStorage.setItem('eventId', event.id);
  if (participant) {
    rememberParticipant(participant);
    $('score-meta').textContent = 'イベント: ' + event.title + ' / あなた: ' + participant.displayName;
  }

  const onError = () => {
    if (current === session) $('live-error').textContent = '自動更新に接続できません。更新ボタンをお使いください。';
  };
  $('live-error').textContent = '';
  try {
    session.subscription = subscribe(event.id, () => {
      if (current !== session || session.saving) return;
      // Collapse bursts of per-candidate notifications into one read after index propagation.
      clearTimeout(session.timer);
      session.timer = setTimeout(() => refreshResults(session), 200);
    }, onError);
  } catch {
    onError();
  }
  // Registration can finish before the participant index catches up.
  if (participant && !participants.some(p => p.id === participant.id)) participants = [...participants, participant];
  await refreshResults(session, { participants });
}

function renderScoreForm(candidates) {
  const root = $('score-form');

  for (const entry of candidates) {
    const row = document.createElement('div');
    row.className = 'score-row';

    const name = document.createElement('div');
    name.textContent = entry.name;

    const input = document.createElement('input');
    input.type = 'number';
    input.setAttribute('aria-label', entry.name);
    input.min = '0';
    input.inputMode = 'numeric';
    input.placeholder = '0以上の整数';
    input.dataset.candidateId = entry.id;

    row.appendChild(name);
    row.appendChild(input);
    root.appendChild(row);
  }
}

function syncScores(candidates, votes) {
  const form = $('score-form');
  if (!form.childElementCount) renderScoreForm(candidates);
  for (const input of form.querySelectorAll('input')) {
    const vote = votes?.get(input.dataset.candidateId);
    if (!vote) continue;
    // Keep local edits while advancing the baseline from another device.
    if (input.value === input.defaultValue && !input.validity.badInput) input.value = vote.score;
    input.defaultValue = String(vote.score);
    input.dataset.voteId = vote.id;
  }
  saveButton.disabled = joinButton.disabled || !form.childElementCount;
}

function pendingScores() {
  const pending = [];
  for (const input of $('score-form').querySelectorAll('input')) {
    const score = input.value === '' ? 0 : input.valueAsNumber;
    if (input.validity.badInput || !Number.isInteger(score) || score < 0 || score > 2147483647) {
      throw new Error('点数は0以上2147483647以下の整数で入力してください');
    }
    if (input.defaultValue !== '' && Number(input.defaultValue) === score) continue;
    pending.push({ input, score });
  }
  return pending;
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

function renderResults(candidates, totals, groups) {
  const participantResults = [...groups.values()];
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

async function refreshResults(session, { saved = new Map(), retry = true, participants: known } = {}) {
  if (!session || current !== session || session.saving) return;
  const request = ++session.request;
  const active = () => current === session && request === session.request;
  try {
    const { candidates, participants, votes } = await loadResults(session.eventId, known);
    if (!active()) return;
    const { totals, groups } = aggregate(candidates, participants, votes);
    if (session.participant) {
      const own = groups.get(session.participant.voterId);
      const stale = [...saved].some(([id, score]) => own?.scores.get(id) !== score);
      // The event indexes may lag a successful registration or vote transaction.
      if (retry && (!own || stale)) {
        await new Promise(resolve => setTimeout(resolve, 300));
        if (active()) return refreshResults(session, { saved, retry: false });
        return;
      }
      if (!own) {
        $('score-form').replaceChildren();
        saveButton.disabled = true;
        $('join-result').textContent = '参加登録を確認できません。再度参加してください。';
      } else if (stale) {
        throw new Error('保存した点数がまだ反映されていません。再度更新してください。');
      } else {
        syncScores(candidates, own.votes);
      }
    }
    renderResults(candidates, totals, groups);
    $('results-error').textContent = '';
  } catch (error) {
    if (active()) $('results-error').textContent = '結果の更新に失敗: ' + message(error);
  }
}

createButton.addEventListener('click', async () => {
  setBusy(true);
  $('create-result').textContent = '';
  try {
    const title = requireNonBlank('タイトル', $('create-title').value);
    const entries = $('create-entries').value.split('\n').map(s => s.trim()).filter(Boolean);
    const event = await createEvent(title, entries);
    renderCreateLinks('create-result', event.id);
    await openEvent(event);
  } catch (error) {
    $('create-result').textContent = '失敗: ' + message(error);
  } finally {
    setBusy(false);
  }
});

joinButton.addEventListener('click', async () => {
  setBusy(true);
  try {
    const eventId = requireNonBlank('イベントID', $('join-event-id').value);
    const name = requireNonBlank('名前', $('join-name').value);
    const active = current?.participant;
    const voterId = active?.eventId === eventId && active.displayName.trim() === name
      ? active.voterId : generateVoterId();
    const [event, participants] = await Promise.all([getEvent(eventId), listParticipants(eventId)]);
    const participant = await register(eventId, name, voterId, participants);
    await openEvent(event, participant, participants);
  } catch (error) {
    $('join-result').textContent = '失敗: ' + message(error);
  } finally {
    setBusy(false);
  }
});

saveButton.addEventListener('click', async () => {
  const session = current;
  if (saveButton.disabled || !session?.participant || session.participant.eventId !== session.eventId) return;
  setBusy(true);
  const saved = new Map();
  session.saving = true;
  ++session.request;
  $('score-result').textContent = '';
  try {
    for (const { input, score } of pendingScores()) {
      const { candidateId, voteId } = input.dataset;
      await saveVote(session.participant, candidateId, score, voteId);
      saved.set(candidateId, score);
      input.dataset.voteId ||= [session.eventId, candidateId, session.participant.voterId].join('#');
      input.defaultValue = String(score);
      if (!input.value && !score) input.value = '0';
    }
    $('score-result').textContent = '保存しました';
  } catch (error) {
    $('score-result').textContent = '失敗: ' + message(error);
  } finally {
    session.saving = false;
    await refreshResults(session, { saved });
    setBusy(false);
  }
});

$('btn-refresh-results').addEventListener('click', () => refreshResults(current));
window.addEventListener('hashchange', () => location.reload());

(async function boot() {
  try {
    setParticipantModeUI();
    const urlEventId = getEventIdFromUrl();
    const eventId = urlEventId || localStorage.getItem('eventId') || '';
    $('join-event-id').value = eventId;
    await connect();
    if (!eventId) return;
    const [event, participants] = await Promise.all([getEvent(eventId), listParticipants(eventId)]);
    let participant = null;
    let restoreError;
    if (urlEventId) {
      try {
        participant = await restoreParticipant(eventId, participants);
      } catch (error) {
        restoreError = message(error);
      }
    }
    await openEvent(event, participant, participants);
    if (restoreError) $('join-result').textContent = '参加情報を復元できませんでした: ' + restoreError;
  } catch (error) {
    $('join-result').textContent = '読み込み失敗: ' + message(error);
  } finally {
    setBusy(false);
  }
})();
