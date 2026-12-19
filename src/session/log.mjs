// D1 — Event-sourced session log. Append-only JSONL; no in-memory array is authoritative.
// Header carries deriveVersion + promptTemplateVersion; every event is sequence-numbered
// and hash-chained so gaps or tampering fail validation.
import {appendFile, readFile, mkdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {canonicalJson, sha256} from './canonical.mjs';

export const DERIVE_VERSION = '1';
export const PROMPT_TEMPLATE_VERSION = 'pluginval-harness-v1';
export const LOG_FORMAT = 'pluginval-harness-log';

export class EventLog {
	#seq = 0;
	#lastHash = null;
	#writeQueue = Promise.resolve();

	constructor(path, {sessionId, workspace} = {}) {
		this.path = path;
		this.sessionId = sessionId;
		this.workspace = workspace;
		this.events = [];
	}

	static async open(path, {
		sessionId,
		workspace,
		pinned = false,
		deriveVersion = DERIVE_VERSION,
		promptTemplateVersion = PROMPT_TEMPLATE_VERSION,
	} = {}) {
		const log = new EventLog(path, {sessionId, workspace});
		await mkdir(dirname(path), {recursive: true});
		await log.append('session_header', {
			format: LOG_FORMAT,
			deriveVersion,
			promptTemplateVersion,
			sessionId,
			workspace,
			pinned,
		});
		return log;
	}

	// Resume an existing log (K2 repair): continue sequence numbers and hash chain.
	static async resume(path) {
		const {events, issues} = await EventLog.load(path);
		if (issues.some(i => i.includes('session_header') || i.includes('derive-version'))) {
			throw new Error(`cannot resume log: ${issues.join('; ')}`);
		}

		const last = events.at(-1);
		const header = events[0]?.payload ?? {};
		const log = new EventLog(path, {sessionId: header.sessionId, workspace: header.workspace});
		log.events = events;
		log.#seq = last?.seq ?? 0;
		log.#lastHash = last?.hash ?? null;
		return log;
	}

	append(type, payload = {}) {
		const run = async () => {
			const event = {
				seq: ++this.#seq,
				ts: new Date().toISOString(),
				type,
				payload,
				prevHash: this.#lastHash,
			};
			event.hash = sha256(
				`${event.prevHash ?? 'GENESIS'}\u0000${canonicalJson({seq: event.seq, type: event.type, payload: event.payload})}`,
			);
			this.#lastHash = event.hash;
			this.events.push(event);
			await appendFile(this.path, `${canonicalJson(event)}\n`);
			return event;
		};

		const next = this.#writeQueue.then(run, run);
		this.#writeQueue = next.catch(() => {});
		return next;
	}

	static async load(path) {
		const text = await readFile(path, 'utf8');
		const events = text
			.split('\n')
			.filter(Boolean)
			.map(line => JSON.parse(line));
		return {events, issues: EventLog.inspect(events)};
	}

	static inspect(events) {
		const issues = [];
		const header = events[0];
		if (!header || header.type !== 'session_header') {
			issues.push('missing session_header');
		} else if (header.payload?.deriveVersion !== DERIVE_VERSION) {
			issues.push(`derive-version mismatch: log=${header.payload?.deriveVersion} code=${DERIVE_VERSION}`);
		}

		let prevHash = null;
		for (const [i, e] of events.entries()) {
			if (e.seq !== i + 1) issues.push(`sequence gap at index ${i} (seq=${e.seq})`);
			if (e.prevHash !== prevHash) issues.push(`chain break at seq ${e.seq}`);
			prevHash = e.hash ?? prevHash;
		}

		return issues;
	}

	static verifyChain(events) {
		const issues = [];
		let prevHash = null;
		for (const e of events) {
			const recomputed = sha256(
				`${e.prevHash ?? 'GENESIS'}\u0000${canonicalJson({seq: e.seq, type: e.type, payload: e.payload})}`,
			);
			if (recomputed !== e.hash) issues.push(`hash mismatch at seq ${e.seq}`);
			if (e.prevHash !== prevHash) issues.push(`chain break at seq ${e.seq}`);
			prevHash = e.hash;
		}

		return issues;
	}
}
