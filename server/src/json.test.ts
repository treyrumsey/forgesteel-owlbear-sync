import { canonicalJson, hashOf } from './json.ts';
import { describe, expect, it } from 'vitest';

// Stored hashes depend on this exact text: if it changes, existing history reads as damaged
describe('canonicalJson', () => {
	it.each<[ string, unknown, string ]>([
		[ 'sorts keys as text, at any depth', { b: { z: 1, a: 2 }, a: [ { d: 1, c: 2 } ], 10: 1, 9: 1, B: 1 }, '{"10":1,"9":1,"B":1,"a":[{"c":2,"d":1}],"b":{"a":2,"z":1}}' ],
		[ 'keeps list order, and empty values', { list: [ 3, 1, [], {}, '' ], none: null, text: '', no: false, zero: -0 }, '{"list":[3,1,[],{},""],"no":false,"none":null,"text":"","zero":0}' ],
		[ 'leaves out undefined keys, but not list items', { a: undefined, b: [ undefined, 1 ] }, '{"b":[null,1]}' ],
		[ 'escapes text as JSON does', { 'a"\n': 'quote " slash \\ tab \t “∞” \ud83d\ude00 \ud800' }, '{"a\\"\\n":"quote \\" slash \\\\ tab \\t “∞” \ud83d\ude00 \\ud800"}' ],
		[ 'writes numbers as JSON does', [ 1.50, 1e21, 1e-7, NaN, Infinity ], '[1.5,1e+21,1e-7,null,null]' ],
		[ 'handles a value that isn\'t an object', undefined, 'null' ]
	])('%s', (_name, value, text) => {
		expect(canonicalJson(value)).toBe(text);
	});

	it('gives the hash already stored for a hero, whatever its key order', () => {
		const hash = '7c13cac25b5512a991e3f37b486bba676d485f70bff2a938ef88fd5b1b2f9eaa';

		expect(hashOf({ id: 'kalla', name: 'Kalla', state: { staminaDamage: 1, notes: '' } })).toBe(hash);
		expect(hashOf({ state: { notes: '', staminaDamage: 1 }, name: 'Kalla', id: 'kalla' })).toBe(hash);
	});
});
