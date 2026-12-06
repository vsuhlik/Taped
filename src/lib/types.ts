export type AppRole = 'husband' | 'wife';

export type WifeStatus = 'not_ready' | 'interested_later' | 'ready_now';

export type Profile = {
	id: string;
	role: AppRole;
	display_name: string;
	quiet_hours_start: string | null;
	quiet_hours_end: string | null;
	quiet_hours_tz: string | null;
	created_at: string;
	updated_at: string;
};

export type SharedStatus = {
	id: number;
	husband_is_taped: boolean;
	tape_estimated_off: string | null;
	taped_at: string | null;
	planned_tape_on_time: string | null;
	wife_status: WifeStatus;
	wife_status_updated_at: string;
	wife_status_expires_at: string | null;
	wife_status_reset_reason: 'manual' | 'expired' | null;
	last_updated: string;
};
