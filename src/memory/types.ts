export const MemoryProvider = {
  Local: 'local',
  ClaudeMem: 'claude-mem',
} as const;

export type MemoryProvider = (typeof MemoryProvider)[keyof typeof MemoryProvider];
export type MemoryId = number | string;

const LOCAL_MEMORY_ID = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isLocalMemoryId(id: unknown): id is string {
  return typeof id === 'string' && LOCAL_MEMORY_ID.test(id);
}

/** Older task files may contain external numeric IDs as strings. */
export function isMemoryId(id: unknown): id is MemoryId {
  if (isLocalMemoryId(id)) return true;
  const numeric = typeof id === 'number' ? id : typeof id === 'string' && /^[1-9]\d*$/.test(id) ? Number(id) : NaN;
  return Number.isSafeInteger(numeric) && numeric > 0;
}
