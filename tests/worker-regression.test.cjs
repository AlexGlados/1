const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');
const vm = require('node:vm');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MONITOR_KEY = 'shkolkovo.monitor.v2';
const CHAT_URL = 'https://1.shkolkovo.online/chat';
const TASK_ALARM = 'shkolkovo.tasks';
const ORIGIN = 'chrome-extension://regression/';
const START = Date.UTC(2026, 10, 27, 10, 18);
const { version } = require('../chrome/manifest.json');
const event = () => ({ addListener(listener) { this.emit = listener; } });

async function settle() {
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
}

function fixture() {
  let now = START;
  let documentId = 'doc';
  let nextTab = 2;
  const values = {};
  const session = { 'shkolkovo.browserSession': 'fixture-boot' };
  const notifications = {};
  const reads = [];
  const created = [];
  const removed = [];
  const alarms = new Map();
  const tab = { id: 1, windowId: 1, status: 'complete', active: false, autoDiscardable: false };
  const tabs = new Map([[tab.id, tab]]);
  const controls = {
    failAlarm: false, failStorage: false, ping: true, connection: 'offline',
    schedule: async () => ({ names: ['Иван Петров'], directory: ['Иван Петров'] }),
    downloadName: 'C:\\Downloads\\logs\\renamed-shift.log'
  };
  function storage(target) {
    return {
      get: async key => ({ [key]: structuredClone(target[key]) }),
      set: async update => {
        if (controls.failStorage && Object.hasOwn(update, MONITOR_KEY)) {
          controls.failStorage = false;
          throw new Error('storage failed');
        }
        Object.assign(target, structuredClone(update));
      }
    };
  }
  const chrome = {
    runtime: { id: 'regression', getManifest: () => ({ version }), getURL: file => ORIGIN + file,
      onMessage: event(), onInstalled: event(), onStartup: event() },
    storage: { local: storage(values), session: storage(session) },
    alarms: {
      onAlarm: event(),
      get: async name => alarms.get(name),
      clear: async name => alarms.delete(name),
      create: async (name, properties) => {
        if (name === TASK_ALARM && controls.failAlarm) {
          controls.failAlarm = false;
          throw new Error('alarm failed');
        }
        alarms.set(name, { ...properties, scheduledTime: properties.when });
      }
    },
    tabs: {
      onUpdated: event(), onRemoved: event(),
      get: async id => {
        if (!tabs.has(id)) throw new Error('tab missing');
        return { ...tabs.get(id) };
      },
      query: async () => Array.from(tabs.values(), tab => ({ ...tab })),
      create: async options => {
        if (controls.failCreate) {
          controls.failCreate = false;
          throw new Error('tab creation failed');
        }
        const tab = { id: nextTab++, windowId: 1, status: 'loading', autoDiscardable: true, ...options };
        tabs.set(tab.id, tab);
        created.push(tab.id);
        return { ...tab };
      },
      remove: async id => {
        tabs.delete(id);
        removed.push(id);
      },
      update: async (id, fields) => {
        controls.lastTabUpdate = fields;
        return Object.assign(tabs.get(id), fields);
      },
      sendMessage: async (_, request) => {
        if (request.type === 'monitor:ping') return controls.ping ? { ok: true } : null;
        if (request.type === 'monitor:snapshot') return { connection: controls.connection };
        if (request.type === 'monitor:read') {
          reads.push(request.id);
          if (controls.read) return controls.read(request);
          return { id: request.id, ready: true, startReached: true, complete: true,
            messages: [{ id: 'message', role: 'service', author: 'Сервис', at: request.job.at }] };
        }
        return { ok: true };
      }
    },
    notifications: {
      onClosed: event(), onClicked: event(),
      getAll: async () => ({ ...notifications }),
      create: async (id, detail) => {
        await controls.beforeNotification?.();
        notifications[id] = detail;
        return id;
      },
      clear: async id => delete notifications[id]
    },
    downloads: {
      onChanged: event(),
      download: async options => { controls.lastDownload = options; return 1; },
      search: async () => [{ state: 'complete', filename: controls.downloadName }]
    }
  };
  class Clock extends Date {
    static now() { return now; }
  }
  const context = vm.createContext({
    chrome, Date: Clock, URL, crypto: webcrypto, AbortSignal, setTimeout: () => 0, clearTimeout() {},
    queueMicrotask() {}, fetch: async () => ({ ok: false }), console,
    importScripts(...files) { for (const file of files) load(file); }
  });
  function load(file) {
    vm.runInContext(readFileSync(join(__dirname, '../chrome', file), 'utf8'), context, { filename: file });
  }
  load('background.js');
  const schedule = context.ShSchedule;
  context.ShSchedule = {
    ...schedule,
    read: (...args) => controls.useRealSchedule ? schedule.read(...args) : controls.schedule(...args)
  };
  context.ShkolkovoLogFolder = { write: async () => false };
  const state = vm.runInContext(`(() => {
    const state = blank();
    state.scan.curatorName = 'Иван Петров';
    E.start(state.scan, Date.now());
    E.installRoster(state.scan, { generation: state.scan.generation, period: state.scan.period },
      [state.scan.curatorName], null, Date.now());
    Object.assign(state, { tab: 1, lastWatchTab: 1, doc: 'doc', ready: true, boot: 'fixture-boot',
      syncAt: Date.now() + 60_000, pageCheckAt: Date.now() + 60_000 });
    state.scan.startupCutoff = null;
    return state;
  })()`, context);
  values[MONITOR_KEY] = state;
  const dispatch = (sender, message) => new Promise(resolve => {
    assert.equal(chrome.runtime.onMessage.emit(message, { id: 'regression', ...sender }, resolve), true);
  });
  const fromContent = (type, fields) => dispatch({ url: CHAT_URL, tab: { id: 1 }, frameId: 0, documentId },
    { type, session: String(state.scan.generation), observedAt: now, ...fields });
  return {
    state, controls, reads, notifications, created, removed, saved: () => values[MONITOR_KEY],
    advance: delta => { now += delta; },
    plan: () => vm.runInContext('plan()', context),
    popup: (type, fields) => dispatch({ url: ORIGIN + 'popup.html' }, { type, ...fields }),
    shift: (type, fields) => dispatch({ url: ORIGIN + 'shift.html' }, { type, ...fields }),
    closeTab(id = 1, { emit = true, isWindowClosing = false } = {}) {
      tabs.delete(id);
      if (emit) chrome.tabs.onRemoved.emit(id, { isWindowClosing });
    },
    startBrowser() {
      delete session['shkolkovo.browserSession'];
      chrome.runtime.onStartup.emit();
    },
    diagnostic(chatId, label) {
      return vm.runInContext(
        'tx(s => shiftLog.diagnostic(s, Date.now(), "chat_check_failed", { chatId: ' + JSON.stringify(chatId) +
        ' }, { reason: ' + JSON.stringify(label) + ' }))', context);
    },
    rows: rows => fromContent('monitor:rows', { rows }),
    panelChanged: fields => fromContent('monitor:panel-change', fields),
    report: fields => fromContent('monitor:coverage', fields),
    startupBlock: reason => fromContent('monitor:startup-block', { reason }),
    wake: fields => fromContent('monitor:wake', fields),
    recovery: () => fromContent('monitor:recovery-next'),
    async reload() {
      chrome.tabs.onUpdated.emit(tab.id, { status: 'loading' });
      documentId = 'new-document';
      await fromContent('monitor:hello');
    },
    prepareReport() {
      context.testState = state;
      vm.runInContext("shiftLog.start(testState, Date.now()); shiftLog.finish(testState, Date.now(), 'manual');", context);
    },
    queueOffline() {
      const since = now - 3000;
      state.connection = { status: 'offline', episode: 'offline', since, onlineSeen: true, alerted: true };
      state.outbox.notice = { kind: 'offline', session: String(state.scan.generation), doc: 'doc', since, tab: 1, retryAt: 0 };
    }
  };
}

