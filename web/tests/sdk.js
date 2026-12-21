export const Amplify = { configure() {} };
export const fetchAuthSession = async () => ({ identityId: 'guest' });
const operation = name => args => window.api(name, args);
export function generateClient() {
  return {
    models: {
      Event: { get: operation('event') },
      Candidate: { listCandidatesByEvent: operation('candidates') },
      Participant: { listParticipantsByEvent: operation('participants'), create: operation('join') },
      Vote: {
        listVotesByEvent: operation('votes'), listVotesByEventAndVoter: operation('votes'),
        create: operation('create'), update: operation('update'),
      },
    },
    graphql({ query, variables }) {
      if (query.includes('upsertVote')) return window.api('upsertVote', variables);
      return {
        subscribe({ next }) {
          window.notify = candidate => {
            if (candidate.eventId === variables.eventId) next({ data: { onCandidateUpdated: candidate } });
          };
          return { unsubscribe() { delete window.notify; } };
        },
      };
    },
  };
}
