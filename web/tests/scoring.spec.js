import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const shared = 'http://localhost/?eventId=e';
const personal = shared + '#name=Alice&voter=a';
const field = (page, id) => page.locator('[data-candidate-id="' + id + '"]');
const save = (page) => page.locator('#btn-save-scores');
const message = (page) => page.locator('#score-result');
const total = (page) => page.locator('#results table').first();
const alice = { id: 'p', eventId: 'e', voterId: 'a', displayName: 'Alice' };

function vote(candidateId, score, voterId = 'a') {
  return { eventId: 'e', candidateId, voterId, id: [voterId, candidateId].join('-'), score };
}

// Serve the production modules unchanged. Only the Amplify SDK boundary is replaced.
async function setup(context) {
  const db = {
    participants: [alice], votes: [], writes: [],
    candidates: ['x', 'y', 'z'].map(id => ({ id, name: id, eventId: 'e' })),
  };
  const html = readFileSync('index.html', 'utf8').replace('<head>', `<head>
    <script type="importmap">{"imports":{"aws-amplify":"/sdk.js",
      "aws-amplify/auth":"/sdk.js","aws-amplify/api":"/sdk.js"}}</script>`);
  await context.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (path === '/amplify_outputs.json') return route.fulfill({ json: {} });
    if (path === '/sdk.js') return route.fulfill({ path: 'tests/sdk.js' });
    if (path.startsWith('/src/') || path === '/style.css') return route.fulfill({ path: path.slice(1) });
    return route.abort();
  });
  const error = (message) => ({ errors: [{ message }], data: null });
  await context.exposeBinding('api', async (_, op, args) => {
    const page = rows => {
      const offset = Number(args.nextToken ?? 0);
      return { data: rows.slice(offset, offset + 3), nextToken: rows.length > offset + 3 ? String(offset + 3) : null };
    };
    switch (op) {
      case 'createEvent': return { data: { ...args, id: 'e' } };
      case 'createCandidate': {
        const data = { ...args, id: args.name };
        db.candidates.push(data);
        return { data };
      }
      case 'event': return { data: { id: 'e', title: '大会' } };
      case 'candidates': return page(db.candidates);
      case 'participants': return page(db.hideParticipants ? [] : db.participants);
      case 'votes':
        if (db.stale) {
          const stale = db.stale;
          db.stale = null;
          return page(stale);
        }
        if (db.failRead) return error('read failed');
        return page(db.votes);
      case 'join': {
        if (db.failJoin) return error('join failed');
        const data = { id: 'p' + db.participants.length, ...args };
        if (db.participants.some(p => p.id === data.id)) return error('duplicate');
        db.participants.push(data);
        return { data };
      }
      case 'upsertVote': {
        const id = args.voteId ?? [args.eventId, args.candidateId, args.voterId].join('#');
        const old = db.votes.find(v => v.id === id);
        const row = { ...old, ...args };
        db.writes.push(row.candidateId);
        if (db.failWrite === row.candidateId) return error('write failed');
        if (db.noData) return { data: null };
        row.id = id;
        row.updatedAt = new Date().toISOString();
        if (old) Object.assign(old, row);
        else db.votes.push(row);
        const candidate = db.candidates.find(c => c.id === row.candidateId);
        for (const tab of context.pages()) {
          await tab.evaluate(c => window.notify?.(c), candidate);
        }
        return { data: { upsertVote: candidate } };
      }
      default: throw new Error(op);
    }
  });
  return db;
}

test('shared link, failed join and unknown token cannot save', async ({ context, page }) => {
  const db = await setup(context);
  db.failJoin = true;
  await page.goto(shared);
  await page.fill('#join-name', 'Bob');
  await page.click('#btn-join');
  await expect(page.locator('#join-result')).toContainText('join failed');
  await expect(page).toHaveURL(shared);
  await expect(page.locator('#score-form input')).toHaveCount(0);
  await page.goto(shared + '#name=Alice&voter=unknown');
  await expect(page.locator('#join-result')).toContainText('復元できません');
  await expect(save(page)).toBeDisabled();
  expect(db.writes).toEqual([]);
});

