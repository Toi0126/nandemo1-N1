import { Policy, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { defineBackend } from '@aws-amplify/backend';

import { auth } from './auth/resource';
import { data } from './data/resource';
import { upsertVote } from './functions/upsert-vote/resource';

export const backend = defineBackend({
  auth,
  data,
  upsertVote,
});

// Guest access (unauthenticated role) is enabled by default in Amplify Gen 2.
// This app intentionally relies on guest IAM (Identity Pool) for MVP.

// The subscription uses AppSync's eventId argument filter without a custom resolver.
// Amplify generates no guest field grant for a subscription without a handler.
// Keep the policy in the data stack so auth does not depend on data.
const api = backend.data.resources.graphqlApi;
new Policy(api, 'GuestCandidateSubscription', {
  roles: [backend.auth.resources.unauthenticatedUserIamRole],
  statements: [new PolicyStatement({
    actions: ['appsync:GraphQL'],
    resources: [api.arn + '/types/Subscription/fields/onCandidateUpdated'],
  })],
});

// Wire function <-> data tables for atomic vote upsert + totalScore aggregation.
const voteTable = backend.data.resources.tables['Vote'];
const participantTable = backend.data.resources.tables['Participant'];
const candidateTable = backend.data.resources.tables['Candidate'];

backend.upsertVote.addEnvironment('PARTICIPANT_TABLE_NAME', participantTable.tableName);
backend.upsertVote.addEnvironment('VOTE_TABLE_NAME', voteTable.tableName);
backend.upsertVote.addEnvironment('CANDIDATE_TABLE_NAME', candidateTable.tableName);

participantTable.grantReadData(backend.upsertVote.resources.lambda);
participantTable.grant(backend.upsertVote.resources.lambda, 'dynamodb:ConditionCheckItem');
voteTable.grantReadWriteData(backend.upsertVote.resources.lambda);
candidateTable.grantReadWriteData(backend.upsertVote.resources.lambda);
