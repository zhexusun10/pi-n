import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

export const RUN_SCHEMA_ID = readFileSync(new URL('../../store-schema.lock', import.meta.url), 'utf8').trim();
assert.match(RUN_SCHEMA_ID, /^[0-9a-f]{64}$/);

export function requireRunStore(db) {
  const { application_id, user_version } = db.prepare(
    'SELECT application_id, user_version FROM pragma_application_id, pragma_user_version',
  ).get();
  assert.equal(application_id, Buffer.from('PINR').readInt32BE(), 'Not a Piⁿ Run database');
  assert.equal(user_version, 1, 'Unsupported Piⁿ Run database format');
  const header = db.prepare('SELECT * FROM transcript_format WHERE id=1').get();
  assert.equal(header?.schema_id, RUN_SCHEMA_ID, 'Unsupported Piⁿ Run database schema');
  assert.equal(header?.version, 1, 'Unsupported Piⁿ transcript format');
}