test('the next pass delivers after a task alarm failure', async () => {
  const f = fixture();
  f.queueOffline();
  f.controls.failAlarm = true;
  await assert.rejects(f.plan(), /alarm failed/);
  assert.deepEqual(Object.keys(f.notifications), []);
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), ['notice']);
  assert.equal(f.saved().outbox.notice, undefined);
});

const FREE_CHAT_ID = 'id:1__2__3';
const freeRow = (at, signal) => ({
  id: FREE_CHAT_ID, title: 'Fixture', at, signal, precision: 'exact', unread: true
});
const student = (id, at) => ({ id, at, role: 'student', author: 'Fixture' });
const freeHistory = (id, ...messages) => ({ id, identity: '1__2__3', ready: true, startReached: true, complete: true, messages });
const logged = (f, event) => f.saved().shiftLogs.active.events.filter(entry => entry.event === event).map(entry => entry.details);

async function confirmFreeChat(f, first = student('first', START), row = freeRow(first.at, first.id)) {
  f.controls.read = ({ id }) => freeHistory(id, first);
  await f.rows([row]);
  await f.plan();
  await settle();
  const shift = await f.shift('shift:status');
  assert.equal(shift.free[0].id, FREE_CHAT_ID);
  return shift.free[0];
}

test('a free chat can be archived from the shift view and stays hidden across new activity and reload', async () => {
  const f = fixture();
  const first = student('first', START + 30_000);
  f.advance(30_000);
  const initial = { ...freeRow(START, first.id), precision: 'minute', pinned: true };
  const free = await confirmFreeChat(f, first, initial);
  assert.equal((await f.popup('ui:status')).free[0].version, free.version);
  assert.equal((await f.shift('shift:dismiss-free', { id: free.id, version: 'stale' })).ok, false);
  await f.plan();
  await settle();
  assert.equal(Object.keys(f.notifications).length, 1);
  assert.equal((await f.shift('shift:dismiss-free', { id: free.id, version: free.version })).ok, true);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID], undefined);
  assert.ok(f.saved().scan.dismissedFree[FREE_CHAT_ID]);
  assert.equal(Object.keys(f.notifications).length, 0);
  assert.equal(Object.keys(f.saved().outbox).length, 0);

  // The list keeps the original minute while the message identifier advances.
  f.advance(1000);
  const next = student('second', first.at + 1000);
  f.controls.read = ({ id }) => freeHistory(id, first, next);
  await f.rows([{ ...initial, signal: next.id }]);
  assert.equal((await f.popup('ui:status')).pending, 0);
  await f.plan();
  await settle();
  assert.equal(f.saved().scan.dismissedFree[FREE_CHAT_ID].key, 'id:second');
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID], undefined);

  await f.reload();
  f.advance(24 * MINUTE);
  const colleague = { id: 'colleague', at: next.at + 23 * MINUTE, role: 'staff', author: 'Пётр Иванов' };
  const latest = student('third', next.at + 24 * MINUTE);
  f.controls.read = ({ id }) => freeHistory(id, first, next, colleague, latest);
  await f.rows([{ ...freeRow(latest.at, latest.id), pinned: true }]);
  await f.plan();
  await settle();
  const shift = await f.shift('shift:status');
  assert.equal(shift.free.length, 0);
  assert.equal(shift.occupied.length, 0);
  assert.equal((await f.popup('ui:status')).pending, 0);
  assert.ok(f.saved().scan.dismissedFree[FREE_CHAT_ID]);
  assert.equal(Object.keys(f.notifications).length, 0);
});

test('my new reply restores an archived pinned chat even though I am absent from the roster', async () => {
  const f = fixture();
  f.state.scan.roster = ['Пётр Иванов'];
  f.state.scan.directory = ['Пётр Иванов'];
  const first = student('first', START);
  const free = await confirmFreeChat(f, first, { ...freeRow(first.at, first.id), pinned: true });
  assert.equal((await f.popup('ui:dismiss-free', { id: free.id, version: free.version })).ok, true);

  // An earlier own reply cannot reopen the archive on later student activity.
  f.advance(1000);
  const earlier = { id: 'old-mine', at: START - 5000, role: 'own', author: 'Иван Петров' };
  const ignored = student('ignored-while-archived', START + 1000);
  f.controls.read = ({ id }) => freeHistory(id, earlier, first, ignored);
  await f.rows([{ ...freeRow(ignored.at, ignored.id), pinned: true }]);
  await f.plan();
  await settle();
  assert.ok(f.saved().scan.dismissedFree[FREE_CHAT_ID]);

  f.advance(2000);
  const mine = { id: 'mine', at: START + 2000, role: 'own', author: 'Иван Петров' };
  const latest = student('after-own-reply', START + 3000);
  f.controls.read = ({ id }) => freeHistory(id, earlier, first, ignored, mine, latest);
  await f.rows([{ ...freeRow(latest.at, latest.id), pinned: true }]);
  await f.plan();
  await settle();
  const restored = f.saved().scan.chats[FREE_CHAT_ID];
  assert.equal(f.saved().scan.dismissedFree[FREE_CHAT_ID], undefined);
  assert.equal(restored.binding.curator, 'Иван Петров');
  assert.equal(restored.binding.selfOwned, true);
  assert.equal((await f.shift('shift:status')).occupied[0].id, FREE_CHAT_ID);
  assert.equal((await f.shift('shift:status')).free.length, 0);
  assert.deepEqual(Object.values(f.saved().outbox).map(item => item.key), ['id:after-own-reply']);
  await f.plan();
  await settle();
  assert.equal(Object.keys(f.notifications).length, 1);
});

test('an explicit assignment to me restores an archived chat without a new message', async () => {
  const f = fixture();
  f.state.scan.roster = ['Пётр Иванов'];
  f.state.scan.directory = ['Пётр Иванов'];
  const first = student('first', START);
  const row = freeRow(first.at, first.id);
  const free = await confirmFreeChat(f, first, row);
  await f.shift('shift:dismiss-free', { id: free.id, version: free.version });

  f.advance(1000);
  f.controls.read = ({ id }) => ({ ...freeHistory(id, first), assignedToSelf: true });
  await f.rows([{ ...row, assignedToSelf: true }]);
  await f.plan();
  await settle();
  assert.equal(f.saved().scan.dismissedFree[FREE_CHAT_ID], undefined);
  const [occupied] = (await f.shift('shift:status')).occupied;
  assert.equal(occupied.curator, 'Иван Петров');
  assert.equal(occupied.lastStudentAt, START);
  assert.equal(occupied.lastCuratorAt, null);
  assert.equal(occupied.activityAt, START + 1000);
  const { binding } = f.saved().scan.chats[FREE_CHAT_ID];
  assert.equal(binding.assignedAt, START + 1000);
  assert.equal(binding.replyAt, null);
  assert.equal(Object.keys(f.notifications).length, 0);
});

