// P1 — Permission and approval policy object + D4 headless NDJSON approval protocol.
// Read-only tools auto-approve; workspace writes prompt once per session; process/net
// always gate. Grants are session-scoped and logged before execution continues.
// Failure default: deny (never silently skip or pass through).
export const RISK = {READ: 'read', WRITE: 'write', NET: 'net', PROCESS: 'process'};

export const WRITE_SCOPES = ['once', 'session_tool', 'session_path'];
export const EXEC_SCOPES = ['once', 'session_tool'];

export class Policy {
	#toolGrants = new Set();
	#pathGrants = new Set();

	constructor({preGrants = {}, approveAll = false, autoWrite = false, autoExec = false, nonInteractive = false} = {}) {
		this.nonInteractive = Boolean(nonInteractive);
		this.autoWrite = Boolean(autoWrite);
		this.autoExec = Boolean(autoExec);
		if (approveAll) this.#toolGrants.add('*');

		for (const t of preGrants.tools ?? []) this.#toolGrants.add(t);
		for (const p of preGrants.paths ?? []) this.#pathGrants.add(p);
	}

	static fromLog(events, opts = {}) {
		const policy = new Policy(opts);
		for (const e of events) {
			if (e.type !== 'grant') continue;
			const {scope, tool, value} = e.payload ?? {};
			if (scope === 'session_tool' && tool) policy.#toolGrants.add(tool);
			if (scope === 'session_path' && value) policy.#pathGrants.add(value);
		}

		return policy;
	}

	evaluate(tool, {riskTier, path: targetPath} = {}) {
		try {
			if (riskTier === RISK.READ) return {decision: 'allow', reason: 'read-only auto-approve'};
			if (this.#toolGrants.has('*') || this.#toolGrants.has(tool)) {
				return {decision: 'allow', reason: 'session tool grant'};
			}

			if (riskTier === RISK.WRITE && this.autoWrite) {
				return {decision: 'allow', reason: 'pre-run auto-write grant'};
			}

			if (riskTier === RISK.PROCESS && this.autoExec) {
				return {decision: 'allow', reason: 'pre-run auto-exec grant'};
			}

			if (riskTier === RISK.WRITE && targetPath && this.#pathGrants.has(targetPath)) {
				return {decision: 'allow', reason: 'session path grant'};
			}

			if (this.nonInteractive) {
				return {decision: 'deny', reason: 'non-interactive run without pre-run grant (P1 fail-closed)'};
			}

			const grant_scopes = riskTier === RISK.WRITE ? WRITE_SCOPES : EXEC_SCOPES;
			return {decision: 'prompt', riskTier, grant_scopes};
		} catch (error) {
			return {decision: 'deny', reason: `policy error: ${error.message}`};
		}
	}

	recordGrant({scope, tool, value}) {
		if (scope === 'session_tool' && tool) this.#toolGrants.add(tool);
		if (scope === 'session_path' && value) this.#pathGrants.add(value);
	}
}

export function createApprovalChannel({emit, timeoutMs = 60_000, interactive = true} = {}) {
	const pending = new Map();

	return {
		resolve({approval_id, decision, grant_scope}) {
			const entry = pending.get(approval_id);
			if (!entry) return false;
			pending.delete(approval_id);
			const allowedScopes = entry.grant_scopes;
			// Downgrade any scope that was never offered in approval_requested.
			const effectiveScope = grant_scope && allowedScopes.includes(grant_scope) ? grant_scope : 'once';
			entry.finish({
				decision: decision === 'allow' ? 'allow' : 'deny',
				grant_scope: effectiveScope,
			});
			return true;
		},

		async request({tool_call_id, tool, args_summary, riskTier, grant_scopes, grant_value, signal}) {
			if (!interactive) {
				return {decision: 'deny', reason: 'non-interactive approval channel'};
			}

			const approval_id = `apr_${tool_call_id}`;
			const offered = grant_scopes ?? EXEC_SCOPES;
			await emit('approval_requested', {
				approval_id,
				tool_call_id,
				tool,
				args_summary,
				risk_tier: riskTier,
				grant_scopes: offered,
			});

			const decision = await new Promise(resolveP => {
				let settled = false;
				const finish = res => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					signal?.removeEventListener('abort', onAbort);
					pending.delete(approval_id);
					resolveP(res);
				};

				const timer = setTimeout(() => finish({decision: 'deny', reason: 'approval timeout'}), timeoutMs);
				const onAbort = () => finish({decision: 'deny', reason: 'aborted while awaiting approval'});
				signal?.addEventListener('abort', onAbort, {once: true});
				pending.set(approval_id, {finish, grant_scopes: offered});
			});

			await emit('approval_resolved', {
				approval_id,
				decision: decision.decision,
				grant_scope: decision.grant_scope ?? null,
				reason: decision.reason ?? null,
			});

			if (decision.decision === 'allow' && decision.grant_scope && decision.grant_scope !== 'once') {
				await emit('grant', {
					scope: decision.grant_scope,
					tool,
					value: decision.grant_scope === 'session_path' ? (grant_value ?? null) : true,
				});
			}

			return decision;
		},
	};
}
