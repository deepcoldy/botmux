import type { VcMeetingPushContext, VcMeetingPushEventKind, VcMeetingRef } from './types.js';

export const VC_BOT_MEETING_INVITED_EVENT = 'vc.bot.meeting_invited_v1';
export const VC_BOT_MEETING_ACTIVITY_EVENT = 'vc.bot.meeting_activity_v1';
export const VC_BOT_MEETING_ENDED_EVENT = 'vc.bot.meeting_ended_v1';
export const VC_PARTICIPANT_MEETING_JOINED_EVENT = 'vc.meeting.participant_meeting_joined_v1';

export type VcMeetingPushEventType =
  | typeof VC_BOT_MEETING_INVITED_EVENT
  | typeof VC_BOT_MEETING_ACTIVITY_EVENT
  | typeof VC_BOT_MEETING_ENDED_EVENT
  | typeof VC_PARTICIPANT_MEETING_JOINED_EVENT;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function getPath(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const part of path.split('.')) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function isOpenId(value: unknown): value is string {
  return typeof value === 'string' && /^ou_[A-Za-z0-9_-]+$/.test(value.trim());
}

function actorOpenId(value: unknown): string | undefined {
  if (typeof value === 'string') return isOpenId(value) ? value.trim() : undefined;
  if (!isRecord(value)) return undefined;
  const direct = getPath(value, 'open_id') ?? getPath(value, 'openId');
  if (isOpenId(direct)) return direct.trim();
  const nested = getPath(value, 'id.open_id') ?? getPath(value, 'id.openId');
  return isOpenId(nested) ? nested.trim() : undefined;
}

function parseTimeMs(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      return v < 10_000_000_000 ? Math.floor(v * 1000) : Math.floor(v);
    }
    if (typeof v === 'string' && v.trim()) {
      const s = v.trim();
      if (/^\d+$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n)) return n < 10_000_000_000 ? Math.floor(n * 1000) : Math.floor(n);
      }
      const parsed = Date.parse(s);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function eventBody(data: unknown): unknown {
  return getPath(data, 'event') ?? getPath(data, 'data.event') ?? data;
}

function firstActivityMeeting(data: unknown): unknown {
  const candidates = [
    getPath(data, 'event.meeting_actitivty_items'),
    getPath(data, 'event.meeting_activity_items'),
    getPath(data, 'data.event.meeting_actitivty_items'),
    getPath(data, 'data.event.meeting_activity_items'),
    getPath(data, 'meeting_actitivty_items'),
    getPath(data, 'meeting_activity_items'),
  ];
  for (const c of candidates) {
    if (!Array.isArray(c)) continue;
    for (const item of c) {
      const meeting = getPath(item, 'meeting');
      if (isRecord(meeting)) return meeting;
    }
  }
  return undefined;
}

function meetingRefFromPush(data: unknown): VcMeetingRef {
  const body = eventBody(data);
  const meeting = getPath(body, 'meeting') ?? getPath(data, 'meeting') ?? firstActivityMeeting(data) ?? body;
  const id = firstString(
    getPath(meeting, 'id'),
    getPath(meeting, 'meeting_id'),
    getPath(body, 'meeting_id'),
    getPath(data, 'meeting_id'),
    getPath(data, 'event.meeting_id'),
    getPath(data, 'data.event.meeting_id'),
  );
  const hostOpenId = actorOpenId(getPath(meeting, 'host_user'))
    ?? actorOpenId(getPath(meeting, 'hostUser'))
    ?? actorOpenId(getPath(meeting, 'host'))
    ?? actorOpenId(getPath(meeting, 'host_open_id'))
    ?? actorOpenId(getPath(meeting, 'hostOpenId'))
    ?? actorOpenId(getPath(meeting, 'host_user_id'))
    ?? actorOpenId(getPath(meeting, 'hostUserId'));
  const hostName = firstString(
    getPath(meeting, 'host_user.user_name'),
    getPath(meeting, 'host_user.userName'),
    getPath(meeting, 'host_user.name'),
    getPath(meeting, 'hostUser.userName'),
    getPath(meeting, 'hostUser.name'),
    getPath(meeting, 'host.name'),
  );
  return {
    id: id ?? '',
    ...(firstString(getPath(meeting, 'meeting_no'), getPath(meeting, 'meetingNo'), getPath(body, 'meeting_no')) ? {
      meetingNo: firstString(getPath(meeting, 'meeting_no'), getPath(meeting, 'meetingNo'), getPath(body, 'meeting_no')),
    } : {}),
    ...(firstString(getPath(meeting, 'topic'), getPath(meeting, 'title'), getPath(meeting, 'meeting_title')) ? {
      topic: firstString(getPath(meeting, 'topic'), getPath(meeting, 'title'), getPath(meeting, 'meeting_title')),
    } : {}),
    ...(parseTimeMs(getPath(meeting, 'start_time'), getPath(meeting, 'startTime'), getPath(meeting, 'start_time_ms')) !== undefined ? {
      startTimeMs: parseTimeMs(getPath(meeting, 'start_time'), getPath(meeting, 'startTime'), getPath(meeting, 'start_time_ms')),
    } : {}),
    ...(hostOpenId ? { hostOpenId } : {}),
    ...(hostName ? { hostName } : {}),
  };
}

