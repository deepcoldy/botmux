interface RestoreFlight {
  meetingId: string;
  transportRevision: string;
}

const flights = new WeakMap<object, RestoreFlight>();

export function invalidateVcMeetingRestoreCatchUpFlight(session: object): void {
  flights.delete(session);
}

/** Run at most one current generation per session/meeting/transport. Every
 * completion side effect, including failure notices and finally scheduling,
 * must still own the generation token. Stale outcomes are simply discarded. */
export function scheduleVcMeetingRestoreCatchUpFlight<Result>(
  session: object,
  input: {
    meetingId: string;
    transportRevision: string;
    isCurrent: () => boolean;
    fetch: () => Promise<Result>;
    apply: (result: Result) => boolean;
    complete: (ready: boolean) => void;
    fail: (error: unknown) => void;
    schedule: () => void;
  },
): false {
  const existing = flights.get(session);
  if (existing?.meetingId === input.meetingId && existing.transportRevision === input.transportRevision) return false;
  const flight: RestoreFlight = { meetingId: input.meetingId, transportRevision: input.transportRevision };
  flights.set(session, flight);
  const current = () => flights.get(session) === flight && input.isCurrent();
  void (async () => {
    try {
      const result = await input.fetch();
      if (!current()) return;
      const ready = input.apply(result);
      if (!current()) return;
      input.complete(ready);
    } catch (error) {
      if (current()) input.fail(error);
    } finally {
      const schedule = current();
      if (flights.get(session) === flight) flights.delete(session);
      if (schedule) input.schedule();
    }
  })();
  return false;
}
