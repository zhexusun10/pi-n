// Neither provider's raw error body belongs in the adapter response.
export async function usageResponse(response, provider, snapshot) {
  if (response.ok) return snapshot(await response.json());
  await response.body?.cancel();
  if (response.status !== 429) throw new Error(`${provider} usage unavailable`);

  const retry = response.headers.get("retry-after") ?? "";
  const seconds = /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - Date.now()) / 1000;
  return { retryAfterSeconds: Number.isFinite(seconds) ? Math.max(30, Math.ceil(seconds)) : 300 };
}
