import test from 'node:test';
import assert from 'node:assert/strict';
import {APP_ID, MAX_GROUPS, MAX_MEMBERS, initializeBridge, findPeople, safeMessage} from '../vk.js';

const token = 'test-token-not-for-display';
const group = (id = 10, extra = {}) => ({id, name: `Группа ${id}`, is_closed: 0, ...extra});
const response = (count, items) => ({response: {count, items}});

function fakeBridge(pages = [], auth = {access_token: token, scope: 'groups'}) {
  const calls = [];
  return {
    calls,
    async send(event, params) {
      calls.push({event, params, time: Date.now()});
      if (event === 'VKWebAppInit') return {result: true};
      if (event === 'VKWebAppGetAuthToken') return typeof auth === 'function' ? auth() : auth;
      assert.equal(event, 'VKWebAppCallAPIMethod');
      assert.ok(pages.length, 'Unexpected API request');
      const page = pages.shift();
      return typeof page === 'function' ? page(params) : page;
    },
  };
}

// Виртуальные часы: реальные паузы и зависшие запросы не замедляют тесты.
async function run(t, action) {
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 0});
  let finished = false;
  const promise = action().finally(() => {finished = true;});
  promise.catch(() => {});
  for (let step = 0; step < 400 && !finished; step += 1) {
    await new Promise(resolve => setImmediate(resolve));
    if (!finished) t.mock.timers.tick(400);
  }
  assert.ok(finished, 'Search did not finish within the test time limit');
  return promise;
}

function apiCalls(bridge) {
  return bridge.calls.filter(call => call.event === 'VKWebAppCallAPIMethod');
}

function safeFailure(error) {
  assert.equal(typeof safeMessage(error), 'string');
  assert.ok(!JSON.stringify(error).includes(token));
  assert.ok(!safeMessage(error).includes(token));
  return true;
}

test('initializes once on startup; each search requests its own permission without another Init', async t => {
  const bridge = fakeBridge([response(0, []), response(0, [])]);
  await run(t, async () => {
    await Promise.all([initializeBridge(bridge), initializeBridge(bridge)]);
    assert.deepEqual(bridge.calls.map(call => call.event), ['VKWebAppInit']);
    await findPeople(bridge, 'книги');
    await findPeople(bridge, 'фото');
  });
  assert.equal(bridge.calls.filter(call => call.event === 'VKWebAppInit').length, 1);
  const authCalls = bridge.calls.filter(call => call.event === 'VKWebAppGetAuthToken');
  assert.equal(authCalls.length, 2);
  assert.deepEqual(authCalls[0].params, {app_id: APP_ID, scope: 'groups'});
});

test('rejects unsuccessful initialization and does not request permission', async () => {
  let calls = 0;
  const bridge = {send: async () => {calls += 1; return {result: false};}};
  await assert.rejects(initializeBridge(bridge), /Не удалось запустить/);
  await assert.rejects(initializeBridge(bridge), /Не удалось запустить/);
  assert.equal(calls, 1);
});

test('normalizes topic and merges short, overlapping pages into sorted unique IDs', async t => {
  const bridge = fakeBridge([
    response(2, [group(10), group(20)]),
    response(5, [9, 2]),
    response(5, [2, 5]),
    response(5, [1]),
    response(2, [5, 12]),
  ]);
  const progress = [];
  const result = await run(t, () => findPeople(bridge, '  фото \n  школа  ', text => progress.push(text)));
  assert.deepEqual(result, {
    ids: [1, 2, 5, 9, 12], groups: [{id: 10, name: 'Группа 10'}, {id: 20, name: 'Группа 20'}],
    limited: false, warnings: [],
  });
  const calls = apiCalls(bridge);
  assert.equal(calls[0].params.method, 'groups.search');
  assert.equal(calls[0].params.params.q, 'фото школа');
  assert.equal(calls[0].params.params.count, MAX_GROUPS);
  assert.deepEqual(calls.slice(1).map(call => call.params.params.offset), [0, 2, 4, 0]);
  assert.ok(calls.slice(1).every(call => call.params.params.sort === 'id_asc'));
  assert.ok(calls.slice(1).every((call, index) => call.time - calls[index].time >= 400));
  assert.ok(progress.every(text => typeof text === 'string' && !text.includes(token)));
});

