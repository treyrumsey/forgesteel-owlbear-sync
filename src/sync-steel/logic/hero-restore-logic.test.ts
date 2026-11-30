import { ConditionEndType, ConditionType } from '@/enums/condition-type';
import { GmSeat, HeroRevision, RejectedSave } from '@/sync-steel/api/sync-steel-api';
import { describe, expect, it } from 'vitest';
import { FactoryLogic } from '@/logic/factory-logic';
import { FeatureType } from '@/enums/feature-type';
import { Hero } from '@/models/hero';
import { HeroLogic } from '@/logic/hero-logic';
import { HeroRestoreLogic } from '@/sync-steel/logic/hero-restore-logic';
import { Utils } from '@/utils/utils';
import { fury } from '@/data/classes/fury/fury';

const buildHero = (change: (hero: Hero) => void = () => undefined) => {
	const hero = FactoryLogic.createHero();
	hero.name = 'Kalla';
	hero.class = Utils.copy(fury);
	hero.class.level = 1;
	change(hero);
	return hero;
};

const setResource = (hero: Hero, value: unknown) => {
	HeroLogic.getFeatures(hero, false)
		.map(f => f.feature)
		.filter(f => f.type === FeatureType.HeroicResource)
		.forEach(f => f.data.value = value as number);
};

const revision = (rev: number, change: Partial<HeroRevision> = {}): HeroRevision => ({
	rev: rev,
	source: 'device',
	seatId: 'seat-1',
	deviceId: 'device-1',
	createdAt: '2026-12-01T12:00:00Z',
	current: false,
	restorePointFor: null,
	...change
});

const seats = [
	{ id: 'seat-1', name: 'Alice', isGm: false, createdAt: '', heroes: [], devices: [ { id: 'device-1', label: 'iPad (Safari)' } ] },
	{ id: 'seat-2', name: 'GM', isGm: true, createdAt: '', heroes: [], devices: [] }
] as unknown as GmSeat[];

