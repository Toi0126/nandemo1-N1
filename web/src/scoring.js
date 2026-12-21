function timestamp(row) {
  const updated = Date.parse(row.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(row.createdAt);
  return Number.isFinite(created) ? created : -Infinity;
}

// Keep one row per logical key, even when older clients used random record IDs.
function keepLatest(rows, key, row) {
  if (!key) return;
  const previous = rows.get(key);
  const time = timestamp(row);
  const previousTime = previous ? timestamp(previous) : -Infinity;
  if (!previous || time > previousTime || (time === previousTime && row.id > previous.id)) {
    rows.set(key, row);
  }
}

export function registrations(participants) {
  const byVoter = new Map();
  for (const p of participants) keepLatest(byVoter, p.voterId, p);
  for (const [id, participant] of byVoter) {
    if (!participant.displayName?.trim()) byVoter.delete(id);
  }
  return byVoter;
}

export function aggregate(candidates, participants, votes) {
  const totals = new Map(candidates.map(c => [c.id, 0]));
  const groups = new Map();
  for (const participant of registrations(participants).values()) {
    groups.set(participant.voterId, { participant, votes: new Map(), scores: new Map() });
  }
  for (const vote of votes) {
    const group = groups.get(vote.voterId);
    if (group && totals.has(vote.candidateId)) keepLatest(group.votes, vote.candidateId, vote);
  }

  for (const group of groups.values()) {
    for (const [id, vote] of group.votes) {
      const score = Number(vote.score ?? 0);
      group.scores.set(id, score);
      totals.set(id, totals.get(id) + score);
    }
  }
  return { totals, groups };
}

export function rankingRows(candidates, scores) {
  const rows = candidates.map(({ id, name }) => ({ id, name, score: scores.get(id) ?? 0 }));
  rows.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  let rank = 0;
  return rows.map(({ name, score }, index) => {
    if (!index || score !== rows[index - 1].score) rank = index + 1;
    return [rank, name, score];
  });
}