test('reassignment without a reply removes my binding and cancels its queued reminder', async () => {
  const f = fixture();
  f.state.scan.mode = 'senior';
  const first = student('first', START);
  const row = freeRow(first.at, first.id);
  const free = await confirmFreeChat(f, first, row);
  assert.equal((await f.shift('shift:dismiss-free', { id: free.id, version: free.version })).ok, true);

  f.advance(1000);
  f.controls.read = ({ id }) => ({ ...freeHistory(id, first), assignedToSelf: true });
  await f.rows([{ ...row, assignedToSelf: true }]);
  await f.plan();
  await settle();
  assert.equal((await f.shift('shift:status')).occupied[0].curator, 'Иван Петров');

  f.advance(6 * MINUTE - 1000);
  f.controls.beforeNotification = () => { throw new Error('notification failed'); };
  await f.plan();
  await settle();
  const [reminder] = Object.values(f.saved().outbox);
  assert.equal(reminder.curator, 'Иван Петров');
  assert.equal(reminder.phase, 'reminder');

  f.advance(1000);
  delete f.controls.beforeNotification;
  f.controls.read = ({ id }) => ({ ...freeHistory(id, first), assignedToSelf: false });
  await f.rows([{ ...row, assignedToSelf: false }]);
  await f.plan();
  await settle();
  assert.equal((await f.shift('shift:status')).occupied.length, 0);
  assert.ok(logged(f, 'notification_cancelled').some(entry => entry.reason === 'curator_changed'));
  assert.deepEqual(Object.keys(f.saved().outbox), []);
  f.advance(MINUTE);
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), []);
});

test('a confirmed assignment can restore an archived chat while the new schedule is unavailable', async () => {
  const f = fixture();
  f.state.scan.roster = ['Пётр Иванов'];
  f.state.scan.directory = ['Пётр Иванов'];
  const first = student('first', START);
  const row = { ...freeRow(first.at, first.id), unread: false };
  const free = await confirmFreeChat(f, first, row);
  await f.shift('shift:dismiss-free', { id: free.id, version: free.version });

  f.advance(38 * MINUTE);
  f.controls.schedule = async () => { throw new Error('fixture schedule unavailable'); };
  f.controls.read = ({ id }) => ({ ...freeHistory(id, first), assignedToSelf: true });
  await f.rows([{ ...row, assignedToSelf: true }]);
  await f.plan();
  await settle();
  await f.plan();
  await settle();
  assert.equal(f.saved().scan.roster, null);
  assert.equal(f.saved().scan.dismissedFree[FREE_CHAT_ID], undefined);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID].binding.curator, 'Иван Петров');
});

test('a personal reply in an already open panel restores an archived chat with an unchanged minute row', async () => {
  const f = fixture();
  f.state.scan.roster = ['Пётр Иванов'];
  const row = { ...freeRow(START, undefined), precision: 'minute' };
  const first = student('first', START + 1000);
  f.advance(1000);
  const free = await confirmFreeChat(f, first, row);
  await f.shift('shift:dismiss-free', { id: free.id, version: free.version });

  f.advance(1000);
  const own = { id: 'own-reply', at: START + 2000, role: 'own', author: 'Иван Петров' };
  f.controls.read = ({ id }) => freeHistory(id, first, own);
  await f.panelChanged({ id: FREE_CHAT_ID, identity: '1__2__3', at: START, previous: null, signal: 'panel:own-reply', row });
  await f.plan();
  await settle();
  assert.equal(f.saved().scan.dismissedFree[FREE_CHAT_ID], undefined);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID].binding.curator, 'Иван Петров');
});

test('an unread chat with the same fallback name and minute is verified by platform ID', async () => {
  const f = fixture();
  const fallback = '2:fixture';
  const row = { ...freeRow(START, undefined), fallbackKey: fallback, precision: 'minute', position: 2 };
  f.advance(1000);
  const first = student('first', START + 1000);
  const free = await confirmFreeChat(f, first, row);
  await f.shift('shift:dismiss-free', { id: free.id, version: free.version });

  f.advance(1000);
  const unrelated = student('unrelated', START + 2000);
  const unrelatedId = 'id:1__2__6';
  f.controls.read = ({ id, job }) => {
    assert.equal(job.archiveReview, true);
    assert.equal(job.position, row.position);
    return { ...freeHistory(id, unrelated), identity: '1__2__6' };
  };
  await f.rows([{ ...row, id: fallback }]);
  await f.plan();
  await settle();
  assert.equal((await f.shift('shift:status')).free[0].id, unrelatedId);
  assert.ok(f.saved().scan.dismissedFree[FREE_CHAT_ID]);
  assert.equal(f.saved().scan.dismissedFree[unrelatedId], undefined);
});

test('confirmation in the list and history merges late temporary references into the same chat', async () => {
  const f = fixture();
  const temporary = '2:fixture';
  const first = student('first', START);
  await f.diagnostic(FREE_CHAT_ID, 'canonical');
  await f.diagnostic(temporary, 'temporary_before_list');
  const [native, previous] = logged(f, 'chat_check_failed');
  assert.notEqual(native.chat_ref, previous.chat_ref);

  f.controls.read = ({ id }) => freeHistory(id, first);
  await f.rows([{ ...freeRow(first.at, first.id), id: temporary, identity: '1__2__3' }]);
  assert.equal(logged(f, 'chat_check_failed')[1].chat_ref, native.chat_ref);

  await f.diagnostic(temporary, 'temporary_before_history');
  assert.notEqual(logged(f, 'chat_check_failed')[2].chat_ref, native.chat_ref);
  await f.plan();
  await settle();
  assert.equal(logged(f, 'chat_check_failed')[2].chat_ref, native.chat_ref);
  assert.equal(logged(f, 'chat_checked')[0].chat_ref, native.chat_ref);
});

