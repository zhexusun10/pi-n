import assert from 'node:assert/strict';

export function requireRunStore(db) {
  const { application_id, user_version } = db.prepare(
    'SELECT application_id, user_version FROM pragma_application_id, pragma_user_version',
  ).get();
  assert.equal(application_id, Buffer.from('PINR').readInt32BE(), 'Not a Piⁿ Run database');
  assert.equal(user_version, 1, 'Unsupported Piⁿ Run database format');
}
