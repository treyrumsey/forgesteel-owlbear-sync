import { GmSeat, HeroRevision, RejectedSave } from '@/sync-steel/api/sync-steel-api';
import { Condition } from '@/models/condition';
import { ConditionType } from '@/enums/condition-type';
import { FeatureLogic } from '@/logic/feature-logic';
import { Hero } from '@/models/hero';
import { HeroLogic } from '@/logic/hero-logic';
import { HeroSummaryLogic } from '@/sync-steel/logic/hero-summary-logic';

// Wording and comparisons for the GM's hero restore screen

export interface HeroComparisonRow {
	label: string;
	current: string;
	copy: string;
	changed: boolean;
}

export interface HeroComparison {
	rows: HeroComparisonRow[];
	// Why there are no rows, or null if there are
	problem: string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => (typeof value === 'object') && (value !== null) && !Array.isArray(value);

const isNumber = (value: unknown) => (typeof value === 'number') && Number.isFinite(value);

export class HeroRestoreLogic {
	// The day is already a local date, so it's shown as it is rather than converted to this device's time zone
	static describeDay = (day: string, locale?: string) => {
		return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
	};

	static getRestorePoints = (revisions: HeroRevision[]) => revisions.filter(revision => revision.restorePointFor !== null);

	static getOtherRevisions = (revisions: HeroRevision[]) => revisions.filter(revision => (revision.restorePointFor === null) && !revision.current);

	// Who made a change, as far as the room still knows
	static describeWriter = (from: { seatId: string | null, deviceId: string | null }, seats: GmSeat[]) => {
		const seat = seats.find(s => s.id === from.seatId);
		const device = seats.flatMap(s => s.devices).find(d => d.id === from.deviceId);
		return [ seat?.name, device?.label ].filter(name => !!name).join(', ') || 'Unknown device';
	};

	static describeRevision = (revision: HeroRevision, seats: GmSeat[]) => {
		const writer = HeroRestoreLogic.describeWriter(revision, seats);
		switch (revision.source) {
			case 'import':
				return `Imported by ${writer}`;
			case 'restore':
				return `Restored by ${writer}`;
			default:
				return `Saved by ${writer}`;
		}
	};

	static describeRejection = (save: RejectedSave) => {
		return save.reason === 'damaged'
			? 'The server couldn\'t read a version of the hero that it needed.'
			: 'The hero had changed too much since that device loaded it.';
	};

	// The stats that matter at the table, side by side. If either hero can't be read properly there are no rows,
	// so missing data never shows as a zero.
	static compare = (current: unknown, copy: unknown): HeroComparison => {
		const currentStats = HeroRestoreLogic.getStats(current);
		const copyStats = HeroRestoreLogic.getStats(copy);
		if (!currentStats || !copyStats) {
			let problem = 'Neither version can be summarized';
			if (currentStats) {
				problem = 'This version can\'t be summarized';
			} else if (copyStats) {
				problem = 'The current hero can\'t be summarized';
			}
			return { rows: [], problem: `${problem}, so they can't be compared here.` };
		}
		return {
			rows: currentStats.map(([ label, value ], index) => ({
				label: label,
				current: value,
				copy: copyStats[index][1],
				changed: value !== copyStats[index][1]
			})),
			problem: null
		};
	};

	private static getStats = (value: unknown): [ string, string ][] | null => {
		if (!HeroRestoreLogic.isComplete(value)) {
			return null;
		}
		try {
			HeroRestoreLogic.checkFeatures(value);
			const resource = HeroLogic.getHeroicResources(value).find(r => r.type === 'heroic');
			if (![ HeroLogic.getStamina(value), HeroLogic.getRecoveries(value), resource ? resource.value : 0 ].every(isNumber)) {
				return null;
			}
			const summary = HeroSummaryLogic.getSummary(value);
			const temporary = summary.staminaTemp > 0 ? ` (+${summary.staminaTemp} temporary)` : '';
			return [
				[ 'Name', summary.name || 'Unnamed' ],
				[ 'Class', value.class ? value.class.name : 'None' ],
				[ 'Level', value.class ? String(value.class.level) : 'None' ],
				[ 'Stamina', `${summary.stamina} / ${summary.staminaMax}${temporary}` ],
				[ 'Recoveries', `${summary.recoveries} / ${summary.recoveriesMax}` ],
				[ 'Surges', String(summary.surges) ],
				[ 'Heroic resource', summary.resource ? `${summary.resource.name} ${summary.resource.value}` : 'None' ],
				[ 'Conditions', summary.conditions.map(HeroRestoreLogic.describeCondition).sort().join(', ') || 'None' ]
			];
		} catch {
			return null;
		}
	};

	// HeroLogic skips any part of a hero whose features it can't read, such as a class with none, which would
	// show as 0 maximum stamina. This reads the same parts (see HeroLogic.getFeatures), and throws instead.
	private static checkFeatures = (hero: Hero) => {
		const level = hero.class?.level || 1;
		const mode = hero.state.tutorialMode;
		if (hero.ancestry) {
			FeatureLogic.getFeaturesFromAncestry(hero.ancestry, level, mode);
		}
		if (hero.culture) {
			FeatureLogic.getFeaturesFromCulture(hero.culture, level, mode);
		}
		if (hero.career) {
			FeatureLogic.getFeaturesFromCareer(hero.career, level, mode);
		}
		if (hero.class) {
			FeatureLogic.getFeaturesFromClass(hero.class, level, mode);
		}
		if (hero.complication) {
			FeatureLogic.getFeaturesFromComplication(hero.complication, level, mode);
		}
		FeatureLogic.getFeaturesFromCustomization(hero, mode);
		hero.state.titles.forEach(title => FeatureLogic.getFeaturesFromTitle(title, level, mode));
		hero.state.inventory.forEach(item => FeatureLogic.getFeaturesFromItem(item, level, mode));
	};

	// HeroSummaryLogic shows a missing number as 0, which would look like real data here
	private static isComplete = (value: unknown): value is Hero => {
		if (!isObject(value) || (typeof value.name !== 'string') || !isObject(value.state)) {
			return false;
		}
		const { staminaDamage, staminaTemp, recoveriesUsed, surges, conditions } = value.state;
		const heroClass = value.class;
		return [ staminaDamage, staminaTemp, recoveriesUsed, surges ].every(isNumber)
			&& Array.isArray(conditions)
			&& conditions.every(condition => isObject(condition) && (typeof condition.type === 'string'))
			&& ((heroClass === null) || (isObject(heroClass) && (typeof heroClass.name === 'string') && isNumber(heroClass.level)));
	};

	private static describeCondition = (condition: Condition) => {
		const named = (condition.type === ConditionType.Custom) || (condition.type === ConditionType.Quick);
		return (named && condition.text) ? condition.text : condition.type;
	};
}
