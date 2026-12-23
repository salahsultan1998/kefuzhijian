import test from 'node:test';
import assert from 'node:assert/strict';
import { ReviewPage } from '../static/js/review-page.mjs';

function page(options = {}) {
  return new ReviewPage({
    name: '反馈质量', total: 25, entries: {},
    position: {size: 10, page: 0, filter: '全部'}, readonly: false, ...options,
  });
}

for (const [name, good, bad] of [
  ['反馈质量', '合格', '不合格'],
  ['内容审核', '正常', '错误'],
  ['封禁处理', '正常', '错误'],
]) {
  test(name + ' confirms one batch after flushing drafts, retaining legacy comments', async () => {
    const view = page({name, entries: {1: {comment: '旧备注'}, 3: {status: bad}}});
    view.edit(0, {status: bad});
    view.edit(0, {comment: '复核'});
    view.edit(2, {status: '无法判断'});
    const {done, drafts, bad: errors, good: correct, pending} = view.summary();
    assert.deepEqual([done, drafts, errors, correct, pending], [1, 1, 2, 8, 9]);
    const calls = [];
    await view.confirm({
      flushDrafts: async () => calls.push('flush'),
      savePage: async changes => {
        calls.push('save');
        assert.deepEqual(Object.keys(changes), ['0','1','2','4','5','6','7','8','9']);
        assert.deepEqual(changes[0].before, view.entries[0]);
        assert.deepEqual(changes[0].after, {status: bad, comment: '复核'});
        assert.deepEqual(changes[1].after, {status: good, comment: '旧备注'});
        assert.equal(changes[2].after.status, good);
        assert.deepEqual(changes[4], {before: null, after: {status: good}});
        assert.equal(view.summary().done, 1);
      },
    });
    assert.deepEqual(calls, ['flush', 'save']);
    assert.equal(view.summary().done, 10);
    assert.equal(view.summary().drafts, 0);
    assert.equal(view.visible[0], 10);
  });
}

for (const name of ['内容审核', '封禁处理']) {
  test(name + ' filters original results independently and stops after confirming one side', async () => {
    const results = ['通过', ' 未通过 ', '通过', '未通过', '删除', '无操作', '禁言'];
    const view = page({name, total:results.length, results, entries:{0:{status:'错误'}, 1:{status:'正常'}}});
    view.filterResult('未通过');
    assert.deepEqual(view.visible, [1, 3]);
    view.move(0, '待检查');
    assert.deepEqual(view.visible, [3]);
    view.edit(3, {status:'错误'});
    assert.equal(view.jumpPending(), 3);
    const outcome = await view.confirm({
      flushDrafts:async () => {},
      savePage:async changes => assert.deepEqual(Object.keys(changes), ['3']),
    });
    assert.equal(outcome.resultComplete, true);
    assert.equal(view.summary().done, 3);
    assert.equal(view.summary().pendingInResult, false);
    assert.deepEqual(view.visible, []);
    assert.equal(view.jumpPending(), undefined);
    assert.equal(view.position.result, '未通过');
    view.move(0, '错误');
    assert.deepEqual(view.visible, [3]);
    view.filterResult('通过');
    assert.deepEqual(view.visible, [0]);
    view.move(0, '待检查');
    assert.deepEqual(view.visible, [2]);
    for (const [result, index] of [['删除', 4], ['无操作', 5], ['其他', 6]]) {
      view.filterResult(result);
      assert.deepEqual(view.visible, [index]);
    }
    view.filterResult('');
    assert.deepEqual(view.visible, [2, 4, 5, 6]);
  });
}

test('a saved original result survives paging and resizing, and never filters feedback replies', () => {
  const results = Array.from({length: 50}, (_, i) => i % 2 ? '未通过' : '通过');
  const position = {page:1, size:10, filter:'待检查', result:'通过', anchor:24};
  const view = page({name:'内容审核', total:50, results, position});
  assert.equal(view.visible[0], 20);
  assert.equal(view.filteredCount, 25);
  view.resize(20, 24);
  assert.ok(view.visible.includes(24));
  assert.ok(view.visible.every(index => index % 2 === 0));
  view.returnTo(3);
  assert.ok(view.visible.includes(3));
  assert.equal(view.position.result, undefined);
  const feedback = page({results, position:{size:10, result:'通过'}});
  assert.equal(feedback.filteredCount, 25);
});

test('reopening and undoing a decision restores the original, including its note', () => {
  const original = {status: '不合格', comment: '原备注'};
  const view = page({entries: {4: {...original}}});
  view.edit(4, {status: '合格'});
  assert.equal(view.summary().done, 0);
  assert.equal(view.entries[4].draft.comment, '原备注');
  view.edit(4, {status: '不合格'});
  assert.deepEqual(view.entries[4], original);
  assert.equal(view.summary().done, 1);
  assert.equal(view.summary().drafts, 0);
});

test('a change under the error filter confirms the original rows only', async () => {
  const view = page({entries: {5: {status: '不合格'}, 17: {status: '不合格'}}});
  view.move(0, '不合格');
  view.edit(17, {status: '合格'});
  assert.deepEqual(view.visible, [5, 17]);
  await view.confirm({
    flushDrafts: async () => {},
    savePage: async changes => assert.deepEqual(Object.keys(changes), ['17']),
  });
  assert.equal(view.entries[17].status, '合格');
  assert.equal(view.entries[5].status, '不合格');
});

