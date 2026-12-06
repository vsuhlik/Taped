<script lang="ts">
	import { onMount } from 'svelte';
	import type { Session } from '@supabase/supabase-js';
	import {
		getCurrentPushSubscription,
		registerServiceWorker,
		subscribeToPush,
		unsubscribeFromPush
	} from '$lib/push';
	import { isSupabaseConfigured, supabase } from '$lib/supabase';
	import {
		clearWifeStatus,
		getProfile,
		getSharedStatus,
		setEstimatedOffTime,
		setHusbandTapeStatus,
		setPlannedTapeOnTime,
		setQuietHours,
		setWifeStatus as saveWifeStatus,
		subscribeToSharedStatus
	} from '$lib/status';
	import { formatDateTime, formatDuration, formatLastUpdated, getTapeProgress, statusRevision } from '$lib/status-time';
	import type { Profile, SharedStatus, WifeStatus } from '$lib/types';

	const wifeStatuses = {
		not_ready: {
			label: 'Not tonight',
			shortLabel: 'Not tonight',
			cardClass: 'border-[#ebe1d5] bg-[#f5efe7] text-[#6b5a4b]',
			buttonClass: 'border-[#ebe1d5] bg-[#f5efe7] text-[#6b5a4b]'
		},
		interested_later: {
			label: 'Maybe later',
			shortLabel: 'Maybe later',
			cardClass: 'border-[#e5c58a] bg-[#fbf1dc] text-[#8a6519]',
			buttonClass: 'border-[#e5c58a] bg-[#fbf1dc] text-[#8a6519]'
		},
		ready_now: {
			label: 'Ready now',
			shortLabel: "I'm ready",
			cardClass:
				'animate-breathe border-[#7a2f3e] bg-gradient-to-br from-[#9b4354] to-[#6b2a38] text-[#fffdfb]',
			buttonClass: 'border-[#8b3a4a] bg-gradient-to-br from-[#9b4354] to-[#6b2a38] text-[#fffdfb]'
		}
	} satisfies Record<
		WifeStatus,
		{ buttonClass: string; cardClass: string; label: string; shortLabel: string }
	>;

	const wifeStatusOptions = [
		{ value: 'not_ready', ...wifeStatuses.not_ready },
		{ value: 'interested_later', ...wifeStatuses.interested_later },
		{ value: 'ready_now', ...wifeStatuses.ready_now }
	] satisfies Array<{ value: WifeStatus } & (typeof wifeStatuses)[WifeStatus]>;

	let authBusy = $state(false);
	let email = $state('');
	let errorMessage = $state('');
	let loading = $state(true);
	let message = $state('');
	let offTimeLocal = $state('');
	let password = $state('');
	let plannedTapeOnLocal = $state('');
	let profile = $state<Profile | null>(null);
	let pushSubscribed = $state<boolean | null>(null);
	let quietHoursOpen = $state(false);
	let quietStart = $state('');
	let quietEnd = $state('');
	let heartBusy = $state(false);
	let heartSent = $state(false);
	let saving = $state(false);
	let session = $state<Session | null>(null);
	let status = $state<SharedStatus | null>(null);
	let now = $state(Date.now());

	let hydrateVersion = 0;
	let unsubscribeRealtime: (() => void) | null = null;

	const greeting = $derived.by(() => {
		const hour = new Date().getHours();
		if (hour >= 5 && hour < 12) return 'Good morning';
		if (hour >= 12 && hour < 17) return 'Good afternoon';
		if (hour >= 17 && hour < 22) return 'Good evening';
		return 'Hello';
	});

	const wifeResetReason = $derived(
		status?.wife_status_reset_reason ??
			(status?.wife_status_expires_at && Date.parse(status.wife_status_expires_at) <= now ? 'expired' : null)
	);
	const currentWifeStatus = $derived(wifeResetReason ? null : status?.wife_status);
	const wifeStatus = $derived(
		currentWifeStatus ? wifeStatuses[currentWifeStatus] : { ...wifeStatuses.not_ready, label: 'No status' }
	);
	const canClearWifeStatus = $derived(currentWifeStatus === 'ready_now' || currentWifeStatus === 'interested_later');
	const tapeProgress = $derived(getTapeProgress(status, now));
	const plannedTapeOn = $derived(
		status?.planned_tape_on_time && !status.husband_is_taped && Date.parse(status.planned_tape_on_time) > now
			? status.planned_tape_on_time
			: null
	);
	const pushConfigured = $derived(Boolean(import.meta.env.VITE_PUBLIC_VAPID_KEY));

	onMount(() => {
		if (!isSupabaseConfigured) {
			loading = false;
			errorMessage = 'Add VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to .env, then restart the dev server.';
			return;
		}

		void registerServiceWorker()
			.then(async () => (pushSubscribed = Boolean(await getCurrentPushSubscription())))
			.catch(() => (pushSubscribed = false));

		let authInitialized = false;
		const {
			data: { subscription }
		} = supabase.auth.onAuthStateChange((_event, nextSession) => {
			const userChanged = !authInitialized || session?.user.id !== nextSession?.user.id;
			authInitialized = true;
			session = nextSession;
			if (userChanged) {
				loading = true;
				const version = ++hydrateVersion;
				// Keep Supabase requests outside the auth callback.
				setTimeout(() => {
					if (version === hydrateVersion) void hydrateAuthenticatedUser(nextSession, version);
				}, 0);
			}
		});

		const ticker = setInterval(() => {
			now = Date.now();
		}, 10_000);
		const refreshOnReturn = () => {
			if (document.visibilityState === 'hidden') return;
			now = Date.now();
			if (profile && !loading) void refreshSharedStatus(hydrateVersion);
		};
		document.addEventListener('visibilitychange', refreshOnReturn);
		window.addEventListener('pageshow', refreshOnReturn);
		window.addEventListener('online', refreshOnReturn);

		return () => {
			hydrateVersion++;
			clearInterval(ticker);
			document.removeEventListener('visibilitychange', refreshOnReturn);
			window.removeEventListener('pageshow', refreshOnReturn);
			window.removeEventListener('online', refreshOnReturn);
			subscription.unsubscribe();
			unsubscribeRealtime?.();
		};
	});

	async function hydrateAuthenticatedUser(nextSession: Session | null, currentHydration: number) {
		errorMessage = '';
		message = '';
		profile = null;
		status = null;
		saving = false;
		unsubscribeRealtime?.();
		unsubscribeRealtime = null;

		if (!nextSession) {
			loading = false;
			return;
		}

		try {
			const nextProfile = await getProfile(nextSession.user.id);
			const nextStatus = await getSharedStatus();

			if (currentHydration !== hydrateVersion) {
				return;
			}

			profile = nextProfile;
			applySharedStatus(nextStatus);
			quietStart = (nextProfile.quiet_hours_start ?? '').slice(0, 5);
			quietEnd = (nextProfile.quiet_hours_end ?? '').slice(0, 5);
			unsubscribeRealtime = subscribeToSharedStatus(
				(nextStatus) => {
					if (currentHydration === hydrateVersion) applySharedStatus(nextStatus);
				},
				() => void refreshSharedStatus(currentHydration)
			);
		} catch (error) {
			if (currentHydration !== hydrateVersion) {
				return;
			}

			errorMessage = messageFromError(error);
		} finally {
			if (currentHydration === hydrateVersion) {
				loading = false;
			}
		}
	}

	async function refreshSharedStatus(version: number) {
		try {
			const nextStatus = await getSharedStatus();
			if (version === hydrateVersion) applySharedStatus(nextStatus);
		} catch (error) {
			console.error('Could not refresh shared status', error);
		}
	}

	function applySharedStatus(nextStatus: SharedStatus) {
		if (status && statusRevision(nextStatus.last_updated) <= statusRevision(status.last_updated)) return;
		if (!status || status.tape_estimated_off !== nextStatus.tape_estimated_off || status.taped_at !== nextStatus.taped_at) {
			offTimeLocal = isoToLocalInput(nextStatus.tape_estimated_off);
		}
		if (!status || status.planned_tape_on_time !== nextStatus.planned_tape_on_time || status.husband_is_taped !== nextStatus.husband_is_taped) {
			plannedTapeOnLocal = isoToLocalInput(nextStatus.planned_tape_on_time);
		}
		status = nextStatus;
		now = Date.now();
	}

	async function signInWithPassword(event: SubmitEvent) {
		event.preventDefault();
		authBusy = true;
		errorMessage = '';
		message = '';

		try {
			const { error } = await supabase.auth.signInWithPassword({ email, password });

			if (error) {
				throw error;
			}

			password = '';
		} catch (error) {
			errorMessage = messageFromError(error);
		} finally {
			authBusy = false;
		}
	}

	async function signOut() {
		if (!confirm("Sign out of Je t'aime?")) {
			return;
		}

		await supabase.auth.signOut();
	}

	async function saveQuietHours() {
		if (!profile) {
			return;
		}

		saving = true;
		errorMessage = '';
		message = '';

		try {
			const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
			const start = quietStart || null;
			const end = quietEnd || null;

			await setQuietHours(profile.id, start, end, start && end ? tz : null);

			profile = {
				...profile,
				quiet_hours_start: start,
				quiet_hours_end: end,
				quiet_hours_tz: start && end ? tz : null
			};

			message = start && end ? 'Quiet hours saved.' : 'Quiet hours off.';
			quietHoursOpen = false;
		} catch (error) {
			errorMessage = messageFromError(error);
		} finally {
			saving = false;
		}
	}

	async function sendHeart() {
		if (heartBusy || !session) {
			return;
		}

		heartBusy = true;
		errorMessage = '';
		message = '';

		try {
			const { error } = await supabase.functions.invoke('send-heart');

			if (error) {
				throw error;
			}

			heartSent = true;
			setTimeout(() => {
				heartSent = false;
			}, 2000);
		} catch (error) {
			errorMessage = messageFromError(error);
		} finally {
			heartBusy = false;
		}
	}

	function toggleTaped() {
		if (!status) return;
		const nextTaped = !status.husband_is_taped;
		void saveStatus(() => setHusbandTapeStatus(nextTaped));
	}

	function saveOffTime() {
		const tapeSession = status;
		if (!tapeSession?.husband_is_taped) return;
		void saveStatus(() => setEstimatedOffTime(localInputToIso(offTimeLocal), tapeSession));
	}

	function updateWifeStatus(nextStatus: WifeStatus) {
		void saveStatus(() => saveWifeStatus(nextStatus));
	}

	function resetWifeStatus() {
		if (!status || !canClearWifeStatus) return;
		const updatedAt = status.wife_status_updated_at;
		void saveStatus(() => clearWifeStatus(updatedAt), 'Status cleared.');
	}

	function saveTapeOnPlan(clear = false) {
		void saveStatus(async () => {
			const plannedTime = clear ? null : localInputToIso(plannedTapeOnLocal);
			if (!clear && (!plannedTime || Date.parse(plannedTime) <= Date.now())) {
				throw new Error('Choose a future tape-on time.');
			}
			return setPlannedTapeOnTime(plannedTime);
		}, clear ? 'Tape-on plan cleared.' : 'Tape-on scheduled.');
	}

	async function saveStatus(save: () => Promise<SharedStatus | null>, success = 'Saved.') {
		if (saving) return;
		const version = hydrateVersion;
		saving = true;
		errorMessage = '';
		message = '';

		try {
			const nextStatus = await save();
			if (version !== hydrateVersion) return;
			if (nextStatus) {
				applySharedStatus(nextStatus);
				message = success;
			} else {
				await refreshSharedStatus(version);
				if (version === hydrateVersion) message = 'Status changed. Please try again if needed.';
			}
		} catch (error) {
			if (version === hydrateVersion) errorMessage = messageFromError(error);
		} finally {
			if (version === hydrateVersion) saving = false;
		}
	}

	async function togglePush() {
		if (!session) {
			return;
		}

		errorMessage = '';
		message = '';

		if (pushSubscribed) {
			try {
				await unsubscribeFromPush();
				pushSubscribed = false;
				message = 'Alerts off.';
			} catch (error) {
				errorMessage = messageFromError(error);
			}
			return;
		}

		const result = await subscribeToPush(session.user.id);

		if (result.ok) {
			pushSubscribed = true;
			message = 'Alerts on.';
		} else {
			errorMessage = result.reason;
		}
	}

	function isoToLocalInput(value: string | null) {
		if (!value) {
			return '';
		}

		const date = new Date(value);
		const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
		return localDate.toISOString().slice(0, 16);
	}

	function localInputToIso(value: string) {
		if (!value) {
			return null;
		}

		return new Date(value).toISOString();
	}

	function messageFromError(error: unknown) {
		if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
			return error.message;
		}
		return 'Something went wrong.';
	}
