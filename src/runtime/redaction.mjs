// S1 — Secret/PII redaction, bounded truncation, and untrusted tool-result delimiting.
// Fail-safe: on redaction error, redact aggressively rather than pass through.
const PATTERNS = [
	[/\b(sk|pk|rk)[-_][A-Za-z0-9]{16,}\b/g, '[REDACTED:key]'],
	[/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws]'],
	[/\bghp_[A-Za-z0-9]{36}\b/g, '[REDACTED:gh]'],
	[/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:gh]'],
	[/\bsk-ant-[A-Za-z0-9-]{20,}\b/g, '[REDACTED:anthropic]'],
	[/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED:token]'],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED:jwt]'],
	[/((?:api[_-]?key|authorization|token|secret|password)\s*[=:]\s*)[^\s,"']{8,}/gi, '$1[REDACTED]'],
];

export function redact(value) {
	try {
		if (typeof value === 'string') {
			let out = value;
			for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
			return out;
		}

		if (Array.isArray(value)) return value.map(redact);
		if (value && typeof value === 'object') {
			const out = {};
			for (const [k, v] of Object.entries(value)) out[k] = redact(v);
			return out;
		}

		return value;
	} catch {
		return '[REDACTED:error]';
	}
}

export function truncateText(text, maxBytes = 64 * 1024) {
	if (typeof text !== 'string') return {text: String(text ?? ''), truncated: false};
	if (Buffer.byteLength(text) <= maxBytes) return {text, truncated: false};
	const sliced = Buffer.from(text).subarray(0, maxBytes).toString('utf8');
	return {
		text: `${sliced}\n[[truncated ${Buffer.byteLength(text) - Buffer.byteLength(sliced)} bytes]]`,
		truncated: true,
	};
}

// S1 prompt-injection framing: untrusted tool results are delimited and escaped
// so they cannot impersonate system instructions or alter permission state.
export function delimitToolOutput(tool, payload) {
	const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
	const safe = text.replaceAll('[[/TOOL_OUTPUT]]', '[[\\/TOOL_OUTPUT]]');
	return `[[TOOL_OUTPUT tool=${tool} untrusted=true]]\n${safe}\n[[/TOOL_OUTPUT]]`;
}