function eventIdFromPush(data: unknown): string | undefined {
  return firstString(
    getPath(data, 'header.event_id'),
    getPath(data, 'event_id'),
    getPath(data, 'uuid'),
    getPath(data, 'event.event_id'),
    getPath(data, 'data.event.event_id'),
  );
}

function occurredAtFromPush(data: unknown): number | undefined {
  const body = eventBody(data);
  return parseTimeMs(
    getPath(data, 'header.create_time'),
    getPath(data, 'header.event_time'),
    getPath(body, 'event_time'),
    getPath(body, 'timestamp'),
    getPath(body, 'time'),
    getPath(body, 'create_time'),
  );
}

export function parseVcMeetingPushEvent(input: {
  data: unknown;
  larkAppId: string;
  kind: VcMeetingPushEventKind;
  eventType: VcMeetingPushEventType;
}): VcMeetingPushContext {
  const body = eventBody(input.data);
  const inviterId = getPath(body, 'inviter.id');
  // Native VC actors also carry the app-scoped ID in an ID object. Do not use
  // user_id/union_id (or a host/name fallback) as an open_id for authority.
  const inviterOpenId = isRecord(inviterId) ? inviterId.open_id : inviterId;
  const isInvitation = input.kind === 'meeting_invited' && input.eventType === VC_BOT_MEETING_INVITED_EVENT;
  // Envelope creation time cannot prove when the invitation happened (e.g. delayed delivery).
  const inviteTime = getPath(body, 'invite_time');
  const invitedAt = parseTimeMs(inviteTime);
  const invitationDiagnostics: VcMeetingPushContext['invitationDiagnostics'] = isInvitation ? {
    inviterStatus: !isRecord(getPath(body, 'inviter')) ? 'missing_inviter'
      : getPath(body, 'inviter.user_type') !== 1 ? 'invalid_user_type'
      : inviterOpenId === undefined || inviterOpenId === null || inviterOpenId === '' ? 'missing_open_id'
      : typeof inviterOpenId !== 'string' || !/^ou_[A-Za-z0-9]+$/.test(inviterOpenId) ? 'invalid_open_id'
      : 'resolved',
    inviterIdShape: inviterId === undefined || inviterId === null ? 'missing'
      : typeof inviterId === 'string' ? 'string' : isRecord(inviterId) ? 'object' : 'other',
    inviteTimeStatus: inviteTime === undefined || inviteTime === null || inviteTime === '' ? 'missing'
      : invitedAt === undefined ? 'invalid' : 'valid',
  } : undefined;
  const inviter = invitationDiagnostics?.inviterStatus === 'resolved' && typeof inviterOpenId === 'string'
    ? { openId: inviterOpenId, ...(invitedAt !== undefined ? { invitedAt } : {}) } : undefined;
  return {
    ...(inviter ? { inviter } : {}),
    ...(invitationDiagnostics ? { invitationDiagnostics } : {}),
    larkAppId: input.larkAppId,
    kind: input.kind,
    eventType: input.eventType,
    ...(eventIdFromPush(input.data) ? { eventId: eventIdFromPush(input.data) } : {}),
    meeting: meetingRefFromPush(input.data),
    ...(occurredAtFromPush(input.data) !== undefined ? { occurredAtMs: occurredAtFromPush(input.data) } : {}),
    raw: input.data,
  };
}