test('join replaces URL, reload restores zero and saved scores, shared URL stays anonymous', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(shared);
  await page.fill('#join-name', ' 太郎 & A ');
  await page.click('#btn-join');
  await expect(save(page)).toBeEnabled();
  const hash = new URLSearchParams(new URL(page.url()).hash.slice(1));
  expect(hash.get('name')).toBe('太郎 & A');
  expect(hash.get('voter')).toBe(db.participants[1].voterId);
  await field(page, 'x').fill('87');
  await save(page).click();
  await expect(message(page)).toContainText('保存しました');
  await page.reload();
  await expect(field(page, 'x')).toHaveValue('87');
  await expect(field(page, 'z')).toHaveValue('0');
  await field(page, 'x').fill('90');
  await save(page).click();
  await expect(total(page)).toContainText('90');
  expect(db.participants).toHaveLength(2);
  await page.goto(shared);
  await expect(page.locator('#btn-join')).toBeEnabled();
  await expect(save(page)).toBeDisabled();
});

test('805 includes 266 orphan points, latest registered scores give 539 and rank 6 across pages', async ({ context, page }) => {
  const db = await setup(context);
  db.candidates = ['A', 'B', 'C', 'D', 'E', '空前メテオ'].map(name => ({ id: name, name, eventId: 'e' }));
  db.participants = [90, 90, 90, 90, 90, 89].map((score, i) => {
    const voterId = 'v' + i;
    db.votes.push(...db.candidates.map(c => vote(c.id, c.name === '空前メテオ' ? score : 95, voterId)));
    return { ...alice, voterId, id: voterId, displayName: voterId };
  });
  db.votes[5].updatedAt = '2025-01-02T00:00:00Z';
  db.votes.push({ ...db.votes[5], id: 'older', score: 100, updatedAt: '2025-01-01T00:00:00Z' });
  db.votes.push(...[90, 90, 86].map((s, i) => vote('空前メテオ', s, 'ghost' + i)));
  await page.goto(shared);
  await expect(total(page).locator('tbody tr').last().locator('td')).toHaveText(['6', '空前メテオ', '539']);
  await expect(page.locator('#results table')).toHaveCount(7);
});

test('same rank skips the next place for both totals and individuals', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [vote('x', 4), vote('y', 4), vote('z', 1)];
  await page.goto(personal);
  await expect(page.locator('#results tbody td:first-child')).toHaveText(['1','1','3','1','1','3']);
});

test('another device receives updates and keeps independent unsaved changes', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [vote('x', 1), vote('y', 2), vote('z', 3)];
  const other = await context.newPage();
  await Promise.all([page.goto(personal), other.goto(personal)]);
  await field(other, 'y').fill('72');
  await field(page, 'x').fill('81');
  await save(page).click();
  await expect(total(other)).toContainText('81');
  await expect(field(other, 'y')).toHaveValue('72');
  await save(other).click();
  await expect(total(page)).toContainText('72');
  expect(db.votes.map(v => v.score)).toEqual([81, 72, 3]);
});

test('partial failure retries pending scores only and keeps legacy vote IDs', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [vote('x', 3)];
  db.failWrite = 'y';
  await page.goto(personal);
  await field(page, 'x').fill('83');
  await field(page, 'y').fill('91');
  await save(page).click();
  await expect(message(page)).toContainText('write failed');
  await expect(field(page, 'y')).toHaveValue('91');
  db.failWrite = null;
  await save(page).click();
  await expect(message(page)).toContainText('保存しました');
  expect(db.writes).toEqual(['x','y','y','z']);
  expect(db.votes.map(v => v.score)).toEqual([83,91,0]);
});

test('fractional scores are rejected before writing', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(personal);
  await field(page, 'x').fill('1.9');
  await save(page).click();
  await expect(message(page)).toContainText('整数');
  expect(db.writes).toEqual([]);
});

test('missing mutation data is not success and retry works', async ({ context, page }) => {
  const db = await setup(context);
  db.noData = true;
  await page.goto(personal);
  await field(page, 'x').fill('13');
  await save(page).click();
  await expect(message(page)).toContainText('失敗');
  db.noData = false;
  await save(page).click();
  await expect(message(page)).toContainText('保存しました');
});

