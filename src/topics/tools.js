'use strict';

const _ = require('lodash');
const winston = require('winston');

const db = require('../database');
const topics = require('.');
const categories = require('../categories');
const user = require('../user');
const plugins = require('../plugins');
const privileges = require('../privileges');
const utils = require('../utils');


module.exports = function (Topics) {
	const topicTools = {};
	Topics.tools = topicTools;

	topicTools.delete = async function (tid, uid) {
		return await toggleDelete(tid, uid, true);
	};

	topicTools.restore = async function (tid, uid) {
		return await toggleDelete(tid, uid, false);
	};

	async function toggleDelete(tid, uid, isDelete) {
		const topicData = await Topics.getTopicData(tid);
		if (!topicData) {
			throw new Error('[[error:no-topic]]');
		}
		// Scheduled topics can only be purged
		if (topicData.scheduled) {
			throw new Error('[[error:invalid-data]]');
		}
		const canDelete = await privileges.topics.canDelete(tid, uid);

		const hook = isDelete ? 'delete' : 'restore';
		const data = await plugins.hooks.fire(`filter:topic.${hook}`, { topicData: topicData, uid: uid, isDelete: isDelete, canDelete: canDelete, canRestore: canDelete });

		if ((!data.canDelete && data.isDelete) || (!data.canRestore && !data.isDelete)) {
			throw new Error('[[error:no-privileges]]');
		}
		if (data.topicData.deleted && data.isDelete) {
			throw new Error('[[error:topic-already-deleted]]');
		} else if (!data.topicData.deleted && !data.isDelete) {
			throw new Error('[[error:topic-already-restored]]');
		}
		if (data.isDelete) {
			await Topics.delete(data.topicData.tid, data.uid);
		} else {
			await Topics.restore(data.topicData.tid);
		}
		const events = await Topics.events.log(tid, { type: isDelete ? 'delete' : 'restore', uid });

		data.topicData.deleted = data.isDelete ? 1 : 0;

		if (data.isDelete) {
			plugins.hooks.fire('action:topic.delete', { topic: data.topicData, uid: data.uid });
		} else {
			plugins.hooks.fire('action:topic.restore', { topic: data.topicData, uid: data.uid });
		}
		const userData = await user.getUserFields(data.uid, ['username', 'userslug']);
		return {
			tid: data.topicData.tid,
			cid: data.topicData.cid,
			isDelete: data.isDelete,
			uid: data.uid,
			user: userData,
			events,
		};
	}

	topicTools.purge = async function (tid, uid) {
		const topicData = await Topics.getTopicData(tid);
		if (!topicData) {
			throw new Error('[[error:no-topic]]');
		}
		const canPurge = await privileges.topics.canPurge(tid, uid);
		if (!canPurge) {
			throw new Error('[[error:no-privileges]]');
		}

		await Topics.purgePostsAndTopic(tid, uid);
		return { tid: tid, cid: topicData.cid, uid: uid };
	};

	topicTools.lock = async function (tid, uid) {
		return await toggleLock(tid, uid, true);
	};

	topicTools.unlock = async function (tid, uid) {
		return await toggleLock(tid, uid, false);
	};

	async function toggleLock(tid, uid, lock) {
		const topicData = await Topics.getTopicFields(tid, ['tid', 'uid', 'cid']);
		if (!topicData || !topicData.cid) {
			throw new Error('[[error:no-topic]]');
		}
		const isAdminOrMod = await privileges.categories.isAdminOrMod(topicData.cid, uid);
		if (!isAdminOrMod) {
			throw new Error('[[error:no-privileges]]');
		}
		await Topics.setTopicField(tid, 'locked', lock ? 1 : 0);
		topicData.events = await Topics.events.log(tid, { type: lock ? 'lock' : 'unlock', uid });
		topicData.isLocked = lock; // deprecate in v2.0
		topicData.locked = lock;

		plugins.hooks.fire('action:topic.lock', { topic: _.clone(topicData), uid: uid });
		return topicData;
	}

	topicTools.pin = async function (tid, uid) {
		return await togglePin(tid, uid, true);
	};

	topicTools.unpin = async function (tid, uid) {
		return await togglePin(tid, uid, false);
	};

	topicTools.setPinExpiry = async (tid, expiry, uid) => {
		if (isNaN(parseInt(expiry, 10)) || expiry <= Date.now()) {
			throw new Error('[[error:invalid-data]]');
		}

		const topicData = await Topics.getTopicFields(tid, ['tid', 'uid', 'cid']);
		const isAdminOrMod = await privileges.categories.isAdminOrMod(topicData.cid, uid);
		if (!isAdminOrMod) {
			throw new Error('[[error:no-privileges]]');
		}

		await Topics.setTopicField(tid, 'pinExpiry', expiry);
		plugins.hooks.fire('action:topic.setPinExpiry', { topic: _.clone(topicData), uid: uid });
	};

	topicTools.checkPinExpiry = async (tids) => {
		const expiry = (await topics.getTopicsFields(tids, ['pinExpiry'])).map(obj => obj.pinExpiry);
		const now = Date.now();

		tids = await Promise.all(tids.map(async (tid, idx) => {
			if (expiry[idx] && parseInt(expiry[idx], 10) <= now) {
				await togglePin(tid, 'system', false);
				return null;
			}

			return tid;
		}));

		return tids.filter(Boolean);
	};

	async function togglePin(tid, uid, pin) {
		const topicData = await Topics.getTopicData(tid);
		if (!topicData) {
			throw new Error('[[error:no-topic]]');
		}

		if (topicData.scheduled) {
			throw new Error('[[error:cant-pin-scheduled]]');
		}

		if (uid !== 'system' && !await privileges.topics.isAdminOrMod(tid, uid)) {
			throw new Error('[[error:no-privileges]]');
		}

		const promises = [
			Topics.setTopicField(tid, 'pinned', pin ? 1 : 0),
			Topics.events.log(tid, { type: pin ? 'pin' : 'unpin', uid }),
		];
		if (pin) {
			promises.push(db.sortedSetAdd(`cid:${topicData.cid}:tids:pinned`, Date.now(), tid));
			promises.push(db.sortedSetsRemove([
				`cid:${topicData.cid}:tids`,
				`cid:${topicData.cid}:tids:create`,
				`cid:${topicData.cid}:tids:posts`,
				`cid:${topicData.cid}:tids:votes`,
				`cid:${topicData.cid}:tids:views`,
			], tid));
		} else {
			promises.push(db.sortedSetRemove(`cid:${topicData.cid}:tids:pinned`, tid));
			promises.push(Topics.deleteTopicField(tid, 'pinExpiry'));
			promises.push(db.sortedSetAddBulk([
				[`cid:${topicData.cid}:tids`, topicData.lastposttime, tid],
				[`cid:${topicData.cid}:tids:create`, topicData.timestamp, tid],
				[`cid:${topicData.cid}:tids:posts`, topicData.postcount, tid],
				[`cid:${topicData.cid}:tids:votes`, parseInt(topicData.votes, 10) || 0, tid],
				[`cid:${topicData.cid}:tids:views`, topicData.viewcount, tid],
			]));
			topicData.pinExpiry = undefined;
			topicData.pinExpiryISO = undefined;
		}

		const results = await Promise.all(promises);

		topicData.isPinned = pin; // deprecate in v2.0
		topicData.pinned = pin;
		topicData.events = results[1];

		plugins.hooks.fire('action:topic.pin', { topic: _.clone(topicData), uid });

		return topicData;
	}

	topicTools.orderPinnedTopics = async function (uid, data) {
		const { tid, order } = data;
		const cid = await Topics.getTopicField(tid, 'cid');

		if (!cid || !tid || !utils.isNumber(order) || order < 0) {
			throw new Error('[[error:invalid-data]]');
		}

		const isAdminOrMod = await privileges.categories.isAdminOrMod(cid, uid);
		if (!isAdminOrMod) {
			throw new Error('[[error:no-privileges]]');
		}

		const pinnedTids = await db.getSortedSetRange(`cid:${cid}:tids:pinned`, 0, -1);
		const currentIndex = pinnedTids.indexOf(String(tid));
		if (currentIndex === -1) {
			return;
		}
		const newOrder = pinnedTids.length - order - 1;
		// moves tid to index order in the array
		if (pinnedTids.length > 1) {
			pinnedTids.splice(Math.max(0, newOrder), 0, pinnedTids.splice(currentIndex, 1)[0]);
		}

		await db.sortedSetAdd(
			`cid:${cid}:tids:pinned`,
			pinnedTids.map((tid, index) => index),
			pinnedTids
		);
	};

	topicTools.move = async function (tid, data) {
		const cid = utils.isNumber(data.cid) ? parseInt(data.cid, 10) : data.cid;
		const topicData = await Topics.getTopicData(tid);
		if (!topicData) {
			throw new Error('[[error:no-topic]]');
		}
		if (cid === topicData.cid) {
			throw new Error('[[error:cant-move-topic-to-same-category]]');
		}
		if (data.uid !== 'system' && (!utils.isNumber(cid) || !utils.isNumber(topicData.cid))) {
			throw new Error('[[error:cant-move-topic-to-from-remote-categories]]');
		}

		const oldCid = topicData.cid;
		const tags = await Topics.getTopicTags(tid);

		const oldSortedSets = [
			`cid:${oldCid}:tids`,
			`cid:${oldCid}:tids:create`,
			`cid:${oldCid}:tids:pinned`,
			`cid:${oldCid}:tids:posts`,
			`cid:${oldCid}:tids:votes`,
			`cid:${oldCid}:tids:views`,
			`cid:${oldCid}:tids:lastposttime`,
			`cid:${oldCid}:recent_tids`,
			`cid:${oldCid}:uid:${topicData.uid}:tids`,
			...tags.map(tag => `cid:${oldCid}:tag:${tag}:topics`),
		];

		const oldScores = await db.sortedSetsScore(oldSortedSets, tid);

		topicData.postcount = topicData.postcount || 0;
		const votes = topicData.upvotes - topicData.downvotes;
		const now = Date.now();

		const newSortedSets = [
			[`cid:${cid}:tids:lastposttime`, topicData.lastposttime, tid],
			[`cid:${cid}:uid:${topicData.uid}:tids`, topicData.timestamp, tid],
			[`cid:${cid}:recent_tids`, now, tid],
			...tags.map(tag => [`cid:${cid}:tag:${tag}:topics`, topicData.timestamp, tid]),
		];
		if (topicData.pinned) {
			newSortedSets.push([`cid:${cid}:tids:pinned`, now, tid]);
		} else {
			newSortedSets.push([`cid:${cid}:tids`, topicData.lastposttime, tid]);
			newSortedSets.push([`cid:${cid}:tids:create`, topicData.timestamp, tid]);
			newSortedSets.push([`cid:${cid}:tids:posts`, topicData.postcount, tid]);
			newSortedSets.push([`cid:${cid}:tids:votes`, votes, tid]);
			newSortedSets.push([`cid:${cid}:tids:views`, topicData.viewcount, tid]);
		}

		const newSortedSetsRemoveBulk = newSortedSets.map(([key, score, value]) => [key, value]);

		const rollback = [];
		const rollbackErrors = [];
		let phase = 'init';

		try {
			phase = 'add-new-sorted-sets';
			await db.sortedSetAddBulk(newSortedSets);
			rollback.push({
				name: 'remove-new-sorted-sets',
				fn: async () => {
					await db.sortedSetRemoveBulk(newSortedSetsRemoveBulk);
				},
			});

			phase = 'move-recent-replies';
			await categories.moveRecentReplies(tid, oldCid, cid);
			rollback.push({
				name: 'move-recent-replies-reverse',
				fn: async () => {
					await categories.moveRecentReplies(tid, cid, oldCid);
				},
			});

			phase = 'remove-old-sorted-sets';
			await db.sortedSetsRemove(oldSortedSets, tid);
			rollback.push({
				name: 'restore-old-sorted-sets',
				fn: async () => {
					const validSets = [];
					const validScores = [];
					for (let i = 0; i < oldSortedSets.length; i += 1) {
						if (oldScores[i] !== null && oldScores[i] !== undefined) {
							validSets.push(oldSortedSets[i]);
							validScores.push(oldScores[i]);
						}
					}
					if (validSets.length) {
						await db.sortedSetsAdd(validSets, validScores, tid);
					}
				},
			});

			phase = 'update-topic-hash';
			await Topics.setTopicFields(tid, {
				cid: cid,
				oldCid: oldCid,
			});
			rollback.push({
				name: 'restore-topic-hash',
				fn: async () => {
					await Topics.setTopicFields(tid, {
						cid: oldCid,
						oldCid: undefined,
					});
				},
			});

			phase = 'update-category-tags-count';
			await Topics.updateCategoryTagsCount([oldCid, cid], tags);
			rollback.push({
				name: 'reverse-category-tags-count',
				fn: async () => {
					await Topics.updateCategoryTagsCount([cid, oldCid], tags);
				},
			});

			phase = 'log-event';
			await Topics.events.log(tid, { type: 'move', uid: data.uid, fromCid: oldCid });

			phase = 'update-stats';
			await categories.onTopicsMoved([oldCid, cid]);

			phase = 'update-recent';
			await Topics.updateRecent(tid, topicData.lastposttime);
		} catch (err) {
			for (let i = rollback.length - 1; i >= 0; i -= 1) {
				const step = rollback[i];
				try {
					await step.fn();
				} catch (rollbackErr) {
					rollbackErr.rollbackStep = step.name;
					rollbackErr.rollbackIndex = i;
					rollbackErr.failedPhase = phase;
					rollbackErrors.push(rollbackErr);
					winston.warn(`[topicTools.move] rollback step "${step.name}" (${i}) failed during phase "${phase}": ${rollbackErr.message}`);
				}
			}

			if (rollbackErrors.length) {
				const moveErr = new Error(`topic move failed during phase "${phase}": ${err.message}. ${rollbackErrors.length} rollback step(s) also failed.`);
				moveErr.phase = phase;
				moveErr.cause = err;
				moveErr.rollbackErrors = rollbackErrors;
				Error.captureStackTrace(moveErr, topicTools.move);
				throw moveErr;
			}

			err.phase = phase;
			throw err;
		}

		const hookData = _.clone(data);
		hookData.fromCid = oldCid;
		hookData.toCid = cid;
		hookData.tid = tid;

		plugins.hooks.fire('action:topic.move', hookData);

		return {
			tid: tid,
			fromCid: oldCid,
			toCid: cid,
			uid: data.uid,
			topicUid: topicData.uid,
			mainPid: topicData.mainPid,
			deleted: topicData.deleted,
		};
	};

	topicTools.share = async function (tid, uid, timestamp = Date.now()) {
		const set = `uid:${uid}:shares`;
		const shared = await db.isSortedSetMember(set, tid);
		if (shared) {
			return;
		}

		await Promise.all([
			Topics.events.log(tid, { type: 'share', uid: uid }),
			db.sortedSetAdd(set, timestamp, tid),
		]);
	};
};
