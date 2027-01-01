import { indexedDatabase } from './indexeddb.js';
import { selectRepository } from './session.ts';

export const localDatabase = selectRepository({ kind: 'local' }, indexedDatabase);

let current = { kind: 'local' };
let activeRepo = localDatabase;

export function currentSession() {
  return current;
}

export function activeRepository() {
  return activeRepo;
}

export function setActiveRepository(session, accountFactory) {
  const nextRepo = selectRepository(session, localDatabase, accountFactory);
  current = session.kind === 'account' ? { kind: 'account', userId: session.userId } : { kind: 'local' };
  activeRepo = nextRepo;
  return activeRepo;
}
