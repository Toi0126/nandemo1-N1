import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('synthesizes guest voting and event subscriptions without circular stack references', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'n1-synth-'));
  process.env.CDK_OUTDIR = dir;
  process.env.CDK_DEFAULT_ACCOUNT = '000000000000';
  process.env.CDK_DEFAULT_REGION = 'ap-northeast-1';
  process.env.CDK_CONTEXT_JSON = JSON.stringify({
    'amplify-backend-name': 'test',
    'amplify-backend-namespace': 'local',
    'amplify-backend-type': 'sandbox',
  });
  const { backend } = await import('../amplify/backend.ts');
  const assembly = backend.stack.node.root.synth();
  const files = readdirSync(dir);
  const read = name => readFileSync(join(dir, name), 'utf8');
  const schema = read(files.find(name => name.endsWith('.graphql')));
  assert.match(schema, /onCandidateUpdated\(eventId: ID!\).*@aws_subscribe.*upsertVote.*@aws_iam/);
  assert.match(schema, /upsertVote\(.*participantId: ID.*voterId: String.*voteId: ID.*@aws_iam/);
  assert.doesNotMatch(schema, /(?:create|update|delete)Vote\(/);

  const policy = files.filter(name => name.endsWith('.template.json')).map(read).join('\n');
  assert.match(policy, /\/types\/Subscription\/fields\/onCandidateUpdated/);
  const { Resources } = assembly.stacks[0].template;
  const auth = Object.keys(Resources).find(k => k.startsWith('auth'));
  const data = Object.keys(Resources).find(k => k.startsWith('data'));
  assert.ok(auth && data);
  assert.ok(!JSON.stringify(Resources[auth]).includes(data), 'auth stack must not depend on data');
});