for (const role of ['student', 'staff']) {
  test('queued free alert waits for a confirmed new ' + role + ' message', async () => {
    const f = fixture();
    const first = student('first', START);
    const recheck = Promise.withResolvers();
    f.controls.read = ({ id, job }) => job.signal === first.id ? freeHistory(id, first) : recheck.promise;

    await f.rows([freeRow(first.at, first.id)]);
    await f.plan();
    await settle();
    const [queuedId] = Object.keys(f.saved().outbox);
    assert.ok(queuedId);
    const [queued] = logged(f, 'notification_decision');
    assert.equal(queued.decision, 'queued');
    assert.equal(queued.reason, 'free_chat_confirmed');
    assert.equal(queued.chat_ref, logged(f, 'chat_checked')[0].chat_ref);
    assert.equal(queued.episode_ref, logged(f, 'chat_checked')[0].episode_ref);

    f.advance(1000);
    const next = { id: 'next', at: START + 1000, role, author: role === 'staff' ? 'Иван Петров' : 'Fixture' };
    await f.rows([freeRow(next.at, next.id)]);
    await f.plan();
    await settle();
    assert.deepEqual(Object.keys(f.saved().outbox), [queuedId]);
    assert.deepEqual(Object.keys(f.notifications), []);
    assert.equal(f.saved().scan.chats[FREE_CHAT_ID].freeNotifiedEpisode, undefined);
    await f.plan();
    const [deferred] = logged(f, 'notification_deferred');
    assert.equal(logged(f, 'notification_deferred').length, 1);
    assert.equal(deferred.reason, 'new_activity_before_send');
    assert.equal(deferred.notification_ref, queued.notification_ref);

    recheck.resolve(freeHistory(FREE_CHAT_ID, first, next));
    await settle();
    await f.plan();
    await settle();
    assert.deepEqual(Object.keys(f.saved().outbox), []);
    assert.deepEqual(Object.keys(f.notifications), role === 'student' ? [queuedId] : []);
    assert.equal(f.saved().scan.chats[FREE_CHAT_ID].freeNotifiedEpisode, role === 'student' ? 'id:first' : undefined);
    if (role === 'student') {
      const [result] = logged(f, 'notification_api_result');
      assert.equal(result.operation, 'create');
      assert.equal(result.result, 'accepted');
      assert.equal(result.notification_ref, queued.notification_ref);
      assert.equal(logged(f, 'notification_cancelled').length, 0);
      const skipped = logged(f, 'notification_decision').at(-1);
      assert.equal(skipped.reason, 'already_queued');
      assert.equal(skipped.notification_ref, queued.notification_ref);
      assert.equal(skipped.last_message_age_ms, 0);
      assert.equal(skipped.wait_duration_ms, 1000);
    } else {
      const [cancelled] = logged(f, 'notification_cancelled');
      assert.equal(cancelled.reason, 'curator_replied');
      assert.equal(cancelled.notification_ref, queued.notification_ref);
      assert.equal(logged(f, 'notification_api_result').length, 0);
    }
    assert.doesNotMatch(JSON.stringify(f.saved().shiftLogs), /1__2__3|id:first|Fixture|Иван Петров|shkolkovo-[a-f0-9]/u);
  });
}

test('a second student message after a delivered free alert does not repeat the first alert', async () => {
  const f = fixture();
  const first = student('first', START);
  f.controls.read = ({ id }) => freeHistory(id, first);
  await f.rows([freeRow(first.at, first.id)]);
  await f.plan();
  await settle();
  await f.plan();
  await settle();
  const [deliveredId] = Object.keys(f.notifications);
  assert.ok(deliveredId);

  f.advance(1000);
  const next = student('next', START + 1000);
  f.controls.read = ({ id }) => freeHistory(id, first, next);
  await f.rows([freeRow(next.at, next.id)]);
  await f.plan();
  await settle();
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), [deliveredId]);
  assert.equal(f.saved().notified, 1);
  const [queued, skipped] = logged(f, 'notification_decision');
  assert.equal(skipped.decision, 'skipped');
  assert.equal(skipped.reason, 'episode_already_notified');
  assert.equal(skipped.episode_ref, queued.episode_ref);
  assert.equal(skipped.last_message_age_ms, 0);
  assert.equal(skipped.wait_duration_ms, 1000);
});

test('a pending first free alert keeps the retry and absorbs reminder thresholds on delivery', async () => {
  const f = fixture();
  const first = student('first', START - 4.5 * MINUTE);
  let attempts = 0;
  f.controls.read = ({ id }) => freeHistory(id, first);
  f.controls.beforeNotification = () => {
    if (++attempts === 1) throw new Error('Permission denied for private details');
  };
  await f.rows([freeRow(first.at, first.id)]);
  await f.plan();
  await settle();
  const [queuedId] = Object.keys(f.saved().outbox);
  await f.plan();
  await settle();
  assert.equal(f.saved().outbox[queuedId].retryAt, START + MINUTE);

  f.advance(45_000);
  await f.plan();
  await settle();
  assert.equal(attempts, 1);
  assert.deepEqual(Object.keys(f.notifications), []);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID].freeNotifiedEpisode, undefined);

  f.advance(15_000);
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), [queuedId]);
  assert.equal(attempts, 2);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID].remindedMinute, 5);
  const [rejected, accepted] = logged(f, 'notification_api_result');
  assert.equal(rejected.result, 'rejected');
  assert.equal(rejected.error_code, 'permission_denied');
  assert.equal(accepted.result, 'accepted');
  assert.equal(rejected.notification_ref, accepted.notification_ref);
  assert.doesNotMatch(JSON.stringify(f.saved().shiftLogs), /private details/u);
});

test('a free alert expires at exactly twenty minutes if it has not been delivered', async () => {
  const f = fixture();
  const first = student('first', START - 19.5 * MINUTE);
  f.controls.read = ({ id }) => freeHistory(id, first);
  await f.rows([freeRow(first.at, first.id)]);
  await f.plan();
  await settle();
  assert.equal(Object.keys(f.saved().outbox).length, 1);

  f.advance(30_000);
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.saved().outbox), []);
  assert.deepEqual(Object.keys(f.notifications), []);
  const [cancelled] = logged(f, 'notification_cancelled');
  assert.equal(cancelled.reason, 'last_message_too_old');
  assert.equal(cancelled.notification_ref, logged(f, 'notification_decision')[0].notification_ref);
});

for (const role of ['student', 'staff']) {
  test('a failed final reminder waits for a confirmed ' + role + ' message before retrying', async () => {
    const f = fixture();
    const first = student('first', START);
    f.controls.read = ({ id }) => freeHistory(id, first);
    await f.rows([freeRow(first.at, first.id)]);
    await f.plan();
    await settle();
    await f.plan();
    await settle();
    const [firstNotice] = Object.keys(f.notifications);
    assert.ok(firstNotice);

    let attempts = 0;
    f.advance(10 * MINUTE);
    f.controls.beforeNotification = () => {
      if (++attempts === 1) throw new Error('notification failed');
    };
    await f.plan();
    await settle();
    const [noticeId] = Object.keys(f.saved().outbox);
    const reminder = logged(f, 'notification_decision').find(entry => entry.phase === 'reminder');
    assert.ok(reminder);
    assert.equal(f.saved().outbox[noticeId].reminderMinute, 10);
    assert.equal(f.saved().scan.chats[FREE_CHAT_ID].remindedMinute || 0, 0);
    assert.equal(f.saved().outbox[noticeId].retryAt, START + 11 * MINUTE);

    const recheck = Promise.withResolvers();
    f.advance(1000);
    const next = { ...student('next', START + 10 * MINUTE + 1000), role,
      author: role === 'staff' ? 'Иван Петров' : 'Fixture' };
    f.controls.read = () => recheck.promise;
    await f.rows([freeRow(next.at, next.id)]);
    await f.plan();
    await settle();
    f.advance(MINUTE - 1000);
    await f.plan();
    await settle();
    assert.deepEqual(Object.keys(f.saved().outbox), [noticeId]);
    assert.equal(attempts, 1);
    const [deferred] = logged(f, 'notification_deferred');
    assert.equal(deferred.reason, 'new_activity_before_send');
    assert.equal(deferred.notification_ref, reminder.notification_ref);

    recheck.resolve(freeHistory(FREE_CHAT_ID, first, next));
    await settle();
    await f.plan();
    await settle();
    assert.deepEqual(Object.keys(f.saved().outbox), []);
    assert.deepEqual(Object.keys(f.notifications), role === 'student' ? [firstNotice, noticeId] : [firstNotice]);
    const results = logged(f, 'notification_api_result').filter(entry => entry.notification_ref === reminder.notification_ref);
    assert.deepEqual(results.map(entry => entry.result), role === 'student' ? ['rejected', 'accepted'] : ['rejected']);
    assert.equal(f.saved().scan.chats[FREE_CHAT_ID].remindedMinute, role === 'student' ? 10 : 0);
    if (role === 'staff') {
      const [cancelled] = logged(f, 'notification_cancelled');
      assert.equal(cancelled.reason, 'curator_replied');
      assert.equal(cancelled.notification_ref, reminder.notification_ref);
    }

    f.advance(MINUTE);
    await f.plan();
    await settle();
    assert.equal(attempts, role === 'student' ? 2 : 1);
  });
}