test('caps collection at 5000 members and reports broader search and member limits', async t => {
  const bridge = fakeBridge([
    response(100, [group()]),
    ...Array.from({length: 5}, (_, page) => response(9000, Array.from({length: 1000}, (_, i) => page * 1000 + i + 1))),
  ]);
  const result = await run(t, () => findPeople(bridge, 'книги'));
  assert.equal(result.ids.length, MAX_MEMBERS);
  assert.equal(result.ids.at(-1), 5000);
  assert.equal(result.limited, true);
  assert.equal(apiCalls(bridge).length, 6);
  assert.deepEqual(apiCalls(bridge).slice(1).map(call => call.params.params.offset), [0, 1000, 2000, 3000, 4000]);
});

test('skips closed and deactivated communities without replacing them', async t => {
  const bridge = fakeBridge([
    response(3, [group(10, {is_closed: 1}), group(20, {deactivated: 'deleted'}), group(30)]),
    response(0, []),
  ]);
  const result = await run(t, () => findPeople(bridge, 'книги'));
  assert.deepEqual(result.ids, []);
  assert.deepEqual(result.groups, [{id: 30, name: 'Группа 30'}]);
  assert.equal(result.warnings.length, 2);
  assert.equal(apiCalls(bridge).length, 2);
});

test('does not collect a duplicate community twice', async t => {
  const bridge = fakeBridge([response(2, [group(), group()]), response(1, [15])]);
  const result = await run(t, () => findPeople(bridge, 'книги'));
  assert.deepEqual(result.ids, [15]);
  assert.equal(result.groups.length, 1);
  assert.equal(apiCalls(bridge).length, 2);
});

test('rejects invalid topics before asking VK for permission', async () => {
  const bridge = fakeBridge();
  for (const topic of [null, undefined, 123, '', '  ', ' а ', 'a'.repeat(201)]) {
    await assert.rejects(findPeople(bridge, topic), /от 2 до 200/);
  }
  assert.equal(bridge.calls.length, 0);
});

test('requires a token and exact groups scope before any API request', async () => {
  for (const auth of [{}, {access_token: token}, {access_token: token, scope: 'wall, mygroups'}, {scope: 'groups'}, {access_token: ' ', scope: 'groups'}]) {
    const bridge = fakeBridge([], auth);
    await assert.rejects(findPeople(bridge, 'книги'), /доступ groups/);
    assert.equal(apiCalls(bridge).length, 0);
  }
});

test('a denied permission has a safe message and never calls API', async () => {
  const bridge = fakeBridge([], () => {throw {error_data: {error_code: 4, error_reason: token}};});
  await assert.rejects(findPeople(bridge, 'книги'), safeFailure);
  assert.equal(apiCalls(bridge).length, 0);
});

test('known errors and arbitrary raw errors cannot leak their payload', () => {
  for (const code of [5, 6, 14, 15, 18, 29, 200, 203, 1051, 999]) {
    assert.ok(!safeMessage({error_data: {error_code: code, error_msg: token}}).includes(token));
    assert.ok(!safeMessage({error_code: code, request_params: token}).includes(token));
  }
  assert.ok(!safeMessage(new Error(token)).includes(token));
  assert.equal(typeof safeMessage({error_code: 'toString'}), 'string');
  assert.equal(safeMessage({error_type: 'client_error', error_data: {error_code: 5}}), safeMessage(null));
});

test('a rate limit on a later page rejects the whole search rather than returning collected IDs', async t => {
  const bridge = fakeBridge([
    response(1, [group()]), response(3, [11, 12]),
    {error: {error_code: 6, error_msg: token, request_params: [{value: token}]}},
  ]);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => {
    safeFailure(error);
    assert.match(safeMessage(error), /Слишком много запросов/);
    assert.equal(error.ids, undefined);
    return true;
  });
});

test('rejects missing, repeated, oversized or invalid member pages', async t => {
  const cases = [
    [response(1, [])],
    [response(3, [1]), response(3, [1])],
    [response(1001, Array.from({length: 1001}, (_, i) => i + 1))],
    ...[0, -1, true, '42', null, 1.5, Number.MAX_SAFE_INTEGER + 1].map(id => [response(1, [id])]),
    [{response: {count: 1, items: null}}],
    [response(-1, [])],
    [response(0, [1])],
  ];
  await run(t, async () => {
    for (const pages of cases) {
      const bridge = fakeBridge([response(1, [group()]), ...pages]);
      await assert.rejects(findPeople(bridge, 'книги'), /некорректные данные/);
    }
  });
});

