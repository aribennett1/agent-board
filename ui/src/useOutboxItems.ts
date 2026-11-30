import { useSyncExternalStore } from "react";
import { getSharedSnapshot, subscribeShared, type OutboxItem } from "./outbox";

/** All outbox items in click order, live. */
export function useOutboxItems(): readonly OutboxItem[] {
  return useSyncExternalStore(subscribeShared, getSharedSnapshot, getSharedSnapshot);
}
