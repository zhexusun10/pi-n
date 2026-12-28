import { useSyncExternalStore } from "react";
import { connectionApi } from "../services/backend/connection";

const getLifetime = () => connectionApi.lifetime;

export function useBackendLifetime(): AbortSignal {
  return useSyncExternalStore(connectionApi.subscribeLifetime, getLifetime, getLifetime);
}
