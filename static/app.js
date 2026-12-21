const $ = selector => document.querySelector(selector);
const app = $('#app');
let periods = JSON.parse(demoStorage.getItem('demo-periods') || '[]');
let current;
let module;
const mods = ['反馈速度','反馈质量','内容审核','封禁处理','竞品报告','游戏体验','建议','临时任务','成绩','导出报告'];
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
    `<button onclick="openPeriod(${index})">${period.status === '已完成' ? '查看定稿' : '继续'}</button>`;
  return `<tr><td><b>${esc(period.name)}</b> <small>v${period.version || 1}</small>
    <details><summary>来源文件</summary>${files}</details></td>
    <td>${esc(period.start)} 至 ${esc(period.end)}</td><td>${localTime(period.created)}</td>
    <td>${period.status === '已完成' ? '已定稿' : '进行中'}</td>
    <td><div class="period-actions">${action}
    <button onclick="archivePeriod(${index})">${period.deleted ? '恢复' : '归档'}</button></div></td></tr>`;
}

function showHome(archived = false) {
  current = null;
  history.replaceState(null, '', location.pathname);
  const rows = periods.map((p,i) => p.imported && Boolean(p.deleted) === archived ? periodRow(p,i) : '').join('');
  app.innerHTML = `<main class="period-list"><div class="row"><h1>${archived ? '已归档周期' : '考核周期'}</h1>
    <div class="period-actions"><button onclick="showHome(${!archived})">${archived ? '返回列表' : '查看归档'}</button>
    ${archived ? '' : '<button class="primary" onclick="create()">创建周期</button>'}</div></div>
    <div class="panel">${rows ? `<div class="table-scroll"><table><thead><tr><th>周期与版本</th><th>考核日期</th>
      <th>创建时间</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` :
      `<p>${archived ? '暂无归档周期' : '选择用户反馈 CSV 和审核明细 Excel，创建第一个考核周期。'}</p>`}</div>
    ${archived ? '<p class="muted">归档保留原有样本、判定与分数。恢复后可从周期列表重新打开。</p>' : ''}</main>`;
}

