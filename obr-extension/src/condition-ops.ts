import { CONDITION_TYPES, conditionName, needsText, newCondition } from './conditions.ts';
import { CONDITIONS_KEY } from './keys.ts';
import type { SummaryCondition } from './summary.ts';
import { readLink } from './links.ts';

// Conditions on any token, linked or not, and what a change to a selection of tokens means (decisions.md
// "Conditions UI: in-menu chips and an overview"):
// - a linked token's conditions are its hero's (LINK_KEY), changed by a patch to the hero;
// - any other token's are its own (CONDITIONS_KEY), changed by writing the token.
// No SDK here, so it can be tested.

// The conditions with a chip of their own: Draw Steel's nine, not custom or quick ones
export const STANDARD_TYPES: readonly string[] = CONDITION_TYPES.filter(type => !needsText(type));

// Class conditions with a chip of their own (the Censor's Judged, the Tactician's Marked) and the quick
// condition Forge Steel's own Add Condition menu offers. Each is a Quick Condition named by its text, as Forge
// Steel makes it, and always lasts until removed, whatever the Ends switch says.
export const QUICK_CONDITIONS: readonly string[] = [ 'Judged', 'Marked', 'Surprised' ];

export const CHIPS: readonly string[] = [ ...STANDARD_TYPES, ...QUICK_CONDITIONS ];

export const isQuickChip = (chip: string) => QUICK_CONDITIONS.includes(chip);

export interface ConditionToken {
	id: string;
	name: string;
	// The hero it's linked to, or null for a token with its own conditions
	heroId: string | null;
	conditions: SummaryCondition[];
}

// A token's own conditions, as written under CONDITIONS_KEY
export const readOwnConditions = (value: unknown): SummaryCondition[] => {
	if (!Array.isArray(value)) {
		return [];
	}
	return value
		.filter((c): c is Record<string, unknown> => (typeof c === 'object') && (c !== null) && (typeof (c as Record<string, unknown>).id === 'string'))
		.map(c => ({
			id: c.id as string,
			type: typeof c.type === 'string' ? c.type : '',
			text: typeof c.text === 'string' ? c.text : '',
			ends: typeof c.ends === 'string' ? c.ends : ''
		}));
};

export const conditionToken = (item: { id: string, name: string, metadata: Record<string, unknown> }): ConditionToken => {
	const link = readLink(item.metadata);
	return {
		id: item.id,
		name: item.name,
		heroId: link?.heroId ?? null,
		conditions: link ? link.conditions : readOwnConditions(item.metadata[CONDITIONS_KEY])
	};
};

export type ChipState = 'all' | 'some' | 'none';

// Whether a condition is the chip's: a standard chip by type; a quick chip by name, so a custom condition typed
// by hand ("judged") counts too
export const onChip = (condition: SummaryCondition, chip: string) => {
	if (!isQuickChip(chip)) {
		return condition.type === chip;
	}
	return needsText(condition.type) && (conditionName(condition).toLowerCase() === chip.toLowerCase());
};

const hasChip = (conditions: SummaryCondition[], chip: string) => conditions.some(c => onChip(c, chip));

// Whether every, some or none of the tokens has the chip's condition
export const chipState = (tokens: ConditionToken[], chip: string): ChipState => {
	const count = tokens.filter(token => hasChip(token.conditions, chip)).length;
	if ((count === 0) || (tokens.length === 0)) {
		return 'none';
	}
	return count === tokens.length ? 'all' : 'some';
};

export const chipStates = (tokens: ConditionToken[]) => new Map(CHIPS.map(chip => [ chip, chipState(tokens, chip) ]));

export type ConditionOp =
	// A chip (a standard type or a quick condition's name): if every token has it, remove it from all of them;
	// otherwise add it to those without it. A quick chip ignores ends.
	| { kind: 'toggle', type: string, ends: string }
	// Any condition, custom and quick ones included, to every token
	| { kind: 'add', type: string, ends: string, text: string }
	// One condition from one token
	| { kind: 'remove', tokenId: string, conditionId: string }
	// Every condition that ends this way, from every token (such as clearing End of turn)
	| { kind: 'clear-ends', ends: string };

