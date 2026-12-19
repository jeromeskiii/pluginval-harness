// Canonical JSON (D1/K1): deterministic serialization with recursively sorted keys.
// Tool schemas, request payloads, and log fingerprints use this so run-to-run
// hashing and KV-cache prefixes stay identical.
import {createHash} from 'node:crypto';

const sortValue = value => {
	if (Array.isArray(value)) return value.map(sortValue);
	if (value && typeof value === 'object') {
		const out = {};
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) out[key] = sortValue(value[key]);
		}

		return out;
	}

	return value;
};

export const canonicalJson = value => JSON.stringify(sortValue(value ?? null)) ?? 'null';

export const sha256 = text => createHash('sha256').update(String(text)).digest('hex');

export const fingerprint = value => sha256(canonicalJson(value));
