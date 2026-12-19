// D1 — Retention windows (hosted default) & replay scope calculation.
// Raw stream bodies: 7d | Tool results: 30d | Skeleton/approvals/snapshots: 1y.
// Pinned sessions keep bodies up to 90d max so pins cannot accumulate.
import {canonicalJson} from './canonical.mjs';

const DAY = 24 * 60 * 60 * 1000;

export const WINDOWS = {
	rawBodies: 7 * DAY,
	toolResults: 30 * DAY,
	skeleton: 365 * DAY,
	pinExpiry: 90 * DAY,
};

const RAW_FIELDS = ['raw', 'rawStream', 'stdout', 'stderr', 'body', 'chunks'];

export function replayScope(events, {now = Date.now()} = {}) {
	const header = events[0];
	if (header?.payload?.fixture === true) return 'fixture';
	const ageMs = now - Date.parse(header?.ts ?? new Date(now).toISOString());
	const pinned = header?.payload?.pinned === true && ageMs <= WINDOWS.pinExpiry;
	const exactWindow = pinned ? WINDOWS.pinExpiry : WINDOWS.toolResults;
	if (ageMs <= exactWindow) return 'exact';
	if (ageMs <= WINDOWS.skeleton) return 'boundary-only';
	return 'expired';
}

export function scrubEvents(events, {now = Date.now(), asFixture = false} = {}) {
	const header = events[0];
	const age = ts => now - Date.parse(ts);
	const wasPinned = header?.payload?.pinned === true;
	const headerAge = header?.ts ? age(header.ts) : 0;
	const pinned = wasPinned && headerAge <= WINDOWS.pinExpiry;
	const kept = [];
	const droppedSeqs = [];

	for (const e of events) {
		if (e.type === 'session_header') {
			const payload = {...e.payload};
			if (wasPinned && !pinned) payload.pinned = false;
			if (asFixture) payload.fixture = true;
			kept.push({...e, payload});
			continue;
		}

		const ageMs = age(e.ts);
		if (!asFixture && ageMs > WINDOWS.skeleton && !pinned) {
			droppedSeqs.push(e.seq);
			continue;
		}

		const payload = {...e.payload};
		const rawWindow = pinned ? WINDOWS.pinExpiry : WINDOWS.rawBodies;
		const resultWindow = pinned ? WINDOWS.pinExpiry : WINDOWS.toolResults;

		if (!asFixture && ageMs > rawWindow) {
			for (const f of RAW_FIELDS) delete payload[f];
		}

		if (!asFixture && e.type === 'tool_result' && ageMs > resultWindow && !pinned) {
			delete payload.result;
			payload.scrubbed = true;
		}

		kept.push({...e, payload});
	}

	return {events: kept, droppedSeqs};
}

export const serializeLog = events => events.map(e => canonicalJson(e)).join('\n') + '\n';