test('an accepted free alert is recorded once after its first storage write fails', async () => {
  const f = fixture();
  const first = student('first', START);
  let attempts = 0;
  f.controls.read = ({ id }) => freeHistory(id, first);
  f.controls.beforeNotification = () => {
    if (++attempts === 1) f.controls.failStorage = true;
  };
  await f.rows([freeRow(first.at, first.id)]);
  await f.plan();
  await settle();
  const [queuedId] = Object.keys(f.saved().outbox);

  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), [queuedId]);
  assert.ok(f.saved().outbox[queuedId]);
  assert.equal(f.saved().notified, 0);

  await f.plan();
  await settle();
  assert.equal(attempts, 1);
  assert.equal(f.saved().notified, 1);
  assert.equal(f.saved().scan.chats[FREE_CHAT_ID].freeNotifiedEpisode, 'id:first');
  assert.deepEqual(Object.keys(f.saved().outbox), []);
  const [present] = logged(f, 'notification_api_result');
  assert.equal(present.result, 'already_present');
  assert.equal(present.operation, 'get_all');
});

test('a checked free chat records different last-message and waiting ages when the alert is too old', async () => {
  const f = fixture();
  const first = student('first', START - 30 * MINUTE);
  const last = student('last', START - 20 * MINUTE);
  f.controls.read = ({ id }) => freeHistory(id, first, last);
  await f.rows([freeRow(last.at, last.id)]);
  await f.plan();
  await settle();
  assert.equal(logged(f, 'chat_checked')[0].status, 'Свободен');
  const [decision] = logged(f, 'notification_decision');
  assert.equal(decision.decision, 'skipped');
  assert.equal(decision.reason, 'last_message_too_old');
  assert.equal(decision.last_message_age_ms, 20 * MINUTE);
  assert.equal(decision.wait_duration_ms, 30 * MINUTE);
  assert.equal(decision.age_source, 'history');
  assert.deepEqual(Object.keys(f.saved().outbox), []);
});

test('an occupied unpinned chat explains a skipped notice', async () => {
  const f = fixture();
  const reply = { id: 'reply', at: START - MINUTE, role: 'staff', author: 'Иван Петров' };
  const question = student('question', START);
  f.controls.read = ({ id }) => freeHistory(id, reply, question);
  await f.rows([freeRow(question.at, question.id)]);
  await f.plan();
  await settle();
  assert.equal(logged(f, 'chat_checked')[0].status, 'Занят');
  assert.equal(logged(f, 'notification_decision')[0].reason, 'occupied_unpinned');
  assert.deepEqual(Object.keys(f.saved().outbox), []);
});

test('time diagnostics are linked and accept only fixed fields from the tab', async () => {
  const f = fixture();
  const first = student('first', START);
  f.controls.read = ({ id }) => ({ ...freeHistory(id, first), timeDiagnostics: {
    list: { source: 'text', precision: 'minute', timezone: 'assumed_local', offsetMinutes: 120, at: START,
      rejected: [{ source: 'title', reason: 'displayed_minute_mismatch', deltaMs: HOUR, label: 'private date label' }] },
    history: { source: 'datetime', precision: 'exact', timezone: 'explicit', offsetMinutes: 120, at: START,
      label: 'private time label', rejected: [{ source: 'title', reason: 'private rejection description', deltaMs: 120 }] }
  } });
  await f.rows([freeRow(first.at, first.id)]);
  await f.plan();
  await settle();
  const [list, history] = logged(f, 'message_time_parsed');
  const [decision] = logged(f, 'notification_decision');
  assert.deepEqual([list.surface, list.source, list.precision, list.timezone_source, list.offset_minutes],
    ['list', 'text', 'minute', 'assumed_local', 120]);
  assert.deepEqual(list.rejected_exact, [{ source: 'title', reason: 'displayed_minute_mismatch', delta_ms: HOUR }]);
  assert.deepEqual([history.surface, history.source, history.precision, history.timezone_source, history.offset_minutes],
    ['history', 'datetime', 'exact', 'explicit', 120]);
  assert.equal(history.timestamp_utc, new Date(START).toISOString());
  assert.equal(history.chat_ref, decision.chat_ref);
  assert.equal(list.episode_ref, decision.episode_ref);
  assert.equal(history.rejected_exact, undefined);
  assert.doesNotMatch(JSON.stringify(f.saved().shiftLogs), /private|Fixture|1__2__3/u);
});

test('the startup cutoff records a list timestamp even when there is no chat read', async () => {
  const f = fixture();
  const at = START - 50 * MINUTE;
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  await f.report({ complete: true, rows: [], timeBoundary: {
    id: FREE_CHAT_ID, at, timeParse: { source: 'text', precision: 'minute', timezone: 'assumed_local', at, offsetMinutes: 120 }
  } });
  const [decision] = logged(f, 'notification_decision');
  const [time] = logged(f, 'message_time_parsed');
  assert.equal(decision.reason, 'outside_startup_window');
  assert.equal(decision.age_source, 'list');
  assert.equal(decision.last_message_age_ms, 50 * MINUTE);
  assert.equal(decision.chat_ref, time.chat_ref);
  assert.deepEqual(f.reads, []);
});

test('the test button records a separate Chrome result without touching chat counts', async () => {
  const f = fixture();
  assert.equal((await f.popup('ui:test')).ok, true);
  f.controls.beforeNotification = () => { throw new Error('Notifications are disabled for private profile details'); };
  assert.equal((await f.popup('ui:test')).ok, false);
  const [accepted, rejected] = logged(f, 'notification_api_result');
  assert.deepEqual([accepted.kind, accepted.result], ['test', 'accepted']);
  assert.deepEqual([rejected.kind, rejected.result, rejected.error_code], ['test', 'rejected', 'notifications_disabled']);
  assert.notEqual(accepted.notification_ref, rejected.notification_ref);
  assert.equal(accepted.chat_ref, undefined);
  assert.equal(f.saved().notified, 0);
  assert.doesNotMatch(JSON.stringify(f.saved().shiftLogs), /private profile|shkolkovo-test/u);
});

