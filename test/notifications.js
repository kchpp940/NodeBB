'use strict';


const assert = require('assert');
const nconf = require('nconf');
const util = require('util');

const db = require('./mocks/databasemock');
const meta = require('../src/meta');
const user = require('../src/user');
const topics = require('../src/topics');
const categories = require('../src/categories');
const notifications = require('../src/notifications');
const socketNotifications = require('../src/socket.io/notifications');
const api = require('../src/api');

const sleep = util.promisify(setTimeout);

describe('Notifications', () => {
	let uid;
	let notification;

	before(async () => {
		uid = await user.create({ username: 'poster' });
	});

	it('should fail to create notification without a nid', (done) => {
		notifications.create({}, (err) => {
			assert.equal(err.message, '[[error:no-notification-id]]');
			done();
		});
	});

	it('should create a notification', (done) => {
		notifications.create({
			bodyShort: 'bodyShort',
			nid: 'notification_id',
			path: '/notification/path',
			pid: 1,
		}, (err, _notification) => {
			notification = _notification;
			assert.ifError(err);
			assert(notification);
			db.exists(`notifications:${notification.nid}`, (err, exists) => {
				assert.ifError(err);
				assert(exists);
				db.isSortedSetMember('notifications', notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert(isMember);
					done();
				});
			});
		});
	});

	it('should create a notification with a custom icon', async () => {
		const nid = 'custom-icon-notification';
		await notifications.create({
			nid: nid,
			bodyShort: 'Notification with custom icon',
			icon: 'fa-solid fa-bell',
		});
		const notifData = await notifications.get(nid);
		assert.strictEqual(notifData.user, undefined);
		assert.strictEqual(notifData.icon, 'fa-solid fa-bell');
	});

	it('should create a notification with a user icon/bgColor', async () => {
		const uid = await user.create({ username: 'iconuser' });
		const nid = 'user-icon-notification';
		await notifications.create({
			nid: nid,
			bodyShort: 'Notification with user icon',
			from: uid,
		});
		const notifData = await notifications.get(nid);
		assert.strictEqual(notifData.icon, undefined);
		assert.strictEqual(notifData.user['icon:text'], 'I');
		assert(notifData.user['icon:bgColor'].length === 7 &&
			notifData.user['icon:bgColor'].startsWith('#'));
	});

	it('should return null if pid is same and importance is lower', (done) => {
		notifications.create({
			bodyShort: 'bodyShort',
			nid: 'notification_id',
			path: '/notification/path',
			pid: 1,
			importance: 1,
		}, (err, notification) => {
			assert.ifError(err);
			assert.strictEqual(notification, null);
			done();
		});
	});

	it('should get empty array', (done) => {
		notifications.getMultiple(null, (err, data) => {
			assert.ifError(err);
			assert(Array.isArray(data));
			assert.equal(data.length, 0);
			done();
		});
	});

	it('should get notifications', (done) => {
		notifications.getMultiple([notification.nid], (err, notificationsData) => {
			assert.ifError(err);
			assert(Array.isArray(notificationsData));
			assert(notificationsData[0]);
			assert.equal(notification.nid, notificationsData[0].nid);
			done();
		});
	});

	it('should do nothing', (done) => {
		notifications.push(null, [], (err) => {
			assert.ifError(err);
			notifications.push({ nid: null }, [], (err) => {
				assert.ifError(err);
				notifications.push(notification, [], (err) => {
					assert.ifError(err);
					done();
				});
			});
		});
	});

	it('should push a notification to uid', (done) => {
		notifications.push(notification, [uid], (err) => {
			assert.ifError(err);
			setTimeout(() => {
				db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert(isMember);
					done();
				});
			}, 2000);
		});
	});

	it('should push a notification to a group', (done) => {
		notifications.pushGroup(notification, 'registered-users', (err) => {
			assert.ifError(err);
			setTimeout(() => {
				db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert(isMember);
					done();
				});
			}, 2000);
		});
	});

	it('should push a notification to groups', (done) => {
		notifications.pushGroups(notification, ['registered-users', 'administrators'], (err) => {
			assert.ifError(err);
			setTimeout(() => {
				db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert(isMember);
					done();
				});
			}, 2000);
		});
	});

	it('should not mark anything with invalid uid', (done) => {
		socketNotifications.markRead({ uid: null }, null, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should error if notification does not exist when marking read', (done) => {
		socketNotifications.markRead({ uid: uid }, 'nonexistent_nid_12345', (err) => {
			assert.equal(err.message, '[[error:no-notification]]');
			done();
		});
	});

	it('should mark a notification read', (done) => {
		socketNotifications.markRead({ uid: uid }, notification.nid, (err) => {
			assert.ifError(err);
			db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
				assert.ifError(err);
				assert.equal(isMember, false);
				db.isSortedSetMember(`uid:${uid}:notifications:read`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert.equal(isMember, true);
					done();
				});
			});
		});
	});

	it('should error if marking read a notification not owned by user', async () => {
		const otherUid = await user.create({ username: 'otheruser_read_test' });
		const otherNotif = await notifications.create({
			bodyShort: 'other user notif read',
			nid: 'other_user_notif_read_nid_' + Date.now(),
			path: '/notification/path',
		});
		await notifications.push(otherNotif, [otherUid]);
		await sleep(2000);
		await assert.rejects(
			notifications.markRead(otherNotif.nid, uid),
			{ message: '[[error:no-notification]]' }
		);
	});

	it('should not error when marking an already-read notification', async () => {
		const testNotif = await notifications.create({
			bodyShort: 'test notif for idempotent read',
			nid: 'test_idempotent_read_' + Date.now(),
			path: '/test/path',
		});
		await notifications.push(testNotif, [uid]);
		await sleep(2000);
		await notifications.markRead(testNotif.nid, uid);
		await notifications.markRead(testNotif.nid, uid);
	});

	it('should not mark anything with invalid uid or nid', (done) => {
		socketNotifications.markUnread({ uid: null }, null, (err) => {
			assert.ifError(err);
			socketNotifications.markUnread({ uid: uid }, null, (err) => {
				assert.ifError(err);
				done();
			});
		});
	});

	it('should error if notification does not exist', (done) => {
		socketNotifications.markUnread({ uid: uid }, 123123, (err) => {
			assert.equal(err.message, '[[error:no-notification]]');
			done();
		});
	});

	it('should error if marking unread a notification not owned by user', async () => {
		const otherUid = await user.create({ username: 'otheruser_unread_test' });
		const otherNotif = await notifications.create({
			bodyShort: 'other user notif',
			nid: 'other_user_notif_nid',
			path: '/notification/path',
		});
		await notifications.push(otherNotif, [otherUid]);
		await sleep(2000);
		await assert.rejects(
			notifications.markUnread(otherNotif.nid, uid),
			{ message: '[[error:no-notification]]' }
		);
	});

	it('should mark a notification unread', (done) => {
		socketNotifications.markUnread({ uid: uid }, notification.nid, (err) => {
			assert.ifError(err);
			db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
				assert.ifError(err);
				assert.equal(isMember, true);
				db.isSortedSetMember(`uid:${uid}:notifications:read`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert.equal(isMember, false);
					socketNotifications.getCount({ uid: uid }, null, (err, count) => {
						assert.ifError(err);
						assert.equal(count, 1);
						done();
					});
				});
			});
		});
	});

	it('should not error when marking an already-unread notification', async () => {
		const testNotif = await notifications.create({
			bodyShort: 'test notif for idempotent unread',
			nid: 'test_idempotent_unread_' + Date.now(),
			path: '/test/path',
		});
		await notifications.push(testNotif, [uid]);
		await sleep(2000);
		await notifications.markUnread(testNotif.nid, uid);
		await notifications.markUnread(testNotif.nid, uid);
	});

	it('should mark all notifications read', (done) => {
		socketNotifications.markAllRead({ uid: uid }, null, (err) => {
			assert.ifError(err);
			db.isSortedSetMember(`uid:${uid}:notifications:unread`, notification.nid, (err, isMember) => {
				assert.ifError(err);
				assert.equal(isMember, false);
				db.isSortedSetMember(`uid:${uid}:notifications:read`, notification.nid, (err, isMember) => {
					assert.ifError(err);
					assert.equal(isMember, true);
					done();
				});
			});
		});
	});

	it('should not do anything', (done) => {
		socketNotifications.markAllRead({ uid: 1000 }, null, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should error if not logged in when marking all read', (done) => {
		socketNotifications.markAllRead({ uid: 0 }, null, (err) => {
			assert.equal(err.message, '[[error:no-privileges]]');
			done();
		});
	});

	it('should error if invalid filter is provided to markAllRead', (done) => {
		socketNotifications.markAllRead({ uid: uid }, { filter: 'nonexistent_filter_type' }, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should error if whitespace-only filter is provided to markAllRead', (done) => {
		socketNotifications.markAllRead({ uid: uid }, { filter: '   ' }, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should return full result { marked, orphans } from markAllRead', async () => {
		const result = await api.notifications.markAllRead({ uid: uid }, {});
		assert.strictEqual(result.marked, 0);
		assert(Array.isArray(result.orphans));
	});

	it('should return marked=0 when no unread notifications match filter', async () => {
		const followNotif = await notifications.create({
			bodyShort: 'follow notif for zero test',
			nid: 'test_zero_follow_' + Date.now(),
			path: '/test/path',
			type: 'follow',
		});
		await notifications.push(followNotif, [uid]);
		await sleep(2000);

		const result = await api.notifications.markAllRead({ uid: uid }, { filter: 'upvote' });
		assert.strictEqual(result.marked, 0);
		assert(Array.isArray(result.orphans));

		const stillUnread = await db.isSortedSetMember(`uid:${uid}:notifications:unread`, followNotif.nid);
		assert(stillUnread);
	});

	it('should mark all read with valid filter type', async () => {
		const followNotif = await notifications.create({
			bodyShort: 'follow notif',
			nid: 'test_follow_filter_' + Date.now(),
			path: '/test/path',
			type: 'follow',
		});
		const upvoteNotif = await notifications.create({
			bodyShort: 'upvote notif',
			nid: 'test_upvote_filter_' + Date.now(),
			path: '/test/path',
			type: 'upvote',
		});
		await notifications.push(followNotif, [uid]);
		await notifications.push(upvoteNotif, [uid]);
		await sleep(2000);

		const countBefore = await user.notifications.getUnreadCount(uid);
		assert(countBefore >= 2);

		const result = await api.notifications.markAllRead({ uid: uid }, { filter: 'follow' });
		assert.strictEqual(result.marked, 1);

		const countAfter = await user.notifications.getUnreadCount(uid);
		assert.strictEqual(countAfter, countBefore - 1);

		const isUpvoteUnread = await db.isSortedSetMember(`uid:${uid}:notifications:unread`, upvoteNotif.nid);
		assert(isUpvoteUnread);

		const isFollowRead = await db.isSortedSetMember(`uid:${uid}:notifications:read`, followNotif.nid);
		assert(isFollowRead);
	});

	it('should return correct unread count after markAllRead with filter', async () => {
		const n1 = await notifications.create({
			bodyShort: 'upvote 1',
			nid: 'test_count_upvote1_' + Date.now(),
			path: '/test/path',
			type: 'upvote',
		});
		const n2 = await notifications.create({
			bodyShort: 'upvote 2',
			nid: 'test_count_upvote2_' + Date.now(),
			path: '/test/path',
			type: 'upvote',
		});
		await notifications.push(n1, [uid]);
		await notifications.push(n2, [uid]);
		await sleep(2000);

		const countBefore = await user.notifications.getUnreadCount(uid);
		await api.notifications.markAllRead({ uid: uid }, { filter: 'upvote' });

		const countAfter = await user.notifications.getUnreadCount(uid);
		assert.strictEqual(countAfter, countBefore - 2);
	});

	it('should accept notificationType_ prefixed filter in markAllRead', async () => {
		const notif = await notifications.create({
			bodyShort: 'follow prefixed',
			nid: 'test_follow_prefix_' + Date.now(),
			path: '/test/path',
			type: 'follow',
		});
		await notifications.push(notif, [uid]);
		await sleep(2000);

		const result = await api.notifications.markAllRead({ uid: uid }, { filter: 'notificationType_follow' });
		assert.strictEqual(result.marked, 1);
	});

	it('should clean orphan nids during markAllRead and include them in result', async () => {
		const validNotif = await notifications.create({
			bodyShort: 'valid notif for orphan test',
			nid: 'valid_orphan_test_' + Date.now(),
			path: '/test/path',
		});
		const orphanNid = 'orphan_nid_test_' + Date.now();
		await notifications.push(validNotif, [uid]);
		await db.sortedSetAdd(`uid:${uid}:notifications:unread`, Date.now(), orphanNid);
		await sleep(2000);

		const unreadBefore = await db.sortedSetCard(`uid:${uid}:notifications:unread`);
		assert.strictEqual(unreadBefore, 2);

		const result = await notifications.markAllRead(uid);
		assert.strictEqual(result.marked, 1);
		assert(result.orphans.includes(orphanNid));

		const orphanStillExists = await db.isSortedSetMember(`uid:${uid}:notifications:unread`, orphanNid);
		assert.strictEqual(orphanStillExists, false);
	});

	it('should link to the first unread post in a watched topic', async () => {
		const watcherUid = await user.create({ username: 'watcher' });
		const { cid } = await categories.create({
			name: 'Test Category',
			description: 'Test category created by testing script',
		});

		const { topicData } = await topics.post({
			uid: watcherUid,
			cid: cid,
			title: 'Test Topic Title',
			content: 'The content of test topic',
		});
		const { tid } = topicData;

		await topics.follow(tid, watcherUid);

		const { pid } = await topics.reply({
			uid: uid,
			content: 'This is the first reply.',
			tid: tid,
		});

		await topics.reply({
			uid: uid,
			content: 'This is the second reply.',
			tid: tid,
		});
		// notifications are sent asynchronously with a 1 second delay.
		await sleep(3000);
		const notifications = await user.notifications.get(watcherUid);
		assert.equal(notifications.unread.length, 1, 'there should be 1 unread notification');
		assert.equal(`${nconf.get('relative_path')}/post/${pid}`, notifications.unread[0].path, 'the notification should link to the first unread post');
	});

	it('should get notification by nid', (done) => {
		socketNotifications.get({ uid: uid }, { nids: [notification.nid] }, (err, data) => {
			assert.ifError(err);
			assert.equal(data[0].bodyShort, 'bodyShort');
			assert.equal(data[0].nid, 'notification_id');
			assert.equal(data[0].path, `${nconf.get('relative_path')}/notification/path`);
			done();
		});
	});

	it('should get user\'s notifications', (done) => {
		socketNotifications.get({ uid: uid }, {}, (err, data) => {
			assert.ifError(err);
			assert.equal(data.unread.length, 0);
			assert.equal(data.read[0].nid, 'notification_id');
			done();
		});
	});

	it('should error if not logged in', (done) => {
		socketNotifications.deleteAll({ uid: 0 }, null, (err) => {
			assert.equal(err.message, '[[error:no-privileges]]');
			done();
		});
	});

	it('should delete all user notifications', (done) => {
		socketNotifications.deleteAll({ uid: uid }, null, (err) => {
			assert.ifError(err);
			socketNotifications.get({ uid: uid }, {}, (err, data) => {
				assert.ifError(err);
				assert.equal(data.unread.length, 0);
				assert.equal(data.read.length, 0);
				done();
			});
		});
	});

	it('should return empty with falsy uid', (done) => {
		user.notifications.get(0, (err, data) => {
			assert.ifError(err);
			assert.equal(data.read.length, 0);
			assert.equal(data.unread.length, 0);
			done();
		});
	});

	it('should get all notifications and filter', (done) => {
		const nid = 'willbefiltered';
		notifications.create({
			bodyShort: 'bodyShort',
			nid: nid,
			path: '/notification/path',
			type: 'post',
		}, (err, notification) => {
			assert.ifError(err);
			notifications.push(notification, [uid], (err) => {
				assert.ifError(err);
				setTimeout(() => {
					user.notifications.getAll(uid, 'post', (err, nids) => {
						assert.ifError(err);
						assert(nids.includes(nid));
						done();
					});
				}, 3000);
			});
		});
	});

	it('should not get anything if notifications does not exist', (done) => {
		user.notifications.getNotifications(['doesnotexistnid1', 'doesnotexistnid2'], uid, (err, data) => {
			assert.ifError(err);
			assert.deepEqual(data, []);
			done();
		});
	});

	it('should get daily notifications', (done) => {
		user.notifications.getDailyUnread(uid, (err, data) => {
			assert.ifError(err);
			assert.equal(data[0].nid, 'willbefiltered');
			done();
		});
	});

	it('should return empty array for invalid interval', (done) => {
		user.notifications.getUnreadInterval(uid, '2 aeons', (err, data) => {
			assert.ifError(err);
			assert.deepEqual(data, []);
			done();
		});
	});

	it('should return 0 for falsy uid', (done) => {
		user.notifications.getUnreadCount(0, (err, count) => {
			assert.ifError(err);
			assert.equal(count, 0);
			done();
		});
	});

	it('should not do anything if uid is falsy', (done) => {
		user.notifications.deleteAll(0, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should send notification to followers of user when he posts', async () => {
		const followerUid = await user.create({ username: 'follower' });
		await user.follow(followerUid, uid);
		const { cid } = await categories.create({
			name: 'Test Category',
			description: 'Test category created by testing script',
		});
		await topics.post({
			uid: uid,
			cid: cid,
			title: 'Test Topic Title',
			content: 'The content of test topic',
		});
		await sleep(1100);
		const data = await user.notifications.getAll(followerUid, '');
		assert(data);
	});

	it('should send welcome notification', (done) => {
		meta.config.welcomeNotification = 'welcome to the forums';
		user.notifications.sendWelcomeNotification(uid, (err) => {
			assert.ifError(err);
			user.notifications.sendWelcomeNotification(uid, (err) => {
				assert.ifError(err);
				setTimeout(() => {
					user.notifications.getAll(uid, '', (err, data) => {
						meta.config.welcomeNotification = '';
						assert.ifError(err);
						assert(data.includes(`welcome_${uid}`), data);
						done();
					});
				}, 2000);
			});
		});
	});

	it('should prune notifications', (done) => {
		notifications.create({
			bodyShort: 'bodyShort',
			nid: 'tobedeleted',
			path: '/notification/path',
		}, (err, notification) => {
			assert.ifError(err);
			notifications.prune((err) => {
				assert.ifError(err);
				const month = 2592000000;
				db.sortedSetAdd('notifications', Date.now() - (2 * month), notification.nid, (err) => {
					assert.ifError(err);
					notifications.prune((err) => {
						assert.ifError(err);
						notifications.get(notification.nid, (err, data) => {
							assert.ifError(err);
							assert(!data);
							done();
						});
					});
				});
			});
		});
	});
});
