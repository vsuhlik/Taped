import { supabase } from '$lib/supabase';
import type { Profile, SharedStatus, WifeStatus } from '$lib/types';

export const SHARED_STATUS_ID = 1;
const statusColumns =
	'id, husband_is_taped, tape_estimated_off, taped_at, planned_tape_on_time, wife_status, wife_status_updated_at, wife_status_expires_at, wife_status_reset_reason, last_updated';

export async function getProfile(userId: string) {
	const { data, error } = await supabase
		.from('profiles')
		.select('id, role, display_name, quiet_hours_start, quiet_hours_end, quiet_hours_tz, created_at, updated_at')
		.eq('id', userId)
		.single<Profile>();

	if (error) {
		throw error;
	}

	return data;
}

export async function getSharedStatus() {
	const { data, error } = await supabase
		.from('shared_status')
		.select(statusColumns)
		.eq('id', SHARED_STATUS_ID)
		.single<SharedStatus>();

	if (error) {
		throw error;
	}

	return data;
}

export async function setHusbandTapeStatus(husbandIsTaped: boolean) {
	const { data, error } = await supabase
		.from('shared_status')
		.update({ husband_is_taped: husbandIsTaped })
		.eq('id', SHARED_STATUS_ID)
		.select(statusColumns)
		.single<SharedStatus>();

	if (error) {
		throw error;
	}
	return data;
}

export async function setEstimatedOffTime(estimatedOff: string | null, session: SharedStatus) {
	const { data, error } = await supabase
		.from('shared_status')
		.update({ tape_estimated_off: estimatedOff })
		.eq('id', SHARED_STATUS_ID)
		.eq('husband_is_taped', true)
		.eq(session.taped_at ? 'taped_at' : 'last_updated', session.taped_at ?? session.last_updated)
		.select(statusColumns)
		.maybeSingle<SharedStatus>();

	if (error) {
		throw error;
	}
	return data;
}

export async function setPlannedTapeOnTime(plannedTapeOn: string | null) {
	const { data, error } = await supabase
		.from('shared_status')
		.update({
			planned_tape_on_time: plannedTapeOn,
			planned_tape_on_tz: plannedTapeOn ? Intl.DateTimeFormat().resolvedOptions().timeZone : null
		})
		.eq('id', SHARED_STATUS_ID)
		.eq('husband_is_taped', false)
		.select(statusColumns)
		.maybeSingle<SharedStatus>();

	if (error) {
		throw error;
	}
	return data;
}

export async function setWifeStatus(wifeStatus: WifeStatus) {
	const { data, error } = await supabase
		.rpc('set_wife_readiness', { next_status: wifeStatus })
		.select(statusColumns)
		.single<SharedStatus>();

	if (error) {
		throw error;
	}
	return data;
}

export async function clearWifeStatus(signalUpdatedAt: string) {
	const { data, error } = await supabase
		.from('shared_status')
		.update({ wife_status: 'not_ready', wife_status_reset_reason: 'manual' })
		.eq('id', SHARED_STATUS_ID)
		.eq('wife_status_updated_at', signalUpdatedAt)
		.in('wife_status', ['ready_now', 'interested_later'])
		.select(statusColumns)
		.maybeSingle<SharedStatus>();

	if (error) {
		throw error;
	}
	return data;
}

export function subscribeToSharedStatus(onStatus: (status: SharedStatus) => void, onConnected: () => void) {
	const channelName = `shared-status-updates-${Date.now()}-${Math.random().toString(36).slice(2)}`;

	const channel = supabase
		.channel(channelName)
		.on<SharedStatus>(
			'postgres_changes',
			{
				event: 'UPDATE',
				schema: 'public',
				table: 'shared_status',
				filter: `id=eq.${SHARED_STATUS_ID}`
			},
			(payload) => {
				const status = payload.new;
				onStatus({
					...status,
					last_updated: normalizeTimestamp(status.last_updated),
					taped_at: status.taped_at && normalizeTimestamp(status.taped_at),
					tape_estimated_off: status.tape_estimated_off && normalizeTimestamp(status.tape_estimated_off),
					planned_tape_on_time: status.planned_tape_on_time && normalizeTimestamp(status.planned_tape_on_time),
					wife_status_updated_at: normalizeTimestamp(status.wife_status_updated_at),
					wife_status_expires_at: status.wife_status_expires_at && normalizeTimestamp(status.wife_status_expires_at)
				});
			}
		)
		.subscribe((state, error) => {
			if (error) {
				console.error('Realtime subscription error:', error);
			}

			if (state === 'SUBSCRIBED') {
				onConnected();
			}
		});

	return () => {
		void supabase.removeChannel(channel);
	};
}

function normalizeTimestamp(value: string) {
	// Realtime can send Postgres's space and short UTC offset. Safari needs an ISO timestamp.
	return value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
}

export async function setQuietHours(
	userId: string,
	start: string | null,
	end: string | null,
	tz: string | null
) {
	const { error } = await supabase
		.from('profiles')
		.update({
			quiet_hours_start: start,
			quiet_hours_end: end,
			quiet_hours_tz: tz
		})
		.eq('id', userId)
		.select('id')
		.single();

	if (error) {
		throw error;
	}
}
