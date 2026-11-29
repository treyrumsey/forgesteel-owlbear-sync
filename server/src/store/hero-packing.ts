import { type JsonObject, isObject } from '../json.ts';
import { findResources } from '../merge.ts';

// Splits a hero into what changes during play and everything else, so revisions can share the rest.
// The part is `state` and the heroic resource values, which sit deep inside `class` and other features.
// The body is the whole hero, with placeholders where those go.

export interface HeroPart {
	// Absent if the hero has no state
	state?: unknown;
	// Each heroic resource's numeric values, by feature id. An id can repeat, so each has a list, in the order
	// they're found in the body.
	resources: [ string, number[] ][];
}

export interface PackedHero {
	body: JsonObject;
	part: HeroPart;
}

const STATE_PLACEHOLDER = null;
const VALUE_PLACEHOLDER = 0;

// The data of every heroic resource feature that has a numeric value. Any other value stays in the body.
const findValues = (body: JsonObject) => {
	const found = new Map<string, JsonObject[]>();
	findResources(body).forEach((features, id) => {
		const numeric = features.map(feature => feature.data as JsonObject).filter(data => typeof data.value === 'number');
		if (numeric.length > 0) {
			found.set(id, numeric);
		}
	});
	return found;
};

// The hero passed in isn't modified
export const packHero = (hero: JsonObject): PackedHero => {
	const body = JSON.parse(JSON.stringify(hero)) as JsonObject;
	const part: HeroPart = { resources: [] };
	if (Object.hasOwn(body, 'state')) {
		part.state = body.state;
		body.state = STATE_PLACEHOLDER;
	}
	findValues(body).forEach((features, id) => {
		part.resources.push([ id, features.map(data => data.value as number) ]);
		features.forEach(data => {
			data.value = VALUE_PLACEHOLDER;
		});
	});
	return { body: body, part: part };
};

// Puts the part back into the body it's given, and returns that. Throws if the two don't fit together.
export const unpackHero = (body: unknown, part: unknown): JsonObject => {
	if (!isObject(body) || !isObject(part) || !Array.isArray(part.resources)) {
		throw new Error('the stored hero isn\'t in the expected format');
	}
	// Found before the state goes back, because state can hold features too
	const found = findValues(body);
	const resources = part.resources as HeroPart['resources'];
	if (resources.length !== found.size) {
		throw new Error(`the body has ${found.size} heroic resources, but the part has ${resources.length}`);
	}
	resources.forEach(([ id, values ]) => {
		const features = found.get(id);
		if (!features || (features.length !== values.length)) {
			throw new Error('the part\'s heroic resources don\'t match the body\'s');
		}
		features.forEach((data, index) => {
			data.value = values[index];
		});
	});
	if (Object.hasOwn(part, 'state')) {
		body.state = part.state;
	}
	return body;
};
