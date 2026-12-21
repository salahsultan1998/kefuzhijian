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

async function api(path, body) {
  const options = {cache:'no-store'};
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
  else syncLabel.textContent = '已同步';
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

function drainWrites() {
  if (writing || saveError || !writes.length) return writing;
  showSync();
  writing = (async () => {
    while (writes.length) {
      const {period, key, changes} = writes[0];
      const response = await api('/api/periods/'+period.id+'/edits', {
        key, changes, revision:period.revision || 0
      });
      period.revision = response.revision;
      stalePeriod ||= response.stale;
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
    const agent = current.agents.find(([id]) => field.startsWith(id+'-') || field.startsWith(id+':'));
    const title = label + (agent ? ' · ' + agent[1] : field === 'note' ? ' · 备注' : '');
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
    drainWrites();
    return;
  }
  if ((writes.length || dirtyForm) && !confirm('重新载入会放弃此窗口尚未保存的修改。确认使用服务器记录？')) return;
  writes.length = 0;
  dirtyForm = null;
  location.reload();
}

async function flushEdits() {
  const period = current;
  await drainWrites();
  if (saveError || writes.length || dirtyForm) {
    showSync();
    toast('请先处理未保存的修改');
    return false;
  }
  try {
    const latest = await api('/api/periods/'+period.id+'/revision');
    if (period !== current || writes.length || dirtyForm) return false;
    stalePeriod ||= latest.status !== period.status || latest.revision !== (period.revision || 0)
      || (latest.limits && JSON.stringify(latest.limits) !== JSON.stringify(scoreLimits));
  } catch (error) {
    toast(error.message);
    return false;
  }
  if (stalePeriod) {
    showSync();
    toast('周期或评分配置有更新，请重新载入后再操作');
    return false;
  }
  return true;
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
  await api('/logout', {});
  location.href = '/login';
}

async function loadWorkspace() {
  const state = await api('/api/state');
  cache.set('demo-periods', state['demo-periods'] ?? '[]');
  for (const file of ['app.js','grades.js','imported.js']) {
    await new Promise((resolve,reject) => {
      const script = document.createElement('script');
      script.src = '/static/' + file;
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
