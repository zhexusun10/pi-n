// One in-memory ordering for transport dispatch, connection replacement and
// local publication. Independent of wall time, server cursors and port reuse.
let order = 0;
export function nextObservation() { return ++order; }
export function currentObservationOrder() { return order; }

// A bootstrap retry or a confirmed receipt's named read can run on a new
// connection. Carry the actual read start, never the reply's arrival time.
// This evidence is local to the decoded object, not part of the wire format.
const reads = new WeakMap<object, number>();

export function recordProjectionRead(projection: object, start: number | undefined) {
  if (start !== undefined) reads.set(projection, start);
}

export function projectionReadStart(projection: object) {
  return reads.get(projection);
}
