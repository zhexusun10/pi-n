// Model the instance advertised by the real backend, including first writes
// that overlap a pending catalog request. Keep every business POST observable.
export const instance = '11111111-1111-4111-8111-111111111111';
export const fixtureBackend = (respond: typeof fetch): typeof fetch => async (url, init) => {
  if (url === '/api/operation_epoch') return Response.json({ result: null }, { headers: { 'x-pi-n-instance': instance } });
  const response = await respond(url, init);
  response.headers.set('x-pi-n-instance', instance);
  return response;
};