test('rejects malformed community results', async () => {
  const cases = [
    response(1, []), response(1, [group(-1)]), response(1, [group(1, {name: ''})]),
    response(4, [group(1), group(2), group(3), group(4)]), {response: {items: []}},
  ];
  for (const page of cases) {
    await assert.rejects(findPeople(fakeBridge([page]), 'книги'), /некорректные данные/);
  }
});

test('permission timeout requires reload and prevents subsequent requests on this page', async t => {
  const bridge = fakeBridge([], () => new Promise(() => {}));
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => error.reloadRequired === true && safeFailure(error));
  await assert.rejects(findPeople(bridge, 'фото'), error => error.reloadRequired === true);
  assert.equal(bridge.calls.length, 1);
  assert.equal(Date.now(), 60000);
});

test('API timeout is 15 seconds and never returns a partial result', async t => {
  const bridge = fakeBridge([response(1, [group()]), () => new Promise(() => {})]);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => error.reloadRequired === true && safeFailure(error));
  assert.equal(apiCalls(bridge).length, 2);
  assert.ok(Date.now() >= 15400 && Date.now() <= 15600);
  await assert.rejects(findPeople(bridge, 'фото'), error => error.reloadRequired === true);
  assert.equal(apiCalls(bridge).length, 2);
});

test('a collection has a 90 second budget after permission, even with slow valid pages', async t => {
  let id = 0;
  const slowPage = () => new Promise(resolve => setTimeout(() => resolve(response(5000, [++id])), 14000));
  const auth = () => new Promise(resolve => setTimeout(() => resolve({access_token: token, scope: 'groups'}), 20000));
  const bridge = fakeBridge([response(1, [group()]), ...Array.from({length: 10}, () => slowPage)], auth);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => error.reloadRequired === true && safeFailure(error));
  assert.ok(Date.now() >= 110000 && Date.now() <= 110400);
  assert.ok(apiCalls(bridge).length <= 8);
});

test('initialization timeout also blocks retries until reload', async t => {
  let calls = 0;
  const bridge = {send: () => {calls += 1; return new Promise(() => {});}};
  await assert.rejects(run(t, () => initializeBridge(bridge)), error => error.reloadRequired === true);
  await assert.rejects(initializeBridge(bridge), error => error.reloadRequired === true);
  await assert.rejects(findPeople(bridge, 'книги'), error => error.reloadRequired === true);
  assert.equal(calls, 1);
});

test('skips a denied community and reads the next one for both API error shapes', async t => {
  await run(t, async () => {
    for (const code of [15, 203]) {
      for (const rejected of [false, true]) {
        const denied = {error_code: code, error_msg: token, request_params: [{value: token}]};
        const bridge = fakeBridge([
          response(2, [group(10), group(20)]),
          rejected ? () => {throw {error_type: 'api_error', error_data: denied};} : {error: denied},
          response(2, [82, 81]),
        ]);
        const result = await findPeople(bridge, 'программирование');
        assert.deepEqual(result.ids, [81, 82]);
        assert.deepEqual(result.groups, [{id: 20, name: 'Группа 20'}]);
        assert.equal(result.warnings.length, 1);
        assert.match(result.warnings[0], /groups\.getMembers/);
        assert.match(result.warnings[0], new RegExp('\\b' + code + '\\b'));
        assert.match(result.warnings[0], /\b10\b/);
        assert.match(result.warnings[0], /offset[ =:]?0/);
        assert.ok(!JSON.stringify(result).includes(token));
        assert.deepEqual(apiCalls(bridge).slice(1).map(call => call.params.params.group_id), [10, 20]);
      }
    }
  });
});

test('discards only the failed community when a later page is denied', async t => {
  const bridge = fakeBridge([
    response(3, [group(10), group(20), group(30)]),
    response(2, [101, 999]),
    response(3, [999, 202]),
    {error: {error_code: 15, error_msg: token}},
    response(1, [303]),
  ]);
  const result = await run(t, () => findPeople(bridge, 'фото'));
  assert.deepEqual(result.ids, [101, 303, 999]);
  assert.deepEqual(result.groups.map(item => item.id), [10, 30]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /groups\.getMembers/);
  assert.match(result.warnings[0], /\b20\b/);
  assert.match(result.warnings[0], /offset[ =:]?2/);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(apiCalls(bridge).slice(1).map(call => call.params.params.offset), [0, 0, 2, 0]);
});