async function home() {
  if (!leaveForm()) return;
  app.setAttribute('inert', '');
  try {
    await drainWrites();
    if (writes.length) return showSync();
    const state = await api('/api/state');
    periods = JSON.parse(state['demo-periods'] || '[]');
    stalePeriod = false;
    showSync();
    showHome();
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

function create() {
  app.innerHTML = `<main class="create-page"><div class="create-heading"><h1>创建考核周期</h1>
    <p class="muted">先核对日期、客服名单和抽检数量，再创建周期。</p></div>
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
    <p class="muted">名单未命中、越界和日期无效的记录已去重排除。反馈质量另排除 ${preview.ignored} 条 repeat / ignore。</p>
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
    const {period, state, limits, grades} = await api('/api/periods/'+item.id);
    cache.clear();
    for (const [key, value] of Object.entries(state)) cache.set(key, value);
    loadedPeriod = null;
    current = periods[index] = period;
    scoreLimits = limits;
    savedGrades = grades;
    stalePeriod = false;
    let previous;
    try { previous = localStorage.getItem('module:'+current.id); } catch { /* Private browsing */ }
    const target = selected || (period.status === '已完成' ? '成绩' : previous);
    module = mods.includes(target) ? target : '反馈速度';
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
  module = name;
  workspace();
  window.scrollTo(0, 0);
}

function workspace({justOpened = false} = {}) {
  const modules = mods;
  history.replaceState(null, '', '#'+current.id+'/'+encodeURIComponent(module));
  try { localStorage.setItem('module:'+current.id, module); } catch { /* The URL still preserves this module. */ }
  const groups = [["质检", modules.slice(0,4)], ["绩效录入", modules.slice(4,8)], ["汇总", modules.slice(8)]];
  app.innerHTML = `<main class="period-shell">
    <aside class="period-rail"><button class="period-back" onclick="home()">‹　周期列表</button>
      <nav aria-label="周期模块">${groups.map(([label, items]) => `<div class="rail-group"><small>${label}</small>
      ${items.map(m => `<button aria-current="${module===m?'page':'false'}" onclick="navigate('${m}')">${m}</button>`).join("")}</div>`).join("")}</nav>
      <label class="mobile-module">当前模块<select onchange="navigate(this.value)">${modules.map(m=>`<option ${m===module?'selected':''}>${m}</option>`).join('')}</select></label>
    </aside><div class="period-page"><div class="period-heading"><div><small>考核周期 · v${current.version || 1}</small><h1>${esc(current.name)}</h1></div>
    <div class="period-dates">${esc(current.start)} 至 ${esc(current.end)} <span>${current.status === '已完成' ? '已定稿 · 只读' : '进行中'}</span></div></div>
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
  if (!['成绩', '反馈速度', '导出报告'].includes(module)) {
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
  else if (module === '反馈速度') panel.innerHTML = importedSpeed(sourceData());
  else panel.innerHTML = importedReports();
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
  const rows = current.agents.map(([id, name]) => {
    const inputs = columns.map(([, field, column]) => {
      const key = id+'-'+field;
      const value = esc(saved[key] ?? '');
      return `<td><input type="number" step="0.01" min="0" max="${scoreLimits[column]}"
        name="${esc(key)}" value="${value}" aria-label="${esc(name)} ${column}" ${locked ? 'readonly' : ''}></td>`;
    });
    return `<tr><th scope="row">${esc(name)}</th>${inputs.join('')}</tr>`;
  });
  return `<div class="panel"><h2>${module}</h2>
    <form id="manual-form" oninput="markDraft(this)" onsubmit="event.preventDefault();manualSave()">
    <table><thead><tr><th>客服</th>${headers}</tr></thead><tbody>${rows.join('')}</tbody></table>
    <label for="manual-note">备注</label>
    <textarea id="manual-note" name="note" rows="2" ${locked ? 'readonly' : ''}>${esc(saved.note || '')}</textarea>
    ${locked ? '' : '<div class="row manual-actions"><small>切换模块或返回列表时自动保存</small><button class="primary">保存分数</button></div>'}</form></div>`;
}

function manualSave() {
  const form = $('#manual-form');
  if (current.status === '已完成' || !form.reportValidity()) return;
  const values = Object.fromEntries(new FormData(form));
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

function importedReports() {
  const data = sourceData();
  let checked = 0, total = 0;
  for (const [name, queue] of Object.entries(data.queues)) {
    const saved = decisions(name);
    total += queue.length;
    checked += queue.filter((_,i) => saved[i]?.status).length;
  }
  return `<div class="panel report-choices"><h2>导出报告</h2>
    <div class="row"><div><h3>成绩报告</h3><small>${gradeStatus(savedGrades)} · 含分项成绩与补录原因</small></div>
      <button class="primary" onclick="exportGrades()" ${current.unassigned ? 'disabled' : ''}>导出成绩报告</button></div>
    <div class="row"><div><h3>检查明细</h3><small>已确认 ${checked} / ${total} 条 · 仅导出已确认的判定与备注</small></div>
      <button onclick="exportDetails()" ${checked ? '' : 'disabled'}>导出检查明细</button></div>
    ${data.preview ? '<details><summary>查看导入核对记录</summary>'+previewTable({preview:data.preview})+'</details>'
      : '<p class="muted">早期导入的样本缺少原始编号和行号，明细中以匿名序号定位。</p>'}
  </div>`;
}

async function exportDetails() {
  if (!await flushEdits()) return;
  const data = sourceData();
  const rows = [];
  let total = 0;
  for (const [name, queue] of Object.entries(data.queues)) {
    const saved = decisions(name);
    total += queue.length;
    queue.forEach((record,i) => {
      const decision = saved[i];
      if (!decision?.status) return;
      const columns = [name, i+1, data.names?.[record.owner] ?? record.owner, record.sheet, record.row,
        record.id, record.time, record.text, record.result, record.end, decision.status, decision.comment];
      rows.push('<tr>'+columns.map(value=>`<td dir="auto">${esc(value ?? '')}</td>`).join('')+'</tr>');
    });
  }
  const label = data.final ? '定稿' : '草稿';
  const title = esc(current.name)+' · 检查明细（'+label+'）';
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title>
    <style>body{font:14px/1.6 system-ui;color:#203344}table{border-collapse:collapse;width:100%}
    td,th{padding:8px;border:1px solid #cdd7dc;white-space:pre-wrap;overflow-wrap:anywhere}
    tr{break-inside:avoid}@page{size:landscape}</style>
    <h1>${title}</h1><p>${esc(current.start)} 至 ${esc(current.end)} · 版本 ${current.version || 1} · 已检查 ${rows.length} / ${total} 条</p>
    <p>${(current.files || []).map(esc).join(' · ') || '早期导入未记录来源文件与行号'}</p>
    <table><thead><tr>${['模块','序号','客服','来源表','行号','原始 ID','时间','原文','处理结果','封禁结束时间','判定','评论'].map(name=>'<th>'+name+'</th>').join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></html>`;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([html],{type:'text/html;charset=utf-8'}));
  link.download = current.start+'-v'+(current.version || 1)+'-检查明细-'+label+'.html';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
