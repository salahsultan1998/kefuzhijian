const $ = selector => document.querySelector(selector);
const app = $('#app');
let periods = JSON.parse(demoStorage.getItem('demo-periods') || '[]');
let current;
let module;
const mods = ['反馈速度','反馈质量','内容审核','封禁处理','竞品报告','游戏体验','建议','临时任务','成绩'];
const esc = value => String(value).replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);

function toast(message) {
  const element = document.createElement('div');
  element.className = 'toast';
  element.setAttribute('role', 'status');
  element.textContent = message;
  document.body.append(element);
  setTimeout(() => element.remove(), 3200);
}

function localTime(value) {
  return value ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '早期导入';
}

function periodRow(period, index) {
  const files = period.files?.map(esc).join('<br>') || '旧周期未记录文件名';
  const action = period.deleted ? '' :
    `<button onclick="openPeriod(${index})">${period.status === '已完成' ? '查看定稿' : '继续质检'}</button>`;
  return `<tr><td><b>${esc(period.name)}</b> <small>v${period.version || 1}</small>
    <details><summary>来源文件</summary>${files}</details></td>
    <td data-label="考核日期">${esc(period.start)} 至 ${esc(period.end)}</td><td data-label="创建时间">${localTime(period.created)}</td>
    <td><span class="ledger-status ${period.status === '已完成' ? 'finalized' : ''}">${period.status === '已完成' ? '已定稿' : '进行中'}</span></td>
    <td><div class="period-actions">${action}
    <button onclick="archivePeriod(${index})">${period.deleted ? '恢复' : '归档'}</button>
    <button class="delete-period" onclick="deletePeriod(${index})">删除</button></div></td></tr>`;
}

function showHome(archived = false, filter = '全部') {
  current = null;
  $('.period-heading').replaceChildren();
  history.replaceState(null, '', location.pathname);
  const entries = periods.map((period, index) => ({period, index}))
    .filter(({period}) => period.imported && Boolean(period.deleted) === archived);
  const groups = {
    '全部': entries,
    '进行中': entries.filter(({period}) => period.status !== '已完成'),
    '已定稿': entries.filter(({period}) => period.status === '已完成')
  };
  const rows = groups[filter].map(({period, index}) => periodRow(period, index)).join('');
  app.innerHTML = `<main class="period-list"><div class="row ledger-heading">
    <h1>${archived ? '已归档周期' : '考核周期'}</h1>
    <div class="period-actions"><button onclick="showHome(${!archived})">${archived ? '返回列表' : '查看归档'}</button>
    ${archived ? '' : '<button class="primary" onclick="create()">创建周期</button>'}</div></div>
    <section class="ledger" aria-label="周期列表"><div class="ledger-filters" role="group" aria-label="按周期状态筛选">
    ${Object.entries(groups).map(([name, group]) => `<button aria-pressed="${name === filter}" data-filter="${name}">${name} <span>${group.length}</span></button>`).join('')}</div>
    ${rows ? `<div class="table-scroll"><table><thead><tr><th>周期与版本</th><th>考核日期</th>
      <th>创建时间</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` :
      `<div class="ledger-empty"><span class="sheet-icon" aria-hidden="true"></span><h2>${entries.length ? '暂无' + filter + '周期' : archived ? '暂无归档周期' : '尚未创建考核周期'}</h2>
      ${!entries.length && !archived ? '<p>创建周期时，请准备用户反馈 CSV 和审核明细 Excel。</p>' : ''}</div>`}</section></main>`;
  for (const button of app.querySelectorAll('[data-filter]')) {
    button.onclick = () => {
      showHome(archived, button.dataset.filter);
      app.querySelector('[aria-pressed="true"]').focus();
    };
  }
}

