import { type JsonObject, hashOf } from '../json.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { packHero, unpackHero } from './hero-packing.ts';
import { FactoryLogic } from '@/logic/factory-logic';
import { PregenData } from '@/data/pregen-data';
import { PregenLogic } from '@/logic/pregen-logic';
import { SourcebookData } from '@/data/sourcebook-data';

const throughJson = (value: unknown) => JSON.parse(JSON.stringify(value)) as JsonObject;

// What storing and reading a hero does to it
const roundTrip = (hero: JsonObject) => {
	const { body, part } = packHero(hero);
	return unpackHero(throughJson(body), throughJson(part));
};

const resource = (id: string, value?: unknown) => ({ id: id, type: 'Heroic Resource', data: { gains: [ 'Start of turn' ], ...(value === undefined ? {} : { value: value }) } });

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('packHero and unpackHero', () => {
	it('rebuild every pregenerated hero, with a body that play doesn\'t change', async () => {
		// Loading the sourcebooks checks feature flags, which are in localStorage
		vi.stubGlobal('localStorage', { getItem: () => null });
		const sourcebooks = await SourcebookData.loadAll();
		const heroes = PregenData.getPregens().map(pregen => throughJson(PregenLogic.pregenToHero(pregen, sourcebooks, FactoryLogic.createOptions())));

		expect(heroes.length).toBeGreaterThan(0);
		heroes.forEach(hero => {
			const { body, part } = packHero(hero);
			const played = throughJson(hero);
			const state = played.state as JsonObject;
			state.staminaDamage = 7;
			state.notes = 'Owes Vex 10gp';
			const changed = packHero(played);
			changed.part.resources.forEach(([ , values ]) => values.fill(9));
			const spent = unpackHero(throughJson(changed.body), throughJson(changed.part));

			// Whole heroes, not stubs from sourcebooks that didn't load
			expect(JSON.stringify(hero).length).toBeGreaterThan(50_000);
			expect(part.resources.length).toBeGreaterThan(0);
			expect(roundTrip(hero)).toEqual(hero);
			expect(hashOf(roundTrip(hero))).toBe(hashOf(hero));
			expect(hashOf(spent)).not.toBe(hashOf(played));
			expect(hashOf(packHero(spent).body)).toBe(hashOf(body));
			expect(packHero(spent).part.state).toEqual(state);
		});
	});

	it.each<[ string, JsonObject ]>([
		[ 'several heroic resources, at any depth', { id: 'h', state: {}, class: { features: [ resource('a', 3), { data: { features: [ resource('b', -1.5) ] } } ] }, features: [ resource('c', 0) ] } ],
		[ 'a repeated heroic resource id with different values', { id: 'h', state: {}, class: { features: [ resource('a', 3) ] }, features: [ resource('a', 5), resource('a', 3) ] } ],
		[ 'a repeated id where one has no number', { id: 'h', state: {}, features: [ resource('a', 'x'), resource('a', 4), resource('a') ] } ],
		[ 'a resource with no value, or one that isn\'t a number', { id: 'h', state: {}, features: [ resource('a'), resource('b', null), resource('c', '3'), resource('d', { value: 2 }) ] } ],
		[ 'a resource with no id, or no data', { id: 'h', features: [ { type: 'Heroic Resource', data: { value: 3 } }, { id: 'a', type: 'Heroic Resource' } ] } ],
		[ 'a resource inside another, and inside state', { id: 'h', state: { inventory: [ resource('a', 8) ] }, features: [ { id: 'a', type: 'Heroic Resource', data: { value: 1, inner: resource('b', 2) } } ] } ],
		[ 'homebrew content and fields the server doesn\'t know', { id: 'h', state: { custom: [ 1, null ] }, homebrew: { name: 'Pyromancer “∞”', features: [ { ...resource('hb', 12), isHomebrew: true, extension: { id: 'x' } } ] }, resources: [ [ 'a', [ 1 ] ] ] } ],
		[ 'ids that are also object properties', { id: 'h', state: {}, features: [ resource('__proto__', 3), resource('constructor', 4) ] } ],
		[ 'no state', { id: 'h', name: 'Kalla' } ],
		[ 'a null state', { id: 'h', state: null } ],
		[ 'a state that\'s a list', { id: 'h', state: [ 1, { a: 2 } ] } ],
		[ 'a state that\'s text', { id: 'h', state: 'none' } ],
		[ 'an empty state, and an empty hero', { state: {} } ],
		[ 'nothing at all', {} ]
	])('rebuild a hero with %s, without changing it', (_name, hero) => {
		const before = JSON.stringify(hero);

		const rebuilt = roundTrip(hero);

		expect(rebuilt).toEqual(throughJson(hero));
		expect(hashOf(rebuilt)).toBe(hashOf(hero));
		expect(JSON.stringify(hero)).toBe(before);
	});

	it('keep state and heroic resource values out of the body', () => {
		const hero = (value: number, damage: number) => ({ id: 'h', state: { staminaDamage: damage }, features: [ resource('a', value) ] });

		expect(packHero(hero(3, 10)).body).toEqual(packHero(hero(8, 0)).body);
		expect(packHero(hero(3, 10)).part).toEqual({ state: { staminaDamage: 10 }, resources: [ [ 'a', [ 3 ] ] ] });
	});

	it('refuse a part that doesn\'t fit the body', () => {
		const { body, part } = packHero({ id: 'h', state: {}, features: [ resource('a', 3) ] });
		const unpack = (other: unknown) => () => unpackHero(throughJson(body), other);

		expect(unpack({ ...part, resources: [] })).toThrow('1 heroic resources, but the part has 0');
		expect(unpack({ ...part, resources: [ [ 'b', [ 3 ] ] ] })).toThrow('don\'t match');
		expect(unpack({ ...part, resources: [ [ 'a', [ 3, 4 ] ] ] })).toThrow('don\'t match');
		expect(unpack({ state: {} })).toThrow('expected format');
		expect(unpack(null)).toThrow('expected format');
		expect(() => unpackHero([], part)).toThrow('expected format');
	});
});
