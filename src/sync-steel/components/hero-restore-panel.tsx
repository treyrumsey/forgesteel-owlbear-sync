import { Alert, Button, List, Modal, Select, Space, Spin, notification } from 'antd';
import { GmSeat, HeroCopyRef, HeroRevision, RejectedSave, SyncSteelDeviceApi } from '@/sync-steel/api/sync-steel-api';
import { HeroComparison, HeroRestoreLogic } from '@/sync-steel/logic/hero-restore-logic';
import { useEffect, useState } from 'react';
import { Expander } from '@/components/controls/expander/expander';
import { SyncSteelFiles } from '@/sync-steel/logic/sync-steel-files';

interface Props {
	api: SyncSteelDeviceApi;
	seats: GmSeat[];
	onRestored: () => Promise<void>;
}

interface History {
	heroId: string;
	revisions: HeroRevision[];
	rejected: RejectedSave[];
}

const ComparisonTable = (props: { comparison: HeroComparison }) => {
	if (props.comparison.problem) {
		return <Alert type='warning' showIcon={true} title={props.comparison.problem} description='You can still restore this version, but check the hero afterwards.' />;
	}

	return (
		<table className='sync-steel-comparison'>
			<thead>
				<tr>
					<td />
					<th scope='col'>Now</th>
					<th scope='col'>Restored</th>
				</tr>
			</thead>
			<tbody>
				{
					props.comparison.rows.map(row => (
						<tr key={row.label} className={row.changed ? 'sync-steel-changed' : ''}>
							<th scope='row'>{row.label}</th>
							<td>{row.current}</td>
							<td>{row.copy}</td>
						</tr>
					))
				}
			</tbody>
		</table>
	);
};

