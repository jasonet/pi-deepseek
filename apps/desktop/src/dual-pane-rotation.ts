export interface DualPaneCandidateSession {
  readonly id: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  readonly backendId?: string;
  readonly companionSessionId?: string;
}

/** A pair fits exactly two active, usable sessions in the same workspace. */
export function computeDualPanePartner<T extends DualPaneCandidateSession>(
  selectedSession: T | undefined,
  sessions: readonly T[],
  options?: { readonly fxAvailable?: boolean },
): T | undefined {
  const active = sessions.filter((session) => !session.archivedAt &&
    (options?.fxAvailable || session.backendId !== "fx"));
  if (active.length !== 2 || !active.some((session) => session.id === selectedSession?.id)) return undefined;
  return active.find((session) => session.id !== selectedSession?.id);
}