</script>

<svelte:head>
	<title>Je t'aime</title>
</svelte:head>

{#snippet freshness(readiness: SharedStatus)}
	{#if wifeResetReason === 'expired'}
		<span class="text-[#8a6519]">Signal expired · </span>
	{:else if wifeResetReason === 'manual'}
		<span>Cleared · </span>
	{/if}
	{formatLastUpdated(readiness.wife_status_expires_at && wifeResetReason === 'expired'
		? readiness.wife_status_expires_at : readiness.wife_status_updated_at, now)}
{/snippet}

{#snippet clearStatusButton()}
	{#if canClearWifeStatus}
		<button
			type="button"
			class="min-h-11 shrink-0 text-xs font-semibold underline decoration-current/30 underline-offset-4 transition hover:decoration-current"
			disabled={saving}
			onclick={resetWifeStatus}
		>
			Clear status
		</button>
	{/if}
{/snippet}

{#snippet progressBar(progress: NonNullable<ReturnType<typeof getTapeProgress>>)}
	<div class="mt-3">
		<div
			class="h-1.5 overflow-hidden rounded-full bg-[#ebe1d5]"
			role="progressbar"
			aria-label="Tape wear progress"
			aria-valuenow={Math.floor(progress.percent)}
			aria-valuetext={progress.label}
		>
			<div class="h-full rounded-full bg-[#4a6b3a] transition-[width] duration-700 motion-reduce:transition-none"
				style:width={`${progress.percent}%`}></div>
		</div>
		<p class="mt-2 text-xs font-semibold tabular-nums text-[#7a6b5e]">{progress.label}</p>
	</div>
{/snippet}

{#snippet tapeOnCountdown(plannedTime: string)}
	<span class="tabular-nums">in {formatDuration(Date.parse(plannedTime) - now)}</span>
{/snippet}

<main class="min-h-screen bg-[#faf6f0] text-[#2a1e18]">
	<div class="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-5 px-4 py-5 sm:px-6 sm:py-8">
		<header class="px-1">
			<p class="font-display text-3xl font-medium leading-tight text-[#2a1e18]">
				{greeting}{profile ? `, ${profile.display_name}` : ''}
			</p>
			<p class="mt-3 text-[0.6rem] font-bold uppercase tracking-[0.32em] text-[#a89b8c]">
				Je t'aime
			</p>
		</header>

		{#if errorMessage}
			<p class="rounded-2xl border border-[#e8b4b4] bg-[#f8e5e5] px-4 py-3 text-sm font-medium text-[#8b3a3a]">
				{errorMessage}
			</p>
		{/if}

		{#if message}
			<p class="rounded-2xl border border-[#c5d4b8] bg-[#eef2e8] px-4 py-3 text-sm font-medium text-[#4a6b3a]">
				{message}
			</p>
		{/if}

		{#if !isSupabaseConfigured}
			<section class="rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] p-5 shadow-soft">
				<h2 class="text-lg font-bold">Supabase env needed</h2>
				<p class="mt-2 text-sm text-[#7a6b5e]">Copy .env.example to .env and fill in your project URL and anon key.</p>
			</section>
		{:else if loading}
			<section class="rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] p-5 text-sm font-semibold text-[#7a6b5e] shadow-soft">
				Loading secure status...
			</section>
		{:else if !session}
			<section class="rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] p-5 shadow-soft">
				<form class="grid gap-4" onsubmit={signInWithPassword}>
					<label class="grid gap-2 text-sm font-semibold text-[#7a6b5e]">
						Email
						<input
							bind:value={email}
							autocomplete="email"
							class="h-12 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
							placeholder="you@example.com"
							required
							type="email"
						/>
					</label>

					<label class="grid gap-2 text-sm font-semibold text-[#7a6b5e]">
						Password
						<input
							bind:value={password}
							autocomplete="current-password"
							class="h-12 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
							required
							type="password"
						/>
					</label>

					<button
						type="submit"
						class="h-12 rounded-2xl bg-[#8b3a4a] px-4 text-base font-bold text-[#fffdfb] shadow-soft"
						disabled={authBusy}
					>
						Sign in
					</button>
				</form>
			</section>
		{:else if !profile}
			<section class="rounded-2xl border border-[#e5c58a] bg-[#fbf1dc] p-5 shadow-soft">
				<h2 class="text-lg font-bold text-[#8a6519]">Profile not assigned</h2>
				<p class="mt-2 text-sm text-[#8a6519]">Run the seed block in supabase/schema.sql for this signed-in email.</p>
			</section>
		{:else if status}
			{#if profile.role === 'husband'}
				<div class="px-1 text-xs font-semibold text-[#7a6b5e]">
					{@render freshness(status)}
				</div>
				<section
					class={`animate-fade-up overflow-hidden rounded-3xl border shadow-soft-lg ${wifeStatus.cardClass}`}
					style="animation-delay: 0ms"
				>
					<div class="p-6 sm:p-8">
						<div class="relative flex items-center justify-between gap-3">
							<p class="text-[0.65rem] font-bold uppercase tracking-[0.28em] opacity-70">She says</p>
							<div class="absolute right-0">{@render clearStatusButton()}</div>
						</div>
						{#key wifeStatus.label}
							<p
								class="font-display animate-soft-fade-in mt-4 text-6xl font-medium leading-[0.9] tracking-tight sm:text-8xl"
							>
								{wifeStatus.label}
							</p>
						{/key}
					</div>

					<div class="border-t border-black/10 bg-[#fffdfb] p-6 text-[#2a1e18] sm:p-8">
						<div class="flex items-center justify-between gap-4">
							<div>
								<h2 class="text-xl font-bold text-[#2a1e18]">Tape Status</h2>
								{#if status.husband_is_taped && status.tape_estimated_off}
									<p class="mt-1 flex items-center gap-1.5 text-sm text-[#7a6b5e]">
										<svg
											xmlns="http://www.w3.org/2000/svg"
											width="13"
											height="13"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											stroke-width="2"
											stroke-linecap="round"
											stroke-linejoin="round"
										>
											<circle cx="12" cy="12" r="10" />
											<polyline points="12 6 12 12 16 14" />
										</svg>
										<span>Off {formatDateTime(status.tape_estimated_off)}</span>
									</p>
								{/if}
							</div>
						</div>
						{#if tapeProgress}
							{@render progressBar(tapeProgress)}
						{/if}

						<button
							type="button"
							class={`font-display mt-4 min-h-20 w-full rounded-2xl px-5 text-3xl font-medium text-[#fffdfb] shadow-soft transition active:scale-[0.97] ${
								status.husband_is_taped ? 'bg-[#4a7a3a]' : 'bg-[#2a1e18]'
							}`}
							disabled={saving}
							onclick={toggleTaped}
						>
							{status.husband_is_taped ? 'Taped' : 'Not taped'}
						</button>

						{#if status.husband_is_taped}
							<div class="mt-5 grid gap-3">
								<label class="grid gap-2 text-sm font-semibold text-[#7a6b5e]">
									Estimated off-time
									<input
										bind:value={offTimeLocal}
										class="block h-12 w-full min-w-0 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
										disabled={saving}
										type="datetime-local"
									/>
								</label>

								<button
									type="button"
									class="h-12 rounded-2xl border border-[#ebe1d5] bg-[#f5efe7] px-4 text-base font-bold text-[#2a1e18] shadow-soft"
									disabled={saving}
									onclick={saveOffTime}
								>
									Save off-time
								</button>
							</div>
						{:else}
							<div class="mt-5 grid gap-3">
								<label class="grid gap-2 text-sm font-semibold text-[#7a6b5e]">
									Planned tape-on time
									<input
										bind:value={plannedTapeOnLocal}
										class="block h-12 w-full min-w-0 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
										disabled={saving}
										type="datetime-local"
									/>
								</label>
								{#if plannedTapeOn}
									<p class="text-xs font-semibold text-[#7a6b5e]">Scheduled {@render tapeOnCountdown(plannedTapeOn)}</p>
								{/if}
								<div class="flex flex-wrap gap-2">
									<button type="button"
										class="h-12 flex-1 rounded-2xl border border-[#ebe1d5] bg-[#f5efe7] px-4 text-base font-bold text-[#2a1e18] shadow-soft"
										disabled={saving || !plannedTapeOnLocal}
										onclick={() => saveTapeOnPlan()}>
										Schedule tape-on
									</button>
									{#if status.planned_tape_on_time}
										<button type="button"
											class="h-12 rounded-2xl px-3 text-sm font-semibold text-[#7a6b5e] underline underline-offset-4"
											disabled={saving}
											onclick={() => saveTapeOnPlan(true)}>
											Clear
										</button>
									{/if}
								</div>
							</div>
						{/if}
					</div>
				</section>
			{:else}
				<section
					class="animate-fade-up overflow-hidden rounded-3xl border border-[#ebe1d5] bg-[#fffdfb] shadow-soft-lg"
					style="animation-delay: 0ms"
				>
					<div class="p-6 sm:p-8">
						<p class="text-[0.65rem] font-bold uppercase tracking-[0.28em] text-[#a89b8c]">He's</p>
						{#key status.husband_is_taped}
							<p
								class={`font-display animate-soft-fade-in mt-4 text-6xl font-medium leading-[0.9] tracking-tight sm:text-8xl ${status.husband_is_taped ? 'text-[#4a7a3a]' : 'text-[#2a1e18]'}`}
							>
								{status.husband_is_taped ? 'Taped' : 'Not Taped'}
							</p>
						{/key}
						{#if status.husband_is_taped}
							<div class="mt-6 rounded-2xl border border-[#ebe1d5] bg-[#faf6f0] p-4">
								<p class="flex items-center gap-1.5 text-sm font-semibold text-[#7a6b5e]">
									<svg
										xmlns="http://www.w3.org/2000/svg"
										width="13"
										height="13"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="2"
										stroke-linecap="round"
										stroke-linejoin="round"
									>
										<circle cx="12" cy="12" r="10" />
										<polyline points="12 6 12 12 16 14" />
									</svg>
									<span>Estimated off-time</span>
								</p>
								<p class="mt-1 text-2xl font-black text-[#2a1e18]">{formatDateTime(status.tape_estimated_off)}</p>
								{#if tapeProgress}
									{@render progressBar(tapeProgress)}
								{/if}
							</div>
						{:else if plannedTapeOn}
							<div class="mt-6 rounded-2xl border border-[#ebe1d5] bg-[#faf6f0] p-4">
								<p class="text-sm font-semibold text-[#7a6b5e]">Planning to tape up</p>
								<p class="mt-1 text-2xl font-black text-[#2a1e18]">{formatDateTime(plannedTapeOn, true)}</p>
								<p class="mt-1 text-sm font-semibold text-[#7a6b5e]">{@render tapeOnCountdown(plannedTapeOn)}</p>
							</div>
						{/if}
					</div>

					<div class="border-t border-[#ebe1d5] bg-[#fffdfb] p-6 sm:p-8">
						<div class="flex items-center justify-between gap-3 text-[#7a6b5e]">
							<div>
								<p class="text-[0.65rem] font-bold uppercase tracking-[0.28em] text-[#a89b8c]">You say</p>
								<p class="mt-1 text-xs font-semibold">{@render freshness(status)}</p>
							</div>
							{@render clearStatusButton()}
						</div>
						<div class="mt-4 grid gap-3">
							{#each wifeStatusOptions as option (option.value)}
								<button
									type="button"
									class={`min-h-20 rounded-2xl border px-5 text-left text-2xl font-black shadow-soft transition active:scale-[0.97] ${
										currentWifeStatus === option.value ? option.buttonClass : 'border-[#ebe1d5] bg-[#fffdfb] text-[#2a1e18]'
									}`}
									aria-pressed={currentWifeStatus === option.value}
									disabled={saving}
									onclick={() => updateWifeStatus(option.value)}
								>
									{option.shortLabel}
								</button>
							{/each}
						</div>
					</div>
				</section>
			{/if}

			<button
				type="button"
				class={`animate-fade-up mt-2 flex w-full items-center justify-center gap-2 rounded-2xl border px-4 py-4 text-sm font-bold shadow-soft transition active:scale-[0.98] disabled:opacity-60 ${
					heartSent
						? 'border-[#e8b4b4] bg-[#f8e5e5] text-[#8b3a4a]'
						: 'border-[#ebe1d5] bg-[#fffdfb] text-[#8b3a4a]'
				}`}
				style="animation-delay: 150ms"
				disabled={heartBusy}
				onclick={sendHeart}
			>
				{#if heartSent}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="16"
						height="16"
						viewBox="0 0 24 24"
						fill="currentColor"
						stroke="currentColor"
						stroke-width="1.5"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
					</svg>
					<span>Sent</span>
				{:else}
					<svg
						xmlns="http://www.w3.org/2000/svg"
						width="16"
						height="16"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="1.5"
						stroke-linecap="round"
						stroke-linejoin="round"
					>
						<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
					</svg>
					<span>Send a heart</span>
				{/if}
			</button>

			<footer class="mt-2 flex items-center justify-between gap-4 border-t border-[#ebe1d5] px-1 pt-6">
				<button
					type="button"
					class="text-[0.65rem] font-bold uppercase tracking-[0.15em] text-[#a89b8c] transition hover:text-[#7a6b5e] disabled:opacity-50"
					disabled={!pushConfigured || pushSubscribed === null}
					onclick={togglePush}
				>
					{#if !pushConfigured}
						Alerts unavailable
					{:else if pushSubscribed === null}
						Checking…
					{:else if pushSubscribed}
						Alerts on
					{:else}
						Enable alerts
					{/if}
				</button>
				<div class="flex items-center gap-4">
					{#if profile?.role === 'wife'}
						<button
							type="button"
							class="text-[0.65rem] font-bold uppercase tracking-[0.15em] text-[#a89b8c] transition hover:text-[#7a6b5e]"
							onclick={() => (quietHoursOpen = !quietHoursOpen)}
						>
							{profile.quiet_hours_start && profile.quiet_hours_end ? 'Quiet hours on' : 'Quiet hours'}
						</button>
					{/if}
					<button
						type="button"
						class="text-[0.65rem] font-bold uppercase tracking-[0.15em] text-[#a89b8c] transition hover:text-[#7a6b5e]"
						onclick={signOut}
					>
						Sign out
					</button>
				</div>
			</footer>

			{#if quietHoursOpen && profile?.role === 'wife'}
				<div class="animate-fade-up mt-3 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] p-5 shadow-soft">
					<p class="text-sm font-bold text-[#2a1e18]">Quiet hours</p>
					<p class="mt-1 text-xs text-[#7a6b5e]">
						When on, Matt's updates won't buzz your phone during these hours. They'll still be here in the morning.
					</p>

					<div class="mt-4 grid grid-cols-2 gap-3">
						<label class="grid gap-2 text-xs font-bold uppercase tracking-[0.15em] text-[#a89b8c]">
							From
							<input
								type="time"
								bind:value={quietStart}
								class="h-11 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base font-normal text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
							/>
						</label>
						<label class="grid gap-2 text-xs font-bold uppercase tracking-[0.15em] text-[#a89b8c]">
							To
							<input
								type="time"
								bind:value={quietEnd}
								class="h-11 rounded-2xl border border-[#ebe1d5] bg-[#fffdfb] px-3 text-base font-normal text-[#2a1e18] outline-none ring-[#8b3a4a] transition focus:ring-2"
							/>
						</label>
					</div>

					<div class="mt-4 flex gap-2">
						<button
							type="button"
							class="h-11 flex-1 rounded-2xl bg-[#8b3a4a] px-4 text-sm font-bold text-[#fffdfb] shadow-soft"
							disabled={saving}
							onclick={saveQuietHours}
						>
							Save
						</button>
						<button
							type="button"
							class="h-11 rounded-2xl border border-[#ebe1d5] bg-[#f5efe7] px-4 text-sm font-bold text-[#2a1e18] shadow-soft"
							disabled={saving}
							onclick={() => {
								quietStart = '';
								quietEnd = '';
								void saveQuietHours();
							}}
						>
							Turn off
						</button>
					</div>
				</div>
			{/if}
		{/if}
	</div>
</main>