describe('HeroRestoreLogic.compare', () => {
	it('shows both versions, and which stats changed', () => {
		const current = buildHero(hero => {
			hero.state.staminaDamage = 15;
			hero.state.recoveriesUsed = 4;
			setResource(hero, 5);
			hero.state.conditions = [
				{ id: 'c2', type: ConditionType.Slowed, text: '', ends: ConditionEndType.SaveEnds },
				{ id: 'c1', type: ConditionType.Quick, text: 'Judged', ends: ConditionEndType.UntilRemoved }
			];
		});
		const copy = buildHero(hero => {
			hero.state.staminaTemp = 3;
			hero.state.surges = 2;
		});

		expect(HeroRestoreLogic.compare(current, copy)).toEqual({
			problem: null,
			rows: [
				{ label: 'Name', current: 'Kalla', copy: 'Kalla', changed: false },
				{ label: 'Class', current: 'Fury', copy: 'Fury', changed: false },
				{ label: 'Level', current: '1', copy: '1', changed: false },
				{ label: 'Stamina', current: '6 / 21', copy: '21 / 21 (+3 temporary)', changed: true },
				{ label: 'Recoveries', current: '6 / 10', copy: '10 / 10', changed: true },
				{ label: 'Surges', current: '0', copy: '2', changed: true },
				{ label: 'Heroic resource', current: 'Ferocity 5', copy: 'Ferocity 0', changed: true },
				{ label: 'Conditions', current: 'Judged, Slowed', copy: 'None', changed: true }
			]
		});
	});

	it('works for a hero with no class or name', () => {
		const empty = buildHero(hero => {
			hero.name = '';
			hero.class = null;
		});

		const { rows, problem } = HeroRestoreLogic.compare(empty, empty);

		expect(problem).toBeNull();
		expect(rows.filter(row => [ 'Name', 'Class', 'Level', 'Heroic resource' ].includes(row.label)).map(row => row.copy)).toEqual([ 'Unnamed', 'None', 'None', 'None' ]);
	});

	it.each<[ string, unknown ]>([
		[ 'nothing', null ],
		[ 'a list', [] ],
		[ 'no name', { ...buildHero(), name: undefined } ],
		[ 'no state', { ...buildHero(), state: undefined } ],
		[ 'no damage', buildHero(hero => delete (hero.state as Partial<Hero['state']>).staminaDamage) ],
		[ 'surges that aren\'t a number', buildHero(hero => hero.state.surges = 'lots' as unknown as number) ],
		[ 'no conditions', buildHero(hero => delete (hero.state as Partial<Hero['state']>).conditions) ],
		[ 'a condition with no type', buildHero(hero => hero.state.conditions = [ {} as Hero['state']['conditions'][0] ]) ],
		[ 'no class data', { ...buildHero(), class: undefined } ],
		[ 'a class with no level', buildHero(hero => delete (hero.class as Partial<NonNullable<Hero['class']>>).level) ],
		[ 'a class whose features are missing', buildHero(hero => delete (hero.class as Partial<NonNullable<Hero['class']>>).featuresByLevel) ],
		[ 'an ancestry whose features are missing', { ...buildHero(), ancestry: { id: 'a', name: 'Broken' } } ],
		[ 'custom features missing', { ...buildHero(), features: undefined } ],
		[ 'an item that can\'t be read', buildHero(hero => hero.state.inventory = [ null as unknown as Hero['state']['inventory'][0] ]) ],
		[ 'a title that can\'t be read', buildHero(hero => hero.state.titles = [ null as unknown as Hero['state']['titles'][0] ]) ],
		[ 'a heroic resource with no value', buildHero(hero => setResource(hero, undefined)) ]
	])('says so, instead of showing partial data, for a version with %s', (_name, broken) => {
		expect(HeroRestoreLogic.compare(buildHero(), broken)).toEqual({ rows: [], problem: 'This version can\'t be summarized, so they can\'t be compared here.' });
		expect(HeroRestoreLogic.compare(broken, buildHero())).toEqual({ rows: [], problem: 'The current hero can\'t be summarized, so they can\'t be compared here.' });
		expect(HeroRestoreLogic.compare(broken, broken)).toEqual({ rows: [], problem: 'Neither version can be summarized, so they can\'t be compared here.' });
	});
});

describe('HeroRestoreLogic wording', () => {
	it('shows a day as it is, whatever this device\'s time zone', () => {
		expect(HeroRestoreLogic.describeDay('2026-12-04', 'en-US')).toBe('Dec 4, 2026');
		expect(HeroRestoreLogic.describeDay('2027-01-01', 'en-GB')).toBe('1 Jan 2027');
	});

	it('separates restore points from other earlier versions', () => {
		const revisions = [ revision(4, { current: true }), revision(3, { restorePointFor: '2026-12-04' }), revision(2), revision(1, { restorePointFor: '2026-12-01' }) ];

		expect(HeroRestoreLogic.getRestorePoints(revisions).map(r => r.rev)).toEqual([ 3, 1 ]);
		expect(HeroRestoreLogic.getOtherRevisions(revisions).map(r => r.rev)).toEqual([ 2 ]);
	});

	it('says who made each version, as far as the room knows', () => {
		expect(HeroRestoreLogic.describeRevision(revision(1), seats)).toBe('Saved by Alice, iPad (Safari)');
		expect(HeroRestoreLogic.describeRevision(revision(1, { source: 'restore', seatId: 'seat-2', deviceId: 'gone' }), seats)).toBe('Restored by GM');
		expect(HeroRestoreLogic.describeRevision(revision(1, { source: 'import', seatId: null, deviceId: null }), seats)).toBe('Imported by Unknown device');
	});

	it('says why a save wasn\'t applied', () => {
		const save: RejectedSave = { id: 1, reason: 'missing', seatId: null, deviceId: null, createdAt: '' };

		expect(HeroRestoreLogic.describeRejection(save)).toContain('changed too much');
		expect(HeroRestoreLogic.describeRejection({ ...save, reason: 'damaged' })).toContain('couldn\'t read');
	});
});
