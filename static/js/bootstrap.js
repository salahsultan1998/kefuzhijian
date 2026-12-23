const csrfToken = document.querySelector('meta[name="csrf-token"]').content;
const syncLabel = document.getElementById('save-status');
const retryButton = document.getElementById('retry-save');
const cache = new Map();
const writes = [];
let writing = null;
let saveError = null;
let dirtyForm = null;
let stalePeriod = false;
let confirmingReview = false;
let scoreLimits;
let savedGrades;
let ReviewPage;

async function api(path, body, keepalive = false) {
  const options = {cache:'no-store', keepalive};
  if (body !== undefined) {
    const files = body instanceof FormData;
    options.method = 'POST';
    options.headers = {'X-CSRF-Token':csrfToken};
    if (!files) options.headers['Content-Type'] = 'application/json';
    options.body = files ? body : JSON.stringify(body);
  }
  const response = await fetch(path, options);
  if (response.status === 413) throw Error('文件总大小超过 64 MB');
  if (response.status === 401 && !writes.length && !dirtyForm) location.replace('/login');
  if (response.ok && ['application/pdf', 'application/zip'].includes(response.headers.get('Content-Type')))
    return response.blob();
  const result = await response.json();
  if (!response.ok) {
    const error = Error(result.error || '请求失败，请重试');
    error.status = response.status;
    if (result.field !== undefined) error.conflict = result;
    throw error;
  }
  return result;
}

function showSync() {
  retryButton.hidden = !saveError && !stalePeriod;
  retryButton.textContent = saveError?.conflict ? '核对冲突'
    : saveError && saveError.status !== 409 ? '重试保存' : '重新载入';
  if (saveError) syncLabel.textContent = saveError.message;
  else if (confirmingReview) syncLabel.textContent = '正在确认本页…';
  else if (dirtyForm) syncLabel.textContent = '有未保存的修改';
  else if (writes.length) syncLabel.textContent = '正在保存…';
  else if (stalePeriod) syncLabel.textContent = '其他窗口或评分配置有更新';
  else if (document.getElementById('review-drafts') && current?.reviewSaved?.[module]) {
    const time = new Date(current.reviewSaved[module]).toLocaleTimeString('zh-CN', {hour12:false});
    const drafts = document.getElementById('review-drafts').textContent;
    syncLabel.textContent = (drafts ? '草稿已保存' : '审核已保存') + ' · ' + time;
  } else syncLabel.textContent = '已同步';
}

function markDraft(form) {
  dirtyForm = form;
  showSync();
}

function clearDraft(form) {
  if (form === dirtyForm) dirtyForm = null;
  showSync();
}

const demoStorage = {
  getItem(key) { return cache.get(key) ?? null; },
  setItem(key, value) {
    const before = JSON.parse(cache.get(key) || '{}');
    const after = JSON.parse(value);
    const changes = {};
    for (const [name, next] of Object.entries(after)) {
      if (before[name] == null && next === '') {
        // An untouched empty input has no corresponding field on the server.
        delete after[name];
        continue;
      }
      if (JSON.stringify(before[name]) !== JSON.stringify(next))
        changes[name] = {before:before[name] ?? null, after:next};
    }
    if (!Object.keys(changes).length) return;
    cache.set(key, JSON.stringify(after));
    writes.push({period:current, key, changes});
    drainWrites();
  }
};

async function postEdits(period, key, changes) {
  const response = await api('/api/periods/'+period.id+'/edits', {
    key, changes, revision:period.revision || 0
  });
  savedGrades = null;
  period.revision = response.revision;
  if (response.savedAt) {
    period.reviewSaved ??= {};
    period.reviewSaved[key.split(':').pop()] = response.savedAt;
  }
  stalePeriod ||= response.stale;
}

async function flushDrafts() {
  await drainWrites();
  if (writes.length || saveError) throw Error('请先处理未保存的草稿');
}

function drainWrites() {
  if (writing || saveError || !writes.length) return writing;
  showSync();
  writing = (async () => {
    while (writes.length) {
      const {period, key, changes} = writes[0];
      await postEdits(period, key, changes);
      writes.shift();
    }
  })().catch(error => {
    saveError = error;
  }).finally(() => {
    writing = null;
    showSync();
  });
  return writing;
}

function describeEdit(value) {
  if (value == null) return '待确认';
  if (typeof value !== 'object') return value === '' ? '空白' : String(value);
  if (value.draft) return '草稿 · ' + describeEdit(value.draft);
  return [value.status ?? value.score, value.comment || value.reason].filter(v => v != null).join(' · ') || '待确认';
}

