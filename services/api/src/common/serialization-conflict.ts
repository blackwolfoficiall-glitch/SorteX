export function isSerializationConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as {
    code?: string;
    meta?: { code?: string };
    cause?: { code?: string };
  };
  return (
    e.code === 'P2034' ||
    e.code === '40001' ||
    (e.code === 'P2010' &&
      (e.meta?.code === '40001' || e.cause?.code === '40001'))
  );
}

export function serializationBackoff(attempt: number): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(
      resolve,
      Math.min(60, 5 * 2 ** attempt) + Math.floor(Math.random() * 8),
    ),
  );
}