async function home() {
  if (!leaveForm()) return;
  app.setAttribute('inert', '');
  try {
    await drainWrites();
    if (writes.length) return showSync();
    await flushPosition();
    const state = await api('/api/state');
    periods = JSON.parse(state['demo-periods'] || '[]');
    stalePeriod = false;
    showHome();
    showSync();
  } catch (error) { toast(error.message); }
  finally { app.removeAttribute('inert'); }
}

async function archivePeriod(index) {
  const period = periods[index];
  if (!period.deleted && !confirm('归档后可在「查看归档」里恢复。确认归档 '+period.name+' v'+(period.version || 1)+'？')) return;
  try {
    const result = await api('/api/periods/'+period.id+'/archive', {archived:!period.deleted});
    periods = result.periods;
    showHome();
    toast(period.deleted ? '已恢复周期' : '已归档，可从归档列表恢复');
  } catch (error) { toast(error.message); }
}

function deletePeriod(index) {
  const period = periods[index];
  const final = period.status === '已完成';
  const dialog = document.createElement('dialog');
  dialog.className = 'period-delete';
  dialog.setAttribute('aria-labelledby', 'delete-title');
  dialog.innerHTML = `<form>
    <h2 id="delete-title">删除考核周期</h2>
    <b>${esc(period.name)} · v${period.version || 1}</b>
    <small>${esc(period.start)} 至 ${esc(period.end)} · ${final ? '已定稿' : '进行中'}</small>
    <p>此版本的抽检样本、审核记录、分数、备注和补录信息将永久删除，无法恢复。其他版本不受影响。</p>
    ${final ? '<label><input type="checkbox" required>我确认同时删除已定稿成绩</label>' : ''}
    <p role="alert" hidden></p>
    <div class="period-actions"><button type="button" autofocus>取消</button>
      <button class="danger" type="submit">确认删除</button></div></form>`;
  const form = dialog.querySelector('form');
  const submit = form.querySelector('[type=submit]');
  const cancel = form.querySelector('[type=button]');
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => { if (submit.disabled) event.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    cancel.disabled = submit.disabled = true;
    try {
      const result = await api('/api/periods/'+period.id+'/delete', {
        confirm:true, confirmFinal:form.querySelector('input')?.checked, archived:Boolean(period.deleted),
        revision:period.revision || 0, status:period.status
      });
      periods = result.periods;
      if (loadedPeriod === period.id) {
        loadedPeriod = importedData = savedGrades = review = null;
        reviewPositions.clear();
        cache.clear();
      }
      try {
        localStorage.removeItem('module:'+period.id);
        for (const name of reviewColumns) localStorage.removeItem('review-position:'+period.id+':'+name);
      } catch { /* Browser storage is optional. */ }
      dialog.close();
      showHome(Boolean(period.deleted));
      toast('已删除 '+period.name+' v'+period.version);
    } catch (error) {
      cancel.disabled = submit.disabled = false;
      const alert = form.querySelector('[role=alert]');
      alert.textContent = error.message;
      alert.hidden = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}

function create() {
  app.innerHTML = `<main class="create-page"><div class="create-heading"><h1>创建考核周期</h1></div>
    <form class="panel create-form" id="upload-form">
      <div class="upload-pair">
        ${[['feedback','用户反馈','CSV','.csv'],['audit','审核明细','Excel','.xlsx,.xls']].map(([id,label,format,accept]) =>
          `<div class="file-section"><label class="file-picker">
            <span class="file-picker-title">${label} · ${format}</span>
            <input type="file" name="${id}_file" id="${id}-file" accept="${accept}" required>
            <span class="file-selection">选择文件</span></label></div>`).join('')}
      </div>
      <div id="preview" aria-live="polite"></div>
      <div class="create-actions"><button type="button" onclick="showHome()">取消</button>
        <button id="create-submit" class="primary" disabled>核对文件</button></div>
    </form></main>`;
  const form = $('#upload-form');
  const submit = $('#create-submit');
  const preview = $('#preview');
  const inputs = [...form.querySelectorAll('input[type=file]')];
  let checked;
  form.onchange = event => {
    if (event.target.type !== 'file') return;
    const file = event.target.files[0];
    event.target.nextElementSibling.textContent = file ? file.name : '选择文件';
    checked = null;
    preview.innerHTML = '';
    submit.textContent = '核对文件';
    submit.disabled = !inputs.every(input => input.files.length);
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const payload = checked ? {token:checked.token, newVersion:Boolean(checked.matches.length)} : new FormData(form);
    submit.textContent = checked ? '正在创建…' : '正在核对…';
    for (const element of form.elements) element.disabled = true;
    try {
      const result = await api('/api/import', payload);
      if (result.id) {
        history.replaceState(null, '', '#'+result.id);
        location.reload();
        return;
      }
      checked = result.token ? result : null;
      preview.innerHTML = previewTable(result);
      form.querySelector('.create-actions').scrollIntoView({block:'nearest'});
    } catch (error) {
      if ([409,410].includes(error.status)) checked = null;
      preview.innerHTML = `<p role="alert">${esc(error.message)}</p>`;
    } finally {
      for (const element of form.elements) element.disabled = false;
      submit.textContent = !checked ? '核对文件' : checked.matches.length ? '确认另建版本' : '确认创建周期';
    }
  };
}

function previewTable({preview, matches = []}) {
  const summary = [preview.sources.feedback, preview.sources.audit].map(source => `<tr>
    <th>${esc(source.filename)}<small>${source.start ? source.start+' 至 '+source.end : '无可用日期'}</small></th>
    ${['total','matched','unmatched','outside','invalid','excluded','included'].map(key => `<td>${source[key]}</td>`).join('')}
    </tr>`).join('');
  const modules = reviewColumns.map(name => {
    const item = preview.modules[name];
    return `<tr><th>${esc(name)}</th><td>${item.pool}</td><td>${item.sampled}</td></tr>`;
  }).join('');
  return `<section class="import-check"><h2>${preview.start ? preview.start+' 至 '+preview.end : '核对考核日期'}</h2>
    <p class="muted">周期取自 CSV 文件名，缺少日期范围时按反馈日期确定。反馈按提交日、审核按处理日筛选。</p>
    <div class="table-scroll"><table><thead><tr><th>文件与实际记录日期</th><th>原始</th><th>名单命中</th><th>未命中</th>
    <th>越界</th><th>日期无效</th><th>排除合计</th><th>纳入</th></tr></thead><tbody>${summary}</tbody></table></div>
    ${preview.ignored ? `<p class="muted">反馈质量另排除 ${preview.ignored} 条 repeat / ignore。</p>` : ''}
    <table><thead><tr><th>模块</th><th>有效抽样池</th><th>抽检条数</th></tr></thead><tbody>${modules}</tbody></table>
    ${preview.errors.map(message=>`<p role="alert">${esc(message)}</p>`).join('')}
    ${matches.length ? `<p class="duplicate-note">${matches.some(p=>p.sameFiles) ? '这两份文件已经导入过。' : '已有相同日期范围的周期。'}
      已有 ${matches.length} 个版本（含归档）。另建版本将重新抽样，保留已有检查结果。</p>` : ''}</section>`;
}

async function startWorkspace() {
  const [id, name] = location.hash.slice(1).split('/');
  const index = periods.findIndex(p => p.imported && !p.deleted && p.id === id);
  if (index < 0) return showHome();
  await openPeriod(index, name ? decodeURIComponent(name) : null);
}

async function openPeriod(index, selected) {
  const item = periods[index];
  if (!item || item.deleted) return;
  app.setAttribute('inert', '');
  syncLabel.textContent = '正在加载周期…';
  try {
    const {period, state, limits, grades, progress} = await api('/api/periods/'+item.id);
    cache.clear();
    for (const [key, value] of Object.entries(state)) cache.set(key, value);
    loadedPeriod = null;
    current = periods[index] = period;
    reviewPositions.clear();
    for (const [name, position] of Object.entries(progress.positions || {})) {
      reviewPositions.set(reviewPositionKey(name), position);
    }
    scoreLimits = limits;
    savedGrades = grades;
    stalePeriod = false;
    let previous;
    try { previous = localStorage.getItem('module:'+current.id); } catch { /* Private browsing */ }
    const target = selected || (period.status === '已完成' ? '成绩' : progress.lastModule || previous);
    module = target === '导出报告' ? '成绩' : mods.includes(target) ? target : '反馈速度';
    workspace({justOpened:true});
  } catch (error) {
    showHome();
    toast(error.message);
  } finally {
    app.removeAttribute('inert');
    showSync();
  }
}

function leaveForm() {
  if (!dirtyForm) return true;
  if (dirtyForm.matches('.review-note textarea')) {
    saveReviewNote(dirtyForm);
    return true;
  }
  if (dirtyForm.id !== 'manual-form') return false;
  if (dirtyForm.reportValidity()) {
    manualSave();
    return true;
  }
  if (!confirm('请检查分数范围和小数位数。放弃未保存的修改并离开？')) return false;
  clearDraft(dirtyForm);
  return true;
}

function navigate(name) {
  if (!leaveForm()) {
    $('.mobile-module select').value = module;
    return;
  }
  flushPosition();
  module = name;
  workspace();
  showSync();
  window.scrollTo(0, 0);
}

function workspace({justOpened = false} = {}) {
  const modules = mods;
  history.replaceState(null, '', '#'+current.id+'/'+encodeURIComponent(module));
  try { localStorage.setItem('module:'+current.id, module); } catch { /* The URL still preserves this module. */ }
  const groups = [["质检", modules.slice(0,4)], ["绩效录入", modules.slice(4,8)], ["汇总", modules.slice(8)]];
  $('.period-heading').innerHTML = `<h1>${esc(current.name)}</h1>
    <span class="period-version">v${esc(current.version || 1)}</span>
    <div class="period-dates">${esc(current.start)} 至 ${esc(current.end)}
      <span>${current.status === '已完成' ? '已定稿 · 只读' : '进行中'}</span></div>`;
  app.innerHTML = `<main class="period-shell">
    <aside class="period-rail"><button class="period-back" onclick="home()">‹　周期列表</button>
      <nav aria-label="周期模块">${groups.map(([label, items]) => `<div class="rail-group"><small>${label}</small>
      ${items.map(m => `<button aria-current="${module===m?'page':'false'}" onclick="navigate('${m}')">${m}</button>`).join("")}</div>`).join("")}</nav>
      <label class="mobile-module">当前模块<select onchange="navigate(this.value)">${modules.map(m=>`<option ${m===module?'selected':''}>${m}</option>`).join('')}</select></label>
    </aside><div class="period-page">
    ${current.unassigned ? `<p role="alert" class="duplicate-note">这个旧版本有 ${current.unassigned} 条样本无法匹配客服，不能定稿或导出成绩。请核对名单后另建版本。</p>` : ''}
    <section id="content" aria-label="${esc(module)}"></section></div></main>`;
  renderContent(justOpened);
}

async function renderContent(justOpened = false) {
  const panel = $('#content');
  if (reviewColumns.includes(module)) {
    panel.innerHTML = importedQueue(sourceData());
    return;
  }
  if (!['成绩', '反馈速度'].includes(module)) {
    panel.innerHTML = manualView();
    return;
  }

  // Opening a period already supplied a consistent result. Later visits
  // check its revision, fetching fresh grades only after a saved change.
  if (!justOpened && current.status !== '已完成') {
    panel.textContent = '正在加载成绩…';
    try {
      if (!await syncResults(panel)) return;
    } catch (error) {
      if (!panel.isConnected) return;
      panel.innerHTML = `<p role="alert">${esc(error.message)}</p>` +
        (stalePeriod ? '' : '<button id="grade-retry" onclick="renderContent()">重试</button>');
      return;
    }
  }
  if (module === '成绩') panel.innerHTML = gradesView();
  else panel.innerHTML = importedSpeed(sourceData());
}

function manualKey(name) {
  return 'scores-' + current.id + name;
}

function manualValues(name) {
  return demoStorage.getItem(manualKey(name)) || '{}';
}

function manualView() {
  const locked = current.status === '已完成';
  const saved = JSON.parse(manualValues(module));
  const columns = manualColumns.filter(([name]) => name === module);
  const headers = columns.map(([, , column]) =>
    `<th>${column} / ${scoreLimits[column]} 分</th>`).join('');
  const rows = current.agents.map(([id, name], index) => {
    const inputs = columns.map(([, field, column]) => {
      const key = id+'-'+field;
      const value = esc(saved[key] ?? '');
      return `<td><input type="number" step="0.01" min="0" max="${scoreLimits[column]}"
        name="${esc(key)}" value="${value}" aria-label="${esc(name)} ${column}" ${locked ? 'readonly' : ''}></td>`;
    });
    const note = saved[id+'-note'] || '';
    const button = locked && !note ? '—' : `<button type="button" class="agent-memo" aria-expanded="false"
      aria-controls="agent-note-${index}" aria-label="${esc(name)} 备注" onclick="toggleAgentNote(this)">${note ? '已备注' : '备注'}</button>`;
    return `<tr><th scope="row">${esc(name)}</th>${inputs.join('')}<td>${button}</td></tr>
      <tr id="agent-note-${index}" class="agent-note" hidden><td colspan="${columns.length+2}">
        <textarea rows="2" dir="auto" name="${esc(id)}-note" aria-label="${esc(name)} 备注内容"
          placeholder="选填" ${locked ? 'readonly' : ''}
          onchange="if(this.form.checkValidity()) manualSave()">${esc(note)}</textarea>
      </td></tr>`;
  });
  return `<div class="panel"><h2>${module}</h2>
    <form id="manual-form" oninput="markDraft(this)" onsubmit="event.preventDefault();manualSave()">
    <table><thead><tr><th>客服</th>${headers}<th>备注</th></tr></thead><tbody>${rows.join('')}</tbody></table>
    ${saved.note ? `<details class="legacy-note"><summary>历史公共备注</summary><p dir="auto">${esc(saved.note)}</p></details>` : ''}
    ${locked ? '' : '<div class="row manual-actions"><button class="primary">保存分数与备注</button></div>'}</form></div>`;
}

function toggleAgentNote(button) {
  const row = document.getElementById(button.getAttribute('aria-controls'));
  const field = row.querySelector('textarea');
  row.hidden = !row.hidden;
  button.setAttribute('aria-expanded', String(!row.hidden));
  button.textContent = row.hidden ? (field.value ? '已备注' : '备注') : '收起';
  if (!row.hidden) field.focus();
}

function manualSave() {
  const form = $('#manual-form');
  if (current.status === '已完成' || !form.reportValidity()) return;
  const values = JSON.parse(manualValues(module));
  for (const [field, value] of new FormData(form)) {
    if (String(values[field] ?? '') !== value) values[field] = value;
  }
  demoStorage.setItem(manualKey(module), JSON.stringify(values));
  clearDraft(form);
}

async function finalizePeriod() {
  if (!await flushEdits()) return;
  if (!confirm('确认定稿 '+current.name+' v'+(current.version || 1)+'？定稿后将固定成绩、评分配置和检查结果，所有模块转为只读。')) return;
  app.setAttribute('inert','');
  try {
    const result = await api('/api/periods/'+current.id+'/finalize', {
      revision:current.revision || 0, limits:scoreLimits
    });
    await openPeriod(periods.findIndex(p=>p.id === result.period.id), '成绩');
  } catch (error) {
    if (error.status === 409) stalePeriod = true;
    showSync();
    toast(error.message);
  } finally {
    app.removeAttribute('inert');
  }
}