// Goes back to an earlier version of one hero, or recovers a save the server rejected. The GM always compares it
// with the current hero first.
export const SyncSteelHeroRestorePanel = (props: Props) => {
	const { api, seats } = props;
	const [ notify, notifyContext ] = notification.useNotification();
	const [ modal, modalContext ] = Modal.useModal();
	const [ selectedId, setSelectedId ] = useState<string | null>(null);
	const [ history, setHistory ] = useState<History | null>(null);
	const [ error, setError ] = useState<string | null>(null);
	const [ loads, setLoads ] = useState<number>(0);
	const [ busy, setBusy ] = useState<string | null>(null);

	// The selected hero may have been deleted since
	const hero = seats.flatMap(seat => seat.heroes).find(h => h.id === selectedId);
	const heroId = hero?.id ?? null;

	useEffect(() => {
		if (!heroId) {
			return;
		}
		// An answer for a hero that's no longer selected, or an earlier load, is ignored
		let ignore = false;
		Promise.all([ api.listHeroRevisions(heroId), api.listRejectedSaves(heroId) ]).then(
			([ revisions, rejected ]) => {
				if (!ignore) {
					setHistory({ heroId: heroId, revisions: revisions, rejected: rejected });
					setError(null);
				}
			},
			e => {
				if (!ignore) {
					setError(e instanceof Error ? e.message : String(e));
				}
			}
		);
		return () => {
			ignore = true;
		};
	}, [ api, heroId, loads ]);

	const load = () => {
		setError(null);
		setLoads(n => n + 1);
	};

	const select = (id: string) => {
		setError(null);
		setHistory(null);
		setSelectedId(id);
	};

	const compare = async (id: string, name: string, key: string, ref: HeroCopyRef, version: string) => {
		setBusy(key);
		try {
			const [ current, copy ] = await Promise.all([ api.getHero(id), api.getHeroCopy(id, ref) ]);
			const comparison = HeroRestoreLogic.compare(current, copy);
			const confirmed = await modal.confirm({
				title: `Restore ${name}?`,
				width: 560,
				content: (
					<Space orientation='vertical' style={{ width: '100%' }}>
						<div className='ds-text'>{version}</div>
						<ComparisonTable comparison={comparison} />
						<div className='ds-text'>
							Restoring replaces the whole hero, including notes, inventory and abilities{comparison.problem ? '' : ', not just what\'s listed here'}. The current version stays in the hero's history.
						</div>
					</Space>
				),
				okText: 'Restore'
			});
			if (!confirmed) {
				return;
			}
			const result = await api.restoreHero(id, ref);
			if (result.changed) {
				notify.success({ title: `${name} restored`, description: 'The player\'s and GM\'s connected devices now show this version.', placement: 'top' });
			} else {
				notify.info({ title: 'Nothing to restore', description: `${name} already matches this version.`, placement: 'top' });
			}
			load();
			await props.onRestored();
		} catch (e) {
			notify.error({ title: 'That didn\'t work', description: e instanceof Error ? e.message : String(e), placement: 'top' });
		} finally {
			setBusy(null);
		}
	};

	const renderItem = (key: string, ref: HeroCopyRef, title: string, details: string[], version: string) => (
		<List.Item
			actions={hero
				? [
					<Button key='compare' size='small' loading={busy === key} disabled={(busy !== null) && (busy !== key)} onClick={() => compare(hero.id, hero.name, key, ref, version)}>Compare…</Button>
				]
				: []}
		>
			<Space orientation='vertical' size={0}>
				<span>{title}</span>
				{details.map(line => <span key={line} className='ds-text dimmed-text'>{line}</span>)}
			</Space>
		</List.Item>
	);

	const getHistory = () => {
		if (!hero) {
			return null;
		}
		if (error) {
			return <Alert type='error' showIcon={true} title={'Couldn\'t load this hero\'s history'} description={error} action={<Button onClick={load}>Retry</Button>} />;
		}
		if (!history || (history.heroId !== hero.id)) {
			return <Spin />;
		}

		const others = HeroRestoreLogic.getOtherRevisions(history.revisions);
		return (
			<Space orientation='vertical' style={{ width: '100%' }} size='middle'>
				<div>
					<div className='ds-text'><b>Restore points</b>: the hero as it was before each of the last 3 days it changed. Late-night games count as one day.</div>
					<List
						size='small'
						dataSource={HeroRestoreLogic.getRestorePoints(history.revisions)}
						locale={{ emptyText: 'None yet. The first is kept when this hero changes on a new day.' }}
						rowKey='rev'
						renderItem={revision => {
							const title = `Before ${HeroRestoreLogic.describeDay(revision.restorePointFor as string)}`;
							return renderItem(`rev-${revision.rev}`, { rev: revision.rev }, title, [ `Last changed ${SyncSteelFiles.formatDate(revision.createdAt)}` ], `${title}. Last changed ${SyncSteelFiles.formatDate(revision.createdAt)}.`);
						}}
					/>
				</div>
				<div>
					<div className='ds-text'><b>Saves that weren't applied</b>: the server couldn't safely combine these with newer changes, so it kept the last few. Restoring one also replaces any changes made since.</div>
					<List
						size='small'
						dataSource={history.rejected}
						locale={{ emptyText: 'None' }}
						rowKey='id'
						renderItem={save => {
							const title = SyncSteelFiles.formatDate(save.createdAt);
							const writer = HeroRestoreLogic.describeWriter(save, seats);
							return renderItem(`rejected-${save.id}`, { rejectedId: save.id }, title, [ `From ${writer}`, HeroRestoreLogic.describeRejection(save) ], `The save from ${writer} that wasn't applied at ${title}.`);
						}}
					/>
				</div>
				<Expander title='More history'>
					<List
						size='small'
						dataSource={others}
						locale={{ emptyText: 'No earlier versions' }}
						pagination={{ pageSize: 10, size: 'small', hideOnSinglePage: true, showSizeChanger: false }}
						rowKey='rev'
						renderItem={revision => {
							const title = SyncSteelFiles.formatDate(revision.createdAt);
							return renderItem(`rev-${revision.rev}`, { rev: revision.rev }, title, [ HeroRestoreLogic.describeRevision(revision, seats) ], `The version from ${title}.`);
						}}
					/>
				</Expander>
			</Space>
		);
	};

	const options = seats
		.filter(seat => seat.heroes.length > 0)
		.map(seat => ({ label: seat.name, title: seat.name, options: seat.heroes.map(h => ({ label: h.name || 'Unnamed hero', value: h.id })) }));

	return (
		<Space orientation='vertical' style={{ width: '100%' }} size='middle'>
			<div className='ds-text'>
				Go back to an earlier version of one hero. Nothing else in the room changes, and you can compare it with the current hero first.
			</div>
			{
				options.length === 0 ?
					<div className='ds-text dimmed-text'>No heroes in the room yet.</div>
					:
					<Select style={{ width: '100%' }} placeholder='Choose a hero' aria-label='Hero to restore' options={options} value={heroId} onChange={select} />
			}
			{getHistory()}
			{notifyContext}
			{modalContext}
		</Space>
	);
};