test('all denied communities produce an error instead of a successful empty audience', async t => {
  const bridge = fakeBridge([
    response(2, [group(10), group(20)]),
    {error: {error_code: 15, error_msg: token}},
    {error: {error_code: 203, request_params: [token]}},
  ]);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => {
    safeFailure(error);
    assert.match(safeMessage(error), /groups\.getMembers/);
    assert.match(safeMessage(error), /\b10\b/);
    assert.match(safeMessage(error), /\b20\b/);
    assert.equal(error.ids, undefined);
    return true;
  });
  assert.equal(apiCalls(bridge).length, 3);
});

test('only closed communities are not reported as a successful empty audience', async () => {
  const bridge = fakeBridge([response(1, [group(10, {is_closed: 1})])]);
  await assert.rejects(findPeople(bridge, 'книги'), error => {
    safeFailure(error);
    assert.match(safeMessage(error), /\b10\b/);
    return true;
  });
  assert.equal(apiCalls(bridge).length, 1);
});

test('a denied community search remains fatal and identifies groups.search safely', async () => {
  for (const rejected of [false, true]) {
    const denied = {error_code: 15, error_msg: token, request_params: [token]};
    const bridge = fakeBridge([
      rejected ? () => {throw {error_type: 'api_error', error_data: denied};} : {error: denied},
    ]);
    await assert.rejects(findPeople(bridge, 'книги'), error => {
      safeFailure(error);
      assert.equal(error.code, 15);
      assert.match(safeMessage(error), /groups\.search/);
      assert.match(safeMessage(error), /\b15\b/);
      return true;
    });
    assert.equal(apiCalls(bridge).length, 1);
  }
});

test('permission subcodes stay fatal rather than silently skipping communities', async t => {
  await run(t, async () => {
    for (const subcode of [1133, 1134, 9999]) {
      for (const rejected of [false, true]) {
        const denied = {error_code: 15, error_subcode: subcode, error_msg: token};
        const bridge = fakeBridge([
          response(2, [group(10), group(20)]),
          rejected ? () => {throw {error_type: 'api_error', error_data: denied};} : {error: denied},
        ]);
        await assert.rejects(findPeople(bridge, 'книги'), error => {
          safeFailure(error);
          assert.equal(error.code, 15);
          assert.equal(error.subcode, subcode);
          assert.match(safeMessage(error), /groups\.getMembers/);
          assert.ok(safeMessage(error).includes(String(subcode)));
          return true;
        });
        assert.equal(apiCalls(bridge).length, 2);
      }
    }
  });
});

test('authorization, quota and other API errors are not treated as unavailable communities', async t => {
  await run(t, async () => {
    for (const code of [5, 6, 14, 18, 29, 200, 1051]) {
      const bridge = fakeBridge([
        response(2, [group(10), group(20)]),
        {error: {error_code: code, error_msg: token}},
      ]);
      await assert.rejects(findPeople(bridge, 'книги'), error => {
        safeFailure(error);
        assert.equal(error.code, code);
        assert.match(safeMessage(error), /groups\.getMembers/);
        return true;
      });
      assert.equal(apiCalls(bridge).length, 2);
    }
  });
});

test('a client_error with code 15 is not an API permission denial', async t => {
  const bridge = fakeBridge([
    response(2, [group(10), group(20)]),
    () => {throw {error_type: 'client_error', error_data: {error_code: 15, error_reason: token}};},
  ]);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => {
    safeFailure(error);
    assert.notEqual(error.code, 15);
    return true;
  });
  assert.equal(apiCalls(bridge).length, 2);
});


test('a malformed subcode cannot leak data or turn a failure into a skipped community', async t => {
  const bridge = fakeBridge([
    response(2, [group(10), group(20)]),
    () => {throw {error_type: 'api_error', error_data: {error_code: 15, error_subcode: token, error_msg: token}};},
  ]);
  await assert.rejects(run(t, () => findPeople(bridge, 'книги')), error => {
    safeFailure(error);
    assert.equal(error.code, null);
    assert.equal(error.subcode, null);
    return true;
  });
  assert.equal(apiCalls(bridge).length, 2);
});