test('the next pass delivers after the planner fails to persist its state', async () => {
  const f = fixture();
  f.queueOffline();
  f.state.pageCheckAt = 0;
  f.controls.failStorage = true;
  await assert.rejects(f.plan(), /storage failed/);
  assert.deepEqual(Object.keys(f.notifications), []);
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), ['notice']);
});

test('the offline episode survives an unknown confirmation and delivers once', async () => {
  const f = fixture();
  f.queueOffline();
  f.state.connection.status = 'unknown';
  f.controls.connection = undefined;
  await f.plan();
  await settle();
  assert.ok(f.saved().outbox.notice.retryAt > START);
  assert.deepEqual(Object.keys(f.notifications), []);
  f.advance(5000);
  f.controls.connection = 'offline';
  await f.plan();
  await settle();
  assert.deepEqual(Object.keys(f.notifications), ['notice']);
  assert.equal(f.saved().outbox.notice, undefined);
});

test('the worker detects an unavailable page before rows arrive and can return to chats', async () => {
  const f = fixture();
  Object.assign(f.state, { doc: null, ready: false, pageCheckAt: 0 });
  f.controls.ping = false;
  await f.plan();
  await settle();
  assert.equal((await f.popup('ui:status')).tabBlock, 'page');
  assert.equal((await f.popup('ui:return-to-chats')).ok, true);
  assert.equal(f.controls.lastTabUpdate.url, CHAT_URL);
});

test('recognized rows are read before startup completes and a later replay does not requeue them', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  const rows = [{ id: 'recognized', title: 'Fixture', at: START - 30 * MINUTE, precision: 'minute' }];
  assert.equal((await f.report({ complete: false, partial: true, skipped: 1, scanned: 1, rows })).ok, true);
  await f.plan();
  await settle();
  assert.deepEqual(f.reads, ['recognized']);
  assert.equal((await f.report({ complete: true, partial: true, skipped: 1, scanned: 1, rows,
    recoveryRanges: [{ first: 2, last: 2, before: { position: 1, key: 'recognized' } }] })).ok, true);
  await f.plan();
  await settle();
  assert.deepEqual(f.reads, ['recognized']);
  assert.match((await f.popup('ui:status')).scanStatus, /— 1/);
  const { recovery } = await f.recovery();
  assert.equal((await f.report({ recovery: true, recoveryId: recovery.id,
    results: [{ position: 2, resolved: true, rowId: 'recovered' }],
    rows: [{ id: 'recovered', title: 'Fixture', at: START - 35 * MINUTE, precision: 'minute' }] })).ok, true);
  await f.plan();
  await settle();
  assert.deepEqual(f.reads, ['recognized', 'recovered']);
});

test('all 181 skipped positions receive a bounded attempt and an in-flight batch survives reload', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  assert.equal((await f.report({ complete: true, partial: true, skipped: 181, scanned: 0, rows: [],
    recoveryRanges: [{ first: 2, last: 182, before: { position: 1, key: 'before' },
      after: { position: 183, key: 'after' } }] })).ok, true);
  const first = (await f.recovery()).recovery;
  assert.equal(first.targets.length, 8);
  assert.equal(first.targets[0].position, 2);
  await f.reload();
  assert.equal((await f.recovery()).recovery.id, first.id);
  const attempted = [];
  let batch = first;
  while (batch) {
    assert.ok(batch.targets.length <= 8);
    const results = batch.targets.map(({ position }) => ({ position, resolved: position !== 2, rowId: 'row-' + position }));
    attempted.push(...results.map(result => result.position));
    const report = { recovery: true, recoveryId: batch.id, results, rows: [] };
    assert.equal((await f.report(report)).ok, true);
    assert.equal((await f.report(report)).ok, true);
    batch = (await f.recovery()).recovery;
    assert.ok(attempted.length <= 182);
  }
  assert.deepEqual(attempted, [...Array.from({ length: 181 }, (_, index) => index + 2), 2]);
  assert.equal(f.saved().coverage.skipped, 1);
});

test('a known chat moved into a skipped position does not resolve the gap or increase coverage', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  const known = { id: 'known', title: 'Known', at: START - 5 * MINUTE, precision: 'minute', position: 1 };
  assert.equal((await f.report({ complete: true, partial: true, skipped: 1, rows: [known],
    recoveryRanges: [{ first: 2, last: 2, before: { position: 1, key: known.id },
      after: { position: 3, key: 'after' } }] })).ok, true);
  let batch = (await f.recovery()).recovery;
  assert.equal(batch.targets[0].before.key, known.id);
  assert.equal((await f.report({ recovery: true, recoveryId: batch.id,
    results: [{ position: 2, resolved: true, rowId: known.id }], rows: [{ ...known, position: 2 }] })).ok, true);
  assert.equal(f.saved().coverage.scanned, 1);
  assert.equal(f.saved().coverage.skipped, 1);
  batch = (await f.recovery()).recovery;
  assert.equal(batch.targets[0].after.key, 'after');
  const recovered = { ...known, id: 'recovered', position: 2 };
  assert.equal((await f.report({ recovery: true, recoveryId: batch.id,
    results: [{ position: 2, resolved: true, rowId: recovered.id }], rows: [known, recovered, recovered] })).ok, true);
  assert.equal(f.saved().coverage.scanned, 2);
  assert.equal(f.saved().coverage.skipped, 0);
});

test('a newly discovered chat is counted once and resolves a gap when its anchors later match', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  const row = { id: 'new', title: 'New', at: START - 5 * MINUTE, precision: 'minute', position: 2 };
  assert.equal((await f.report({ complete: true, partial: true, skipped: 1, rows: [],
    recoveryRanges: [{ first: 2, last: 2, before: { position: 1, key: 'before' },
      after: { position: 3, key: 'after' } }] })).ok, true);
  let batch = (await f.recovery()).recovery;
  assert.equal((await f.report({ recovery: true, recoveryId: batch.id,
    results: [{ position: 2, resolved: false }], rows: [row] })).ok, true);
  assert.equal(f.saved().coverage.scanned, 1);
  assert.equal(f.saved().coverage.skipped, 1);
  batch = (await f.recovery()).recovery;
  assert.equal((await f.report({ recovery: true, recoveryId: batch.id,
    results: [{ position: 2, resolved: true, rowId: row.id }], rows: [row] })).ok, true);
  assert.equal(f.saved().coverage.scanned, 1);
  assert.equal(f.saved().coverage.skipped, 0);
});

test('a rejected ready history logs a reason code without the chat or message metadata', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  f.controls.read = ({ id, job }) => ({ id, identity: '1__2__3', ready: true, startReached: true, complete: true,
    messages: [{ at: job.at, role: 'student', author: 'Fixture name' }] });
  await f.report({ complete: true, partial: true, recoveryRanges: [],
    rows: [{ id: 'id:1__2__3', title: 'Fixture title', at: START - 5 * MINUTE, precision: 'minute' }] });
  await f.plan();
  await settle();
  const failure = f.saved().shiftLogs.active.events.find(event => event.event === 'chat_check_failed');
  assert.equal(failure.details.reason, 'message_id_missing');
  assert.deepEqual(Object.keys(failure.details).sort(), ['chat_ref', 'reason']);
  assert.equal(failure.details.chat_ref, logged(f, 'notification_decision')[0].chat_ref);
  assert.doesNotMatch(JSON.stringify(f.saved().shiftLogs), /1__2__3|Fixture name|Fixture title/u);
  assert.equal(f.saved().checked, 0);
});