async function retrySaves() {
  if (confirmingReview) return;
  if (saveError?.conflict) {
    if (!leaveForm()) return;
    const {field, saved} = saveError.conflict;
    const {key} = writes[0];
    const values = JSON.parse(cache.get(key));
    const label = key.startsWith('decisions:') ? key.split(':').pop() + ' · 第 ' + (Number(field)+1) + ' 条'
      : key.startsWith('overrides:') ? field.split(':').pop() : key.slice(('scores-' + current.id).length);
    const split = field.lastIndexOf(key.startsWith('scores-') ? '-' : ':');
    const agent = split > 0 && current.agents.find(([id]) => id === field.slice(0, split));
    const title = label + (agent ? ' · ' + agent[1] : '') + (field === 'note' || field.endsWith('-note') ? ' · 备注' : '');
    if (!confirm(title+'\n已保存：'+describeEdit(saved)+'\n本窗口：'+describeEdit(values[field])+
        '\n\n使用已保存的结果并继续保存其他修改？取消可留在当前页面。')) return;
    // Drop only the conflicting field, including any later local edits to that field.
    for (let i = writes.length - 1; i >= 0; i--) {
      if (writes[i].key !== key) continue;
      delete writes[i].changes[field];
      if (!Object.keys(writes[i].changes).length) writes.splice(i, 1);
    }
    if (saved == null) delete values[field];
    else values[field] = saved;
    cache.set(key, JSON.stringify(values));
    saveError = null;
    stalePeriod = true;
    workspace();
    showSync();
    await drainWrites();
    if (!writes.length && !dirtyForm) await openPeriod(periods.indexOf(current), module);
    return;
  }
  if (saveError && saveError.status !== 409) {
    saveError = null;
    await drainWrites();
    if (!saveError && $('#grade-retry')) renderContent();
    return;
  }
  if ((writes.length || dirtyForm) && !confirm('重新载入会放弃此窗口尚未保存的修改。确认使用服务器记录？')) return;
  writes.length = 0;
  dirtyForm = null;
  location.reload();
}

// The panel is replaced on navigation. Ignore a reply to the previous view,
// including an export or finalization check that started on that view.
async function syncResults(panel) {
  const period = current;
  await drainWrites();
  if (!panel.isConnected || period !== current || confirmingReview) return false;
  if (saveError || writes.length || dirtyForm) throw Error('请先处理未保存的修改');
  const revision = period.revision || 0;
  const path = savedGrades ? '/revision' : '/grades';
  const latest = await api('/api/periods/'+period.id+path);
  if (!panel.isConnected || current !== period || confirmingReview || writes.length || dirtyForm
      || revision !== (period.revision || 0)) return false;
  stalePeriod ||= latest.status !== period.status || latest.revision !== revision
    || (latest.limits && JSON.stringify(latest.limits) !== JSON.stringify(scoreLimits));
  if (stalePeriod) {
    showSync();
    throw Error('周期或评分配置有更新，请重新载入后再操作');
  }
  if (latest.grades) savedGrades = latest.grades;
  return true;
}

async function flushEdits() {
  const panel = $('#content');
  try {
    return await syncResults(panel);
  } catch (error) {
    if (panel.isConnected) {
      if (stalePeriod) panel.textContent = error.message;
      else toast(error.message);
    }
    return false;
  }
}

window.addEventListener('beforeunload', event => {
  if (writes.length || dirtyForm || confirmingReview) {
    event.preventDefault();
    event.returnValue = '';
  }
});

async function logout() {
  if (confirmingReview) return;
  if (!leaveForm()) return;
  await drainWrites();
  if (writes.length) return showSync();
  await flushPosition();
  await api('/logout', {});
  location.href = '/login';
}

async function loadWorkspace() {
  const state = await api('/api/state');
  cache.set('demo-periods', state['demo-periods'] ?? '[]');
  ({ReviewPage} = await import('./review-page.mjs'));
  for (const file of ['app.js','grades.js','imported.js']) {
    await new Promise((resolve,reject) => {
      const script = document.createElement('script');
      script.src = '/static/js/' + file;
      script.onload = resolve;
      script.onerror = reject;
      document.body.append(script);
    });
  }
  showSync();
  await startWorkspace();
}

loadWorkspace().catch(error => {
  console.error(error);
  syncLabel.textContent = '加载失败，请刷新重试';
});
