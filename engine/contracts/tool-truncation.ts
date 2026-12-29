// A tool owns one immutable boolean. Other metadata, including a copy of
// the raw preview, belongs to the reviewed body and must not be restored.
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function toolTruncation(details: unknown): boolean | undefined {
  const limit = record(details) ? details.truncation : undefined;
  return record(limit) && typeof limit.truncated === 'boolean' ? limit.truncated : undefined;
}

export function withToolTruncation(details: unknown, flag: boolean | undefined): unknown {
  if (toolTruncation(details) === flag) return details;
  const { truncation, ...rest } = record(details) ? details : {};
  const { truncated: _discard, ...fields } = record(truncation) ? truncation : {};
  if (flag !== undefined) fields.truncated = flag;
  if (Object.keys(fields).length) rest.truncation = fields;
  return rest;
}