test('a minute overlapping the startup cutoff is retried while exact history is decided precisely', async () => {
  const at = START - 45 * MINUTE;
  const cutoff = at + 30_000;
  for (const [time, precision, checked, failure, earlierAt] of [
    [at, 'minute', 0, 'message_time_unconfirmed'],
    [cutoff, 'exact', 0, undefined],
    [cutoff + 1, 'exact', 1, undefined],
    [at, 'minute', 0, 'message_time_unconfirmed', cutoff - 1],
    [at, 'minute', 1, undefined, cutoff + 1]
  ]) {
    const f = fixture();
    f.state.scan.startupCutoff = cutoff;
    f.controls.read = ({ id }) => ({ id, identity: '1__2__3', ready: true, startReached: true, complete: true,
      messages: [
        ...(Number.isFinite(earlierAt) ? [{ id: 'earlier', at: earlierAt, precision: 'exact', role: 'service' }] : []),
        { id: 'tail', at: time, precision, role: 'student', author: 'Fixture' }
      ] });
    await f.report({ complete: true, partial: true, recoveryRanges: [],
      rows: [{ id: 'id:1__2__3', title: 'Fixture', at, precision: 'minute' }] });
    await f.plan();
    await settle();

    const saved = f.saved();
    assert.equal(saved.checked, checked);
    assert.equal(saved.shiftLogs.active.events.find(event => event.event === 'chat_check_failed')?.details.reason, failure);
    assert.equal(Boolean(saved.scan.chats['id:1__2__3'].pending), Boolean(failure));
  }
});

test('startup block is visible before rows are ready and logs only transitions', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  f.state.ready = false;
  f.state.pageCheckAt = 0;
  await f.startupBlock('in_use');
  await f.plan();
  await settle();
  const waiting = await f.popup('ui:status');
  assert.equal(waiting.ready, false);
  assert.equal(waiting.scanComplete, null);
  assert.equal(waiting.tabBlock, 'in_use');
  await f.startupBlock('in_use');
  await f.startupBlock('draft');
  assert.equal((await f.popup('ui:status')).tabBlock, 'draft');
  await f.startupBlock('');
  assert.equal((await f.popup('ui:status')).tabBlock, '');
  assert.deepEqual(f.saved().shiftLogs.active.events.filter(event => event.event.startsWith('chat_list_'))
    .map(event => [event.event, event.details.reason ?? event.details.previousReason]),
  [['chat_list_deferred', 'in_use'], ['chat_list_deferred', 'draft'], ['chat_list_resumed', 'draft']]);

  await f.report({ complete: true, rows: [], recoveryRanges: [] });
  await f.startupBlock('in_use');
  assert.equal((await f.popup('ui:status')).tabBlock, '');
});

test('stopping the targeted search at the time boundary has a distinct journal code', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  f.controls.read = () => ({ ready: false, reasonCode: 'row_time_boundary' });
  await f.report({ complete: true, partial: true, recoveryRanges: [],
    rows: [{ id: 'target', title: 'Fixture title', at: START - 5 * MINUTE, precision: 'minute' }] });
  await f.plan();
  await settle();
  const failure = f.saved().shiftLogs.active.events.find(event => event.event === 'chat_check_failed');
  assert.equal(failure.details.reason, 'row_time_boundary');
});

test('an unavailable range before the time boundary has its own journal code', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  f.controls.read = () => ({ ready: false, reasonCode: 'row_range_unavailable' });
  await f.report({ complete: true, partial: true, recoveryRanges: [],
    rows: [{ id: 'target', title: 'Fixture title', at: START - 5 * MINUTE, precision: 'minute' }] });
  await f.plan();
  await settle();
  const failure = f.saved().shiftLogs.active.events.find(event => event.event === 'chat_check_failed');
  assert.equal(failure.details.reason, 'row_range_unavailable');
});

test('a busy tab defers the entire queue and resumes immediately on read completion', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  const rows = Array.from({ length: 16 }, (_, index) => ({
    id: 'chat-' + index, title: 'Fixture', at: START - 5 * MINUTE - index * MINUTE, precision: 'minute'
  }));
  f.controls.read = () => ({ blocked: true, tabBlock: 'read_busy' });
  await f.report({ complete: true, partial: true, recoveryRanges: [], rows });
  await f.plan();
  await settle();
  assert.equal(f.reads.length, 1);
  assert.equal(f.saved().tabBlock.reason, 'read_busy');
  for (let attempt = 0; attempt < 3; attempt++) await f.plan();
  await f.wake();
  await f.plan();
  await settle();
  assert.equal(f.reads.length, 1);
  f.advance(10_000);
  await f.plan();
  await settle();
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[0], f.reads[1]);
  const deferred = f.saved().shiftLogs.active.events.filter(event => event.event === 'chat_check_deferred');
  assert.deepEqual(deferred.map(event => event.details.reason), ['read_busy']);
  f.controls.read = null;
  await f.wake({ readReady: true });
  await f.plan();
  await settle();
  for (let pass = 0; pass < rows.length - 1; pass++) {
    await f.plan();
    await settle();
  }
  assert.equal(f.saved().checked, rows.length);
});

test('completion delivered before a busy reply still allows the next read', async () => {
  const f = fixture();
  f.state.scan.startupCutoff = START - 45 * MINUTE;
  f.controls.read = async () => {
    f.controls.read = null;
    await f.wake({ readReady: true });
    return { blocked: true, tabBlock: 'read_busy' };
  };
  await f.report({ complete: true, partial: true, recoveryRanges: [],
    rows: [{ id: 'target', title: 'Fixture', at: START - 5 * MINUTE, precision: 'minute' }] });
  await f.plan();
  await settle();
  assert.equal(f.saved().tabBlock.retryAt, START);
  await f.plan();
  await settle();
  assert.equal(f.saved().checked, 1);
});

test('a schedule failure records the fixed cause without the underlying error details', async () => {
  const f = fixture();
  f.state.scan.roster = null;
  f.controls.useRealSchedule = true;
  await f.plan();
  await settle();
  const failure = f.saved().shiftLogs.active.events.find(event => event.event === 'schedule_failed');
  assert.equal(failure.details.reason, 'schedule_config');
  assert.deepEqual(Object.keys(failure.details).sort(), ['hourMsk', 'reason']);
});

test('the journal waits for a first confirmed duty hour even across a schedule retry', async () => {
  const f = fixture();
  f.state.scan.roster = null;
  const requests = [];
  f.controls.schedule = async (date, hour) => {
    requests.push([date, hour]);
    throw Object.assign(new Error('Schedule timed out'), { code: 'schedule_timeout' });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.plan();
    await settle();
    assert.equal(f.saved().shiftLogs.active.lastDutyPeriod, null);
    f.advance(5 * MINUTE);
  }
  assert.deepEqual(requests, [['2026-11-27', 13], ['2026-11-27', 13]]);
  assert.equal(f.saved().shiftLogs.active.events.some(event => event.details?.scope === 'journal'), false);

  f.controls.schedule = async () => ({ names: ['Иван Петров'], directory: ['Иван Петров'] });
  await f.plan();
  await settle();
  assert.equal(f.saved().shiftLogs.active.lastDutyPeriod, Date.UTC(2026, 10, 27, 10));
});

