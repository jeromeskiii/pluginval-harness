// D2/K1 — Tool registry with frozen definitions and deterministic sorted schemas.
import {canonicalJson} from '../session/canonical.mjs';

const deepFreeze = obj => {
	if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
		Object.freeze(obj);
		for (const v of Object.values(obj)) deepFreeze(v);
	}

	return obj;
};

const sortKeys = obj => JSON.parse(canonicalJson(obj));

export class Registry {
	#tools = new Map();

	add(tool) {
		if (this.#tools.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
		const frozen = Object.freeze({
			...tool,
			schema: deepFreeze(sortKeys(tool.schema)),
			readOnly: Boolean(tool.readOnly),
			concurrencySafe: Boolean(tool.concurrencySafe),
			renderForModel: tool.renderForModel ?? (res => res),
			renderForUi: tool.renderForUi ?? (res => canonicalJson(res)),
		});
		this.#tools.set(tool.name, frozen);
	}

	get(name) {
		return this.#tools.get(name);
	}

	list() {
		return [...this.#tools.values()]
			.map(({name, description, schema, riskTier, readOnly, concurrencySafe}) => ({
				name,
				description,
				schema,
				riskTier,
				readOnly,
				concurrencySafe,
			}))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	schemasForLlm() {
		return this.list().map(({name, description, schema}) => ({name, description, schema}));
	}
}