test('read failure after successful writes is not a save failure', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(personal);
  await field(page, 'x').fill('25');
  db.failRead = true;
  await save(page).click();
  await expect(message(page)).toContainText('保存しました');
  await expect(page.locator('#results-section')).toContainText('read failed');
  db.failRead = false;
  await page.click('#btn-refresh-results');
  await expect(total(page)).toContainText('25');
});

test('a stale result immediately after a write does not roll back the saved score', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [vote('x', 3)];
  await page.goto(personal);
  await expect(field(page, 'x')).toHaveValue('3');
  db.stale = structuredClone(db.votes);
  await field(page, 'x').fill('89');
  await save(page).click();
  await expect(save(page)).toBeEnabled();
  await expect(field(page, 'x')).toHaveValue('89');
  await expect(total(page)).toContainText('89');
});

test('a removed registration disables scoring on refresh', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(personal);
  await expect(save(page)).toBeEnabled();
  db.participants = [];
  await page.click('#btn-refresh-results');
  await expect(save(page)).toBeDisabled();
  expect(db.writes).toEqual([]);
});

test('shared links hide the event id field and reject duplicate names', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(shared);
  await expect(page.locator('#btn-join')).toBeEnabled();
  expect(await page.locator('#join-event-id').isVisible()).toBe(false);
  await page.fill('#join-name', ' Alice ');
  await page.click('#btn-join');
  await expect(page.locator('#join-result')).toContainText('同じ名前');
  expect(db.participants).toHaveLength(1);
});

test('event creation shares an anonymous URL and skips empty entries', async ({ context, page }) => {
  const db = await setup(context);
  db.candidates = [];
  await page.goto('http://localhost/');
  await page.fill('#create-title', '  Test  ');
  await page.fill('#create-entries', '  A  \n\n B');
  await page.click('#btn-create');
  await expect(page.locator('#create-result a')).toHaveAttribute('href', shared);
  await expect(total(page).locator('tbody tr')).toHaveCount(2);
  await expect(save(page)).toBeDisabled();
});

test('legacy name-only link resumes with the latest duplicate vote', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [{ ...vote('x', 9), updatedAt: '2025-01-02T00:00:00Z' },
    { ...vote('x', 3), id: 'old', updatedAt: '2025-01-01T00:00:00Z' }];
  await page.goto(personal);
  await expect(field(page, 'x')).toHaveValue('9');
  await page.goto('http://localhost/?event_id=e#name=Alice');
  await expect(page).toHaveURL(personal);
  await expect(field(page, 'x')).toHaveValue('9');
  expect(db.participants).toHaveLength(1);
});

test('a stale participant index cannot create the same new name twice', async ({ context, page }) => {
  const db = await setup(context);
  await page.goto(shared);
  await page.fill('#join-name', 'Bob');
  await page.click('#btn-join');
  await expect(save(page)).toBeEnabled();
  db.hideParticipants = true;
  const other = await context.newPage();
  await other.goto(shared);
  await other.fill('#join-name', 'Bob');
  await other.click('#btn-join');
  await expect(other.locator('#btn-join')).toBeEnabled();
  expect(db.participants).toHaveLength(2);
  await expect(other).toHaveURL(shared);
});

test('equivalent timestamp formats and unrelated events cannot skew the latest score', async ({ context, page }) => {
  const db = await setup(context);
  db.votes = [
    { ...vote('x', 8), updatedAt: '2025-01-01T00:00:00Z' },
    { ...vote('x', 9), id: 'new', updatedAt: '2025-01-01T00:00:00.100Z' },
    { ...vote('x', 11), eventId: 'other', updatedAt: '2025-01-02T00:00:00Z' },
  ];
  await page.goto(personal);
  await expect(field(page, 'x')).toHaveValue('9', { timeout: 2000 });
  await expect(total(page).locator('tbody tr').first().locator('td')).toHaveText(['1', 'x', '9']);
});