export interface HeroPatch {
	heroId: string;
	tokenIds: string[];
	add: SummaryCondition[];
	remove: string[];
}

export interface OwnWrite {
	tokenId: string;
	conditions: SummaryCondition[];
}

export type ApplyPlan = { ok: true, heroPatches: HeroPatch[], ownWrites: OwnWrite[] } | { ok: false, problem: string };

// The tokens to change, grouped: one group per hero (however many of its tokens are there), one per other token
interface Group {
	heroId: string | null;
	tokenIds: string[];
	conditions: SummaryCondition[];
}

const groupTokens = (tokens: ConditionToken[]) => {
	const groups: Group[] = [];
	const byHero = new Map<string, Group>();
	tokens.forEach(token => {
		if (token.heroId === null) {
			groups.push({ heroId: null, tokenIds: [ token.id ], conditions: token.conditions });
			return;
		}
		const known = byHero.get(token.heroId);
		if (known) {
			known.tokenIds.push(token.id);
			return;
		}
		const group = { heroId: token.heroId, tokenIds: [ token.id ], conditions: token.conditions };
		byHero.set(token.heroId, group);
		groups.push(group);
	});
	return groups;
};

// What to send and write so the change applies to every token. Each new condition gets its own id.
export const planApply = (op: ConditionOp, tokens: ConditionToken[], newId: () => string): ApplyPlan => {
	const groups = groupTokens(tokens);
	const changes: { group: Group, add: SummaryCondition[], remove: string[] }[] = [];

	// The condition a toggle adds, as newCondition takes it
	const chipCondition = (chip: string, ends: string) => (isQuickChip(chip) ? { type: 'Quick Condition', ends: 'Until removed', text: chip } : { type: chip, ends: ends, text: '' });
	const toMake = op.kind === 'toggle' ? chipCondition(op.type, op.ends) : (op.kind === 'add' ? op : null);
	if (toMake) {
		if ((op.kind === 'toggle') && !CHIPS.includes(op.type)) {
			return { ok: false, problem: 'Pick a condition.' };
		}
		const check = newCondition(toMake.type, toMake.ends, toMake.text, 'check');
		if (!check.ok) {
			return { ok: false, problem: check.problem };
		}
	}
	const make = () => {
		const made = newCondition(toMake!.type, toMake!.ends, toMake!.text, newId());
		return made.ok ? [ made.condition ] : [];
	};

	const removeAll = (op.kind === 'toggle') && (chipState(tokens, op.type) === 'all');
	groups.forEach(group => {
		let add: SummaryCondition[] = [];
		let remove: string[] = [];
		switch (op.kind) {
			case 'toggle':
				if (removeAll) {
					remove = group.conditions.filter(c => onChip(c, op.type)).map(c => c.id);
				} else if (!hasChip(group.conditions, op.type)) {
					add = make();
				}
				break;
			case 'add':
				add = make();
				break;
			case 'remove':
				if (group.tokenIds.includes(op.tokenId) && group.conditions.some(c => c.id === op.conditionId)) {
					remove = [ op.conditionId ];
				}
				break;
			case 'clear-ends':
				remove = group.conditions.filter(c => c.ends === op.ends).map(c => c.id);
				break;
		}
		if ((add.length > 0) || (remove.length > 0)) {
			changes.push({ group: group, add: add, remove: remove });
		}
	});

	return {
		ok: true,
		heroPatches: changes
			.filter(change => change.group.heroId !== null)
			.map(change => ({ heroId: change.group.heroId!, tokenIds: change.group.tokenIds, add: change.add, remove: change.remove })),
		ownWrites: changes
			.filter(change => change.group.heroId === null)
			.map(change => ({
				tokenId: change.group.tokenIds[0],
				conditions: [ ...change.group.conditions.filter(c => !change.remove.includes(c.id)), ...change.add ]
			}))
	};
};
