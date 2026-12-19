// D2 Tools seam — strict JSON-schema-subset validator & typed ToolError.
export class ToolError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

export function validateArgs(schema, args) {
	const errors = [];
	const check = (s, v, path) => {
		if (!s) return;
		if (s.type === 'object') {
			if (typeof v !== 'object' || v === null || Array.isArray(v)) {
				errors.push(`${path}: expected object`);
				return;
			}

			for (const req of s.required ?? []) {
				if (v[req] === undefined) errors.push(`${path}.${req}: missing required property`);
			}

			if (s.additionalProperties === false && s.properties) {
				for (const key of Object.keys(v)) {
					if (!(key in s.properties)) errors.push(`${path}.${key}: unknown property`);
				}
			}

			for (const [key, sub] of Object.entries(s.properties ?? {})) {
				if (v[key] !== undefined) check(sub, v[key], `${path}.${key}`);
			}

			return;
		}

		if (s.type === 'array') {
			if (!Array.isArray(v)) {
				errors.push(`${path}: expected array`);
				return;
			}

			if (s.minItems !== undefined && v.length < s.minItems) {
				errors.push(`${path}: fewer than minItems ${s.minItems}`);
			}

			for (const [i, item] of v.entries()) {
				if (s.items) check(s.items, item, `${path}[${i}]`);
			}

			return;
		}

		if (s.type === 'integer' && !Number.isSafeInteger(v)) errors.push(`${path}: expected integer`);
		else if (s.type === 'number' && (typeof v !== 'number' || Number.isNaN(v))) errors.push(`${path}: expected number`);
		else if (s.type === 'string' && typeof v !== 'string') errors.push(`${path}: expected string`);
		else if (s.type === 'boolean' && typeof v !== 'boolean') errors.push(`${path}: expected boolean`);

		if (typeof v === 'string' && s.minLength !== undefined && v.length < s.minLength) {
			errors.push(`${path}: shorter than minLength ${s.minLength}`);
		}

		if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) {
			errors.push(`${path}: below minimum ${s.minimum}`);
		}

		if (typeof v === 'number' && s.maximum !== undefined && v > s.maximum) {
			errors.push(`${path}: above maximum ${s.maximum}`);
		}

		if (s.enum && !s.enum.includes(v)) {
			errors.push(`${path}: must be one of ${s.enum.join('|')}`);
		}
	};

	check(schema, args, 'args');
	return errors;
}