test('pending filter shrinks without skipping the next original indexes', async () => {
  const view = page({entries: {0: {status: '合格'}, 4: {status: '无法判断'}}});
  view.move(0, '待检查');
  const expected = [1, 2, 3, 5, 6, 7, 8, 9, 10, 11];
  assert.deepEqual(view.visible, expected);
  await view.confirm({
    flushDrafts: async () => {},
    savePage: async changes => assert.deepEqual(Object.keys(changes).map(Number), expected),
  });
  assert.equal(view.position.filter, '待检查');
  assert.equal(view.visible[0], 12);
  assert.equal(view.summary().done, 12);
});

test('resuming finds the same sample after the pending list changes without confirming it', () => {
  const entries = Object.fromEntries(Array.from({length: 10}, (_, i) => [i, {status: '合格'}]));
  const position = {size: 10, page: 1, filter: '待检查', anchor: 17, last: 16};
  const view = page({entries, position});
  assert.equal(view.position.page, 0);
  assert.equal(view.position.anchor, 17);
  assert.equal(view.position.last, 16);
  assert.ok(view.visible.includes(17));
  assert.equal(view.summary().done, 10);
  view.move(1);
  assert.equal(view.position.anchor, undefined);
  assert.equal(view.visible[0], 20);
});

test('numbered navigation keeps first, current and last pages without confirming rows', () => {
  const view = page({total: 223});
  assert.deepEqual(view.pageNumbers(), [1, 2, 3, 4, 5, null, 23]);
  view.edit(0, {status:'不合格'});
  view.move(14);
  assert.deepEqual(view.pageNumbers(), [1, null, 14, 15, 16, null, 23]);
  assert.equal(view.visible[0], 140);
  view.move(22);
  assert.deepEqual(view.pageNumbers(), [1, null, 19, 20, 21, 22, 23]);
  assert.deepEqual(view.visible, [220, 221, 222]);
  assert.equal(view.summary().done, 0);
  assert.equal(view.summary().drafts, 1);
  view.move(0, '不合格');
  assert.equal(view.filteredCount, 1);
  assert.deepEqual(view.pageNumbers(), [1]);
  view.move(0, '合格');
  assert.equal(view.filteredCount, 0);
  assert.deepEqual(view.visible, []);
});

test('resize uses the filtered offset; return and pending jump use original indexes', () => {
  const entries = Object.fromEntries(Array.from({length: 15}, (_, i) => [i, {status: '合格'}]));
  const view = page({entries, total: 47});
  view.move(1, '待检查');
  view.resize(20, 28);
  assert.equal(view.position.size, 20);
  assert.equal(view.visible[0], 15);
  assert.ok(view.visible.includes(28));
  view.returnTo(3);
  assert.equal(view.position.filter, '全部');
  assert.ok(view.visible.includes(3));
  view.resize(10, 3);
  view.jumpPending();
  assert.ok(view.visible.includes(15));
});

for (const failAt of ['flushDrafts', 'savePage']) {
  test(failAt + ' failure retains drafts, progress and original page', async () => {
    const view = page();
    view.move(1, '待检查');
    view.edit(15, {status: '不合格'});
    const state = () => structuredClone([view.visible, view.position, view.entries, view.summary()]);
    const before = state();
    const calls = [];
    const step = name => async () => {
      calls.push(name);
      if (name === failAt) throw new Error('保存失败');
    };
    await assert.rejects(view.confirm({
      flushDrafts: step('flushDrafts'), savePage: step('savePage'),
    }), /保存失败/);
    assert.deepEqual(calls, failAt === 'flushDrafts' ? ['flushDrafts'] : ['flushDrafts', 'savePage']);
    assert.deepEqual(state(), before);
  });
}

test('a finalized review cannot be changed or confirmed', async () => {
  const view = page({readonly: true, entries: {1: {status: '合格'}}});
  view.edit(1, {status: '不合格'});
  await view.confirm({flushDrafts: assert.fail, savePage: assert.fail});
  assert.deepEqual(view.entries, {1: {status: '合格'}});
  assert.equal(view.position.page, 0);
});

test('a pending save locks the exact page until the server acknowledges it', async () => {
  const view = page();
  let release;
  const saved = new Promise(resolve => { release = resolve; });
  const first = view.confirm({flushDrafts: async () => {}, savePage: () => saved});
  view.resize(20, 12);
  view.move(1);
  view.edit(1, {status: '不合格'});
  await view.confirm({flushDrafts: assert.fail, savePage: assert.fail});
  assert.equal(view.visible[0], 0);
  assert.equal(view.position.size, 10);
  assert.deepEqual(view.entries, {});
  release();
  await first;
  assert.equal(view.summary().done, 10);
  assert.equal(view.visible[0], 10);
});

test('export includes only confirmed decisions and leaves drafts intact', () => {
  const entries = {
    0: {status: '合格', draft: {status: '不合格'}},
    1: {status: '无法判断', comment: '缺少上下文'},
    2: {comment: '旧备注'},
  };
  assert.deepEqual(ReviewPage.decisions(entries), {1: entries[1]});
  assert.equal(entries[0].draft.status, '不合格');
});

test('legacy exclusions stay excluded and an unfinished exclusion needs an explicit decision', async () => {
  const view = page({entries:{0:{status:'无法判断'}, 1:{draft:{status:'无法判断', comment:'旧备注'}}}});
  assert.ok(!view.filters.includes('无法判断'));
  const result = await view.confirm({flushDrafts:assert.fail, savePage:assert.fail});
  assert.equal(result.target, 1);
  view.edit(1, {status:'不合格'});
  await view.confirm({flushDrafts:async () => {}, savePage:async changes => {
    assert.ok(!changes[0]);
    assert.deepEqual(changes[1].after, {status:'不合格', comment:'旧备注'});
  }});
});