test('failed manual starts remove only the tabs the attempts created', async () => {
  const f = fixture();
  Object.assign(f.state, { tab: null, lastWatchTab: null, doc: null, ready: false });
  f.state.scan.enabled = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    f.controls.failStorage = true;
    assert.equal((await f.popup('ui:start')).ok, false);
  }
  assert.deepEqual(f.created, [2, 3]);
  assert.deepEqual(f.removed, f.created);
  assert.equal(f.saved().scan.enabled, false);
});

test('a failed manual start keeps a previously existing tab', async () => {
  const f = fixture();
  Object.assign(f.state, { tab: null, doc: null, ready: false });
  f.state.scan.enabled = false;
  f.controls.failStorage = true;
  assert.equal((await f.popup('ui:start')).ok, false);
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.removed, []);
});

test('starting Chrome with an active state from the previous browser session waits for the start button', async () => {
  const f = fixture();
  f.state.scan.chats[FREE_CHAT_ID] = { id: FREE_CHAT_ID, at: START, binding: { curator: 'Иван Петров' } };
  f.state.scan.dismissedFree.other = { archivedAt: START };
  f.startBrowser();
  await f.plan();
  await settle();

  const stopped = await f.popup('ui:status');
  assert.equal(stopped.active, false);
  assert.equal(f.saved().tab, null);
  assert.equal(f.saved().lastWatchTab, null);
  assert.deepEqual(Object.keys(f.saved().scan.chats), []);
  assert.deepEqual(Object.keys(f.saved().scan.dismissedFree), []);
  assert.deepEqual(f.created, []);
  await f.plan();
  await settle();
  assert.deepEqual(f.created, []);

  const started = await f.popup('ui:start');
  assert.equal(started.ok, true);
  assert.deepEqual(f.created, [2]);
  assert.equal((await f.popup('ui:status')).active, true);
  assert.equal(f.saved().tab, 2);
});

for (const condition of ['active', 'paused', 'missed event']) {
  test('closing the target ends the ' + condition + ' shift and clears bindings, archive, and alerts', async () => {
    const f = fixture();
    const boundId = 'id:1__2__5';
    f.state.scan.chats[boundId] = { id: boundId, title: 'Bound', at: START, binding: {
      id: boundId, curator: 'Иван Петров', replyAt: START, period: f.state.scan.period
    } };
    f.state.scan.dismissedFree[FREE_CHAT_ID] = { archivedAt: START };
    f.state.routes.route = { id: boundId, tab: 1, boot: 'fixture-boot' };
    f.notifications.route = { title: 'Chat' };
    await f.plan();
    await settle();
    assert.ok(f.saved().shiftLogs.active);

    f.closeTab(99);
    await settle();
    assert.equal((await f.popup('ui:status')).active, true);

    if (condition === 'paused') {
      await f.popup('ui:stop');
      assert.equal(f.saved().lastWatchTab, 1);
      f.controls.failStorage = true;
    }
    f.closeTab(1, { emit: condition !== 'missed event', isWindowClosing: condition === 'paused' });
    await settle();
    f.advance(MINUTE);
    await f.plan();
    await settle();
    await f.plan();
    await settle();

    const saved = f.saved();
    assert.equal(saved.scan.enabled, false);
    assert.equal(saved.tab, null);
    assert.equal(saved.lastWatchTab, null);
    assert.deepEqual(Object.keys(saved.scan.chats), []);
    assert.deepEqual(Object.keys(saved.scan.dismissedFree), []);
    assert.deepEqual(Object.keys(saved.outbox), []);
    assert.deepEqual(Object.keys(saved.routes), []);
    assert.deepEqual(Object.keys(f.notifications), []);
    assert.equal(saved.shiftLogs.active, null);
    assert.deepEqual(f.created, []);
    const log = decodeURIComponent(f.controls.lastDownload.url);
    assert.match(log, condition === 'paused' ? /"reason":"window_closed"/u : /"reason":"tab_closed"/u);
    assert.match(log, /"clearedBindings":1/u);
    assert.equal(saved.scan.curatorName, 'Иван Петров');
  });
}

for (const failCreate of [false, true]) {
  test(`manual start closes a paused shift with a missing tab${failCreate ? ' even when the new tab fails to open' : ''}`, async () => {
    const f = fixture();
    const boundId = 'id:1__2__5';
    f.state.scan.chats[boundId] = { id: boundId, title: 'Bound', at: START, binding: {
      id: boundId, curator: 'Иван Петров', replyAt: START, period: f.state.scan.period
    } };
    f.state.scan.dismissedFree[FREE_CHAT_ID] = { archivedAt: START };
    f.state.routes.route = { id: boundId, tab: 1, boot: 'fixture-boot' };
    f.notifications.route = { title: 'Chat' };
    await f.plan();
    await settle();
    assert.equal((await f.popup('ui:status')).bindings, 1);
    assert.equal((await f.popup('ui:stop')).ok, true);
    f.closeTab(1, { emit: false });
    f.controls.failCreate = failCreate;

    assert.equal((await f.popup('ui:start')).ok, !failCreate);
    await f.plan();
    await settle();
    assert.equal((await f.popup('ui:status')).bindings, 0);
    const saved = f.saved();
    assert.equal(saved.scan.enabled, !failCreate);
    assert.equal(saved.tab, failCreate ? null : 2);
    assert.deepEqual(f.created, failCreate ? [] : [2]);
    assert.deepEqual(Object.keys(saved.scan.dismissedFree), []);
    assert.deepEqual(Object.keys(saved.outbox), []);
    assert.deepEqual(Object.keys(saved.routes), []);
    assert.deepEqual(Object.keys(f.notifications), []);
    const log = decodeURIComponent(f.controls.lastDownload.url);
    assert.match(log, /"reason":"tab_closed"/u);
    assert.match(log, /"clearedBindings":1/u);
  });
}

test('a retired duty hour is requested after waking and closes only the journal', async () => {
  const f = fixture();
  await f.plan();
  await settle();
  const firstDuty = f.saved().shiftLogs.active.lastDutyPeriod;
  f.advance(2 * HOUR);
  const queriedHours = [];
  f.controls.schedule = async (_, hour) => {
    queriedHours.push(hour);
    return { names: [], directory: [] };
  };
  await f.plan();
  await settle();
  assert.ok(queriedHours.includes(14));
  assert.equal(f.saved().shiftLogs.pending[0].endedAt, firstDuty + HOUR);
  assert.equal(f.saved().scan.period, firstDuty + 2 * HOUR);
});

test('fallback uses a binary download and records the filename returned by Chrome', async () => {
  const f = fixture();
  f.prepareReport();
  await f.plan();
  await settle();
  assert.match(f.controls.lastDownload.url, /^data:application\/octet-stream,/);
  assert.equal(f.saved().shiftLogs.lastExport.filename, 'renamed-shift.log');
  assert.equal(f.saved().shiftLogs.lastExport.where, 'downloads');
});
