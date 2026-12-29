// Neither provider's raw error body belongs in the adapter response.
export async function usageResponse(response, provider, snapshot) {
  if (response.ok) {
    const data = await response.json();
    return { ...snapshot(data), email: data.email };
  }
  await response.body?.cancel();
  // Retry-After also applies to temporary outages (notably HTTP 503).
  // Let the shared host cache enforce the same deadline for every window.
  const retry = response.headers.get("retry-after")?.trim() ?? "";
  const seconds = /^\d+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000);
  if (Number.isSafeInteger(seconds * 1000)) return { retryAfterSeconds: Math.max(30, seconds) };
  if (response.status === 429) return { retryAfterSeconds: 300 };
  throw new Error(`${provider} usage unavailable`);
}
