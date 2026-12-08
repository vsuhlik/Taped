export type Role = 'husband' | 'wife'

const readinessLabels = {
  not_ready: 'Not tonight',
  interested_later: 'Maybe later',
  ready_now: 'Ready now',
}

type StatusRecord = {
  husband_is_taped: boolean
  tape_estimated_off: string | null
  planned_tape_on_time?: string | null
  planned_tape_on_tz?: string | null
  wife_status: keyof typeof readinessLabels
  wife_status_updated_at?: string | null
  wife_status_reset_reason?: 'manual' | 'expired' | null
}

type Notification = { notifyRole: Role; title: string; body: string }

export function notificationForUpdate(old: StatusRecord, next: StatusRecord, now: Date): Notification | null {
  if (old.husband_is_taped !== next.husband_is_taped) {
    return { notifyRole: 'wife', title: 'Husband Tape Status', body: next.husband_is_taped ? 'Now Taped' : 'Tape Off' }
  }
  if (old.tape_estimated_off !== next.tape_estimated_off) {
    return { notifyRole: 'wife', title: 'Off-Time Updated', body: next.tape_estimated_off ? 'A new time is set.' : 'Off-time cleared.' }
  }
  if (!next.husband_is_taped && next.planned_tape_on_time &&
      next.planned_tape_on_time !== old.planned_tape_on_time && Date.parse(next.planned_tape_on_time) > now.getTime()) {
    const when = new Intl.DateTimeFormat('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      hour12: true, timeZoneName: 'short', timeZone: next.planned_tape_on_tz || 'UTC',
    }).format(new Date(next.planned_tape_on_time))
    return {
      notifyRole: 'wife',
      title: 'Tape-on scheduled',
      body: `Matt plans to tape up ${when}. Tap to update your status.`,
    }
  }
  if (!next.wife_status_reset_reason && (old.wife_status !== next.wife_status ||
      old.wife_status_updated_at !== next.wife_status_updated_at || old.wife_status_reset_reason)) {
    return { notifyRole: 'husband', title: 'Wife Availability', body: readinessLabels[next.wife_status] }
  }
  return null
}

export function isInQuietHours(start: string | null, end: string | null, timeZone: string | null, now: Date) {
  if (!start || !end || !timeZone) return false

  try {
    const localTime = new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
    }).format(now)
    const from = start.slice(0, 5)
    const to = end.slice(0, 5)
    return from <= to ? localTime >= from && localTime < to : localTime >= from || localTime < to
  } catch {
    return false
  }
}
