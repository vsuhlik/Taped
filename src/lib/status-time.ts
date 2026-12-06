import type { SharedStatus } from './types';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export function statusRevision(value: string) {
	// Keep Postgres's sub-millisecond precision when sorting concurrent responses.
	const fraction = value.match(/\.\d{3}(\d{1,3})/)?.[1];
	return Date.parse(value) * 1_000 + Number(fraction?.padEnd(3, '0') ?? 0);
}

export function getTapeProgress(status: SharedStatus | null, now: number) {
	if (!status?.husband_is_taped || !status.tape_estimated_off) return null;

	const started = Date.parse(status.taped_at ?? status.last_updated);
	const ends = Date.parse(status.tape_estimated_off);
	if (!Number.isFinite(started) || !Number.isFinite(ends)) return null;

	const elapsed = Math.max(0, now - started);
	const overdue = now >= ends;
	const percent = overdue ? 100 : ends > started ? (elapsed / (ends - started)) * 100 : 0;

	return {
		percent,
		label: overdue
			? 'Past estimated off-time'
			: `${formatDuration(elapsed)} elapsed · ${formatDuration(ends - now)} left`
	};
}

export function formatDuration(milliseconds: number) {
	const days = Math.floor(milliseconds / day);
	const hours = Math.floor((milliseconds % day) / hour);
	const minutes = Math.floor((milliseconds % hour) / minute);
	if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
	if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
	return minutes ? `${minutes}m` : milliseconds > 0 ? '<1m' : '0m';
}

export function formatDateTime(value: string | null, includeDate = false) {
	if (!value) return 'Not set';

	const date = new Date(value);
	const day = new Intl.DateTimeFormat('en-US', {
		weekday: 'short',
		...(includeDate && { month: 'short', day: 'numeric' })
	}).format(date);
	const time = new Intl.DateTimeFormat('en-US', {
		hour: 'numeric',
		minute: '2-digit',
		hour12: true
	}).format(date);
	return `${day} ${time}`;
}

export function formatLastUpdated(value: string, now: number) {
	const elapsed = now - Date.parse(value);
	if (elapsed < minute) return 'Updated just now';
	if (elapsed < hour) return `Updated ${Math.floor(elapsed / minute)} min ago`;
	if (elapsed < day) return `Updated ${Math.floor(elapsed / hour)}h ago`;
	if (elapsed < 7 * day) {
		const days = Math.floor(elapsed / day);
		return `Updated ${days} ${days === 1 ? 'day' : 'days'} ago`;
	}

	return `Updated ${new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(value))}`;
}
