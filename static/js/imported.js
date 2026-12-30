// Imported samples are immutable. Store review decisions separately from source text.
let loadedPeriod;
let importedData;

function sourceData() {
  if (loadedPeriod !== current.id) {
    importedData = JSON.parse(demoStorage.getItem('import:' + current.id));
    loadedPeriod = current.id;
  }
  return importedData;
}

function decisionKey(name) {
  return 'decisions:' + current.id + ':' + name;
}

function reviewEntries(name) {
  return JSON.parse(demoStorage.getItem(decisionKey(name)) || '{}');
}

function decisions(name) {
  return ReviewPage.decisions(reviewEntries(name));
}

function anomalyCount(stats) {
  const count = stats.total - stats.valid;
  if (!count) return '0';
  const reasons = [];
  if (stats.invalid) reasons.push('处理时间缺失或格式无效 ' + stats.invalid + ' 条');
  if (stats.negative) reasons.push('处理时间早于反馈时间 ' + stats.negative + ' 条');
  return `<details><summary>${count}</summary><small>${reasons.join('，') || '旧周期未保存异常原因'}</small></details>`;
}

function importedSpeed(data) {
  const rows = current.agents.map(([id, agentName]) => {
    const s = data.stats[id] ?? {total: 0, valid: 0, late: 0};
    const name = esc(agentName);
    const late = s.late && s.tickets
      ? `<button class="late-count" data-owner="${esc(id)}" onclick="showLateTickets(this)" aria-label="查看 ${name} 的 ${s.late} 条超时工单">${s.late}</button>`
      : s.late;
    return `<tr><th scope="row">${name}</th><td>${s.total}</td><td>${s.valid}</td><td>${anomalyCount(s)}</td>
      <td>${s.mean ?? '—'}</td><td>${late}</td><td>${s.valid ? (100*s.late/s.valid).toFixed(1)+'%' : '—'}</td>
      <td>${savedGrades.rows.find(row => row.id === id)?.cells[0].score ?? '—'}</td></tr>`;
  });
  const missing = data.preview?.sources?.feedback?.invalid;
  return `<div class="panel speed-panel"><h2>反馈速度</h2>
    <small>${speedDescription()}超过 ${data.rules?.timeout_minutes ?? 360} 分钟计为超时，平均时长仅统计阈值内的有效工单。</small>
    ${missing ? `<p class="muted">另有 ${missing} 条反馈时间无效，无法归入考核周期，已在导入时排除。</p>` : ''}
    <div class="speed-scroll"><table><thead><tr><th>远程客服</th><th>反馈总数</th><th>有效条数</th><th>异常条数</th>
      <th>平均分钟</th><th>超时条数</th><th>超时率</th><th>得分 / ${maxScore('反馈速度')}</th></tr></thead>
      <tbody>${rows.join('')}</tbody></table></div>
    ${rows.length ? '' : '<p class="muted">本周期没有匹配的反馈记录</p>'}
    ${Object.values(data.stats).some(s => s.late && !s.tickets) ? '<small>此周期仅保存了超时条数。重新导入文件可在新周期查看明细。</small>' : ''}</div>`;
}

function showLateTickets(button) {
  const data = sourceData();
  const owner = button.dataset.owner;
  const tickets = data.stats[owner].tickets;
  const dialog = document.createElement('dialog');
  dialog.className = 'late-dialog';
  dialog.setAttribute('aria-labelledby', 'late-title');
  const rows = tickets.map(ticket => {
    const hours = Math.floor(ticket.seconds / 3600);
    const minutes = Math.floor(ticket.seconds % 3600 / 60);
    return `<article class="late-ticket"><div class="late-meta"><b>反馈 ID　${esc(ticket.id || '—')}</b>
      <span>玩家 ID　${esc(ticket.player_id || '—')}</span><strong>处理时长　${hours}时${minutes}分${ticket.seconds % 60}秒</strong></div>
      <div class="late-meta"><span>反馈时间　${esc(ticket.received)}</span><span>处理时间　${esc(ticket.handled)}</span></div>
      <dl><dt>玩家反馈</dt><dd dir="auto">${esc(ticket.text || '（空）')}</dd>
      <dt>客服回复</dt><dd dir="auto">${esc(ticket.reply || '（空）')}</dd></dl></article>`;
  });
  dialog.innerHTML = `<div class="late-heading"><div><h2 id="late-title">${esc(data.names?.[owner] ?? owner)} · 超时工单</h2>
    <small>${tickets.length} 条 · 超过 ${data.rules?.timeout_minutes ?? 360} 分钟 · 按处理时长降序</small></div>
    <form method="dialog"><button autofocus>关闭</button></form></div>
    <div class="late-scroll">
    ${rows.join('')}</div>`;
  dialog.addEventListener('close', () => {dialog.remove(); button.focus();}, {once:true});
  document.body.append(dialog);
  dialog.showModal();
}

function sourceText(text) {
  if (/^https?:\/\/[^\s<>"]+$/i.test(text))
    return `<a href="${esc(text)}" target="_blank" rel="noopener noreferrer">打开原始内容</a>`;
  return esc(text || '（空）');
}

function auditContent(record) {
  const parts = (record.text || '（空）').split(/(https?:\/\/[^\s<>"'，]+)/gi);
  return parts.map((part, i) => {
    if (i % 2 === 0) return esc(part);
    const url = esc(part);
    if (/\.(?:mp3|wav|m4a|ogg|aac)(?:[?#]|$)/i.test(part))
      return `<audio controls preload="none" aria-label="举报语音" src="${url}"></audio> <a href="${url}" target="_blank" rel="noopener noreferrer">打开语音</a>`;
    return `<button class="review-media" aria-label="放大审核图片" onclick="previewImage(this)">
      <img loading="lazy" referrerpolicy="no-referrer" src="${url}" alt="审核图片"
        onerror="this.parentElement.hidden=true;this.parentElement.nextElementSibling.hidden=false"></button><a
      hidden href="${url}" target="_blank" rel="noopener noreferrer">预览不可用 · 打开原内容</a>`;
  }).join('');
}

function previewImage(button) {
  const dialog = document.createElement('dialog');
  dialog.className = 'image-preview';
  dialog.setAttribute('aria-label', '审核图片预览');
  dialog.innerHTML = '<button aria-label="关闭预览" autofocus>×</button><img alt="审核图片大图" referrerpolicy="no-referrer">';
  const image = dialog.querySelector('img');
  image.onerror = () => { dialog.close(); toast('图片加载失败，请重试'); };
  image.src = button.querySelector('img').src;
  dialog.onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), {once:true});
  document.body.append(dialog);
  dialog.showModal();
}

const passIcon = {style:'pass', path:'M5 12l4.5 4.5L19 7', symbol:'✅'};
const rejectIcon = {style:'reject', path:'M6 6l12 12M6 18L18 6', symbol:'❌'};
const resultIcons = new Map([
  ['通过', passIcon], ['无操作', passIcon],
  ['未通过', rejectIcon], ['删除', rejectIcon],
]);

function auditResult(record) {
  const label = (record.result || '').trim();
  const icon = resultIcons.get(label);
  return icon ? `<span role="img" class="audit-result ${icon.style}" title="${label}" aria-label="${label}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon.path}"/></svg></span>` : esc(label || '（空）');
}

function reviewTimeCell(label, value) {
  return `<div class="review-time" dir="ltr"><span class="time-label">${label}</span>
    <span>${esc(value || '—')}</span></div>`;
}

const reviewPositions = new Map();
let review;

function reviewPosition(key) {
  if (!reviewPositions.has(key)) {
    let position;
    try { position = JSON.parse(localStorage.getItem(key)); } catch { /* Storage may be disabled. */ }
    if (!position || typeof position !== 'object') position = {};
    reviewPositions.set(key, position);
  }
  return reviewPositions.get(key);
}

// Save only the visible sample and paging choices. Keep navigation writes
// separate from the edit queue so a scroll cannot invalidate a grade.
let positionTimer;
let pendingPosition;
let positionWrite = Promise.resolve();

function firstVisibleIndex(list) {
  const top = list.getBoundingClientRect().top + list.querySelector('.quality-labels').offsetHeight;
  const row = [...list.querySelectorAll('[data-index]')].find(el => el.getBoundingClientRect().bottom > top);
  return row ? Number(row.dataset.index) : review.visible[0];
}

function rememberReview(list) {
  if (!list.isConnected) return;
  const position = review.position;
  position.top = list.scrollTop;
  position.anchor = firstVisibleIndex(list);
  try { localStorage.setItem(list.dataset.key, JSON.stringify(position)); } catch { /* In-memory position still works. */ }
  if (review.readonly) return;
  const {size, page, filter, result, anchor, last} = position;
  pendingPosition = {period:current, module, position:{size, page, filter, result, anchor, last}};
  clearTimeout(positionTimer);
  positionTimer = setTimeout(flushPosition, 350);
}

function flushPosition() {
  clearTimeout(positionTimer);
  if (!pendingPosition) return positionWrite;
  const {period, module:name, position} = pendingPosition;
  pendingPosition = null;
  positionWrite = positionWrite.then(async () => {
    try {
      await api('/api/periods/'+period.id+'/review-position', {module:name, position}, true);
      if (period === current && name === module) $('#position-retry')?.setAttribute('hidden', '');
    } catch {
      if (period === current && name === module) $('#position-retry')?.removeAttribute('hidden');
    }
  });
  return positionWrite;
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushPosition();
});
window.addEventListener('pagehide', flushPosition);

function compactReviewRow(record, index) {
  const {readonly, quality} = review;
  const {mark, comment, status, confirmed} = review.row(index);
  const label = '第 ' + (index+1) + ' 条';
  let actions;
  if (readonly) {
    actions = `<span>${esc(status || '未确认')}</span>`;
  } else if (mark === 'legacy') {
    actions = `<span>${confirmed ? '历史未计分' : '待复核'}</span>
      <button onclick="regradeLegacy(${index},review.good)">正确</button>
      <button class="error-button" onclick="regradeLegacy(${index},review.bad)">错误</button>`;
  } else {
    actions = `<button type="button" class="error-button" aria-label="${label} 标为错误" aria-pressed="${mark === 'bad'}"
      onclick="toggleReviewError(${index},this)">${mark === 'bad' ? '已标错' : '错误'}</button>`;
  }
  const noteLocked = readonly || mark === 'legacy';
  const memo = noteLocked && !comment ? '' : `<button class="memo ${comment ? 'has-note' : ''}" aria-label="${label} 备注"
    aria-expanded="false" aria-controls="note-${index}" onclick="toggleReviewNote(${index})">${comment ? '已备注' : '备注'}</button>`;
  return `<div class="quality-line${confirmed ? ' confirmed' : ''}" id="quality-row-${index}" data-index="${index}" data-mark="${mark}">
    <span class="quality-number">${index+1}</span>
    <div class="quality-text" dir="auto">${quality ? sourceText(record.text) : auditContent(record)}${!quality && record.type ? `<small class="review-meta">${esc(record.type)}</small>` : ''}</div>
    <div class="quality-text" dir="auto">${quality ? esc(record.result || '（空）') : auditResult(record)}</div>
    ${quality ? '' : reviewTimeCell('处理时间', record.time)}
    ${module === '封禁处理' ? reviewTimeCell('封禁结束时间', record.end) : ''}
    <div class="quality-actions">${actions}${memo}</div>
    ${memo ? `<div class="review-note" id="note-${index}" hidden>
      <textarea rows="2" dir="auto" aria-label="${label} 备注内容" placeholder="备注"
        ${noteLocked ? 'readonly' : ''} oninput="editReviewNote(this)" onblur="saveReviewNote(this)">${esc(comment)}</textarea>
    </div>` : ''}</div>`;
}

function toggleReviewError(index, button) {
  updateReviewDraft(index, {status:review.row(index).mark === 'bad' ? review.good : review.bad});
  const marked = review.row(index).mark === 'bad';
  button.setAttribute('aria-pressed', String(marked));
  button.textContent = marked ? '已标错' : '错误';
}

function toggleReviewNote(index) {
  const note = $('#note-'+index);
  const button = $('#quality-row-'+index+' .memo');
  note.hidden = !note.hidden;
  button.setAttribute('aria-expanded', String(!note.hidden));
  button.textContent = !note.hidden ? '收起' : note.querySelector('textarea').value ? '已备注' : '备注';
  if (!note.hidden) {
    note.querySelector('textarea').focus({preventScroll:true});
    note.scrollIntoView({block:'nearest'});
  }
}

function editReviewNote(field) {
  clearTimeout(field.saveTimer);
  if (field.value === field.defaultValue) return clearDraft(field);
  markDraft(field);
  field.saveTimer = setTimeout(() => saveReviewNote(field), 450);
}

function saveReviewNote(field) {
  clearTimeout(field.saveTimer);
  if (field.isConnected && !field.readOnly && field.value !== field.defaultValue) {
    const row = field.closest('[data-index]');
    updateReviewDraft(Number(row.dataset.index), {comment:field.value});
    field.defaultValue = field.value;
    row.querySelector('.memo').classList.toggle('has-note', Boolean(field.value));
  }
  clearDraft(field);
}

function regradeLegacy(index, status) {
  updateReviewDraft(index, {status});
  $('#quality-row-'+index).outerHTML = compactReviewRow(sourceData().queues[module][index], index);
}

function updateReviewDraft(index, patch) {
  review.edit(index, patch);
  demoStorage.setItem(decisionKey(module), JSON.stringify(review.entries));
  const row = $('#quality-row-'+index);
  const {mark, confirmed} = review.row(index);
  row.dataset.mark = mark;
  row.classList.toggle('confirmed', confirmed);
  $('.quality-line.returned')?.classList.remove('returned');
  rememberReview($('.quality-scroll'));
  updateReviewSummary();
}

function updateReviewSummary() {
  const {total, position, readonly, good} = review;
  const {done, drafts, pending, pendingInResult, revise, bad, good:correct, needsDecision, next} = review.summary();
  $('#quality-done').textContent = done;
  $('#review-drafts').textContent = drafts ? ' · '+drafts+' 条草稿待确认' : '';
  showSync();
  $('#review-counts').innerHTML = `<span>${pending ? '预计' : ''}${good} ${correct}</span>
    <span class="${bad ? 'has-errors' : ''}">错误 ${bad}</span>`;
  const back = $('#review-return');
  back.hidden = !Number.isInteger(position.last) || position.last < 0 || position.last >= total;
  if (!back.hidden) back.textContent = '回看第 ' + (position.last+1) + ' 条';
  if (readonly) return;
  $('#jump-pending').disabled = done >= total || !pendingInResult;
  const button = $('#confirm-review');
  if (needsDecision !== undefined) {
    button.textContent = '复核第 ' + (needsDecision+1) + ' 条';
  } else if (pending) {
    button.textContent = revise ? (next ? '保存改判并继续' : '保存改判') : (next ? '确认本页并继续' : '确认本页');
  } else {
    button.textContent = done === total ? '已全部确认' : '此类已审完';
  }
  button.hidden = !pending && done !== total && pendingInResult;
  button.disabled = !pending;
}

function changeReviewPage(page, filter) {
  if (confirmingReview || !leaveForm()) return;
  review.move(page, filter);
  renderReview();
}

function changeOriginalResult(result) {
  if (confirmingReview || !leaveForm()) return;
  review.filterResult(result);
  renderReview();
}

function renderReview(target) {
  $('#content').innerHTML = reviewMarkup(sourceData().queues[module] || []);
  const list = $('.quality-scroll');
  if ($('.quality-panel').getBoundingClientRect().top < 0) $('.quality-panel').scrollIntoView({block:'start'});
  const row = target == null ? null : $('#quality-row-'+target);
  if (row) {
    row.classList.add('returned');
    row.querySelector('.quality-actions button')?.focus({preventScroll:true});
    row.scrollIntoView({block:'center'});
  }
  rememberReview(list);
}

function returnToReview(index) {
  if (confirmingReview || !leaveForm()) return;
  renderReview(review.returnTo(index));
}

function changeReviewSize(size) {
  if (confirmingReview || !leaveForm()) return;
  const list = $('.quality-scroll');
  const index = firstVisibleIndex(list);
  renderReview(review.resize(size, index));
}

function jumpPending() {
  if (confirmingReview || !leaveForm()) return;
  renderReview(review.jumpPending());
}

async function confirmReviewPage() {
  if (confirmingReview || review.readonly || !leaveForm()) return;
  confirmingReview = true;
  app.inert = true;
  showSync();
  const key = decisionKey(module);
  try {
    const {target, complete, resultComplete, needsDecision} = await review.confirm({
      flushDrafts,
      savePage:changes => postEdits(current, key, changes)
    });
    cache.set(key, JSON.stringify(review.entries));
    renderReview(target);
    if (needsDecision) toast('请先将历史草稿判为正确或错误');
    if (complete) toast(module+'已全部确认');
    if (resultComplete) toast('「'+review.position.result+'」已审完，可切换其他处理结果');
  } catch (error) {
    if (error.status === 409) stalePeriod = true;
    toast(error.status || saveError ? error.message : '未收到确认结果，请在本页重试');
  } finally {
    confirmingReview = false;
    app.inert = false;
    showSync();
  }
}

function reviewPositionKey(name = module) {
  return 'review-position:' + current.id + ':' + name;
}

function importedQueue(data) {
  const queue = data.queues[module] || [];
  review = new ReviewPage({
    name:module, total:queue.length, entries:reviewEntries(module),
    results:module === '反馈质量' ? [] : queue.map(record => record.result),
    readonly:current.status === '已完成', position:reviewPosition(reviewPositionKey())
  });
  return reviewMarkup(queue, true);
}

function reviewPager() {
  const {position, pages, filteredCount} = review;
  const current = position.page + 1;
  const sizes = ReviewPage.sizes.map(n => `<option value="${n}" ${n === position.size ? 'selected' : ''}>${n} 条/页</option>`);
  const numbers = review.pageNumbers().map(n => n === null ? '<span aria-hidden="true">…</span>'
    : `<button aria-label="第 ${n} 页" ${n === current ? `aria-current="page" data-pages="${pages}"` : ''} onclick="changeReviewPage(${n-1})">${n}</button>`);
  return `<nav class="review-pager" aria-label="审核分页">
    <span>共 ${filteredCount} 条</span>
    <select aria-label="每页条数" onchange="changeReviewSize(Number(this.value))">${sizes.join('')}</select>
    <div class="page-links">
      <button aria-label="上一页" ${current === 1 ? 'disabled' : ''} onclick="changeReviewPage(${current-2})">‹</button>
      ${numbers.join('')}
      <button aria-label="下一页" ${current === pages ? 'disabled' : ''} onclick="changeReviewPage(${current})">›</button>
    </div>
    <form class="page-jump" onsubmit="event.preventDefault();changeReviewPage(this.elements.page.valueAsNumber-1)">
      <button type="submit">前往</button>
      <input name="page" type="number" required min="1" max="${pages}" value="${current}" inputmode="numeric"
        aria-label="跳转页码" onfocus="this.select()"> 页
    </form>
  </nav>`;
}

function originalResultFilter() {
  if (review.quality) return '';
  const options = ReviewPage.resultTypes.map(result => {
    const count = review.results.filter(value => value === result).length;
    if (!count && result !== '通过' && result !== '未通过') return '';
    const icon = resultIcons.get(result);
    const label = icon ? icon.symbol + ' ' + result : result;
    return `<option value="${result}" ${review.position.result === result ? 'selected' : ''} ${count ? '' : 'disabled'}>${label}（${count}）</option>`;
  });
  return `<select aria-label="原处理结果" onchange="changeOriginalResult(this.value)">
    <option value="">全部处理结果</option>${options.join('')}</select>`;
}

function reviewMarkup(queue, restore = false) {
  const {position, visible, start, filters, bad, readonly, quality} = review;
  const rows = visible.map(index => compactReviewRow(queue[index], index));
  const options = filters.map(value => `<option value="${value}" ${value === position.filter ? 'selected' : ''}>${value === bad ? '错误' : value}</option>`);
  const range = visible.length ? `${position.filter === '全部' && !position.result ? '' : '筛选结果 '}第 ${start+1}–${start+visible.length} 条` : '没有匹配记录';
  const view = review;
  queueMicrotask(() => {
    if (view !== review || !$('.quality-scroll')) return;
    updateReviewSummary();
    if (!restore) return;
    const list = $('.quality-scroll');
    const anchor = position.anchor == null ? null : $('#quality-row-'+position.anchor);
    if (anchor) {
      list.scrollTop = anchor.getBoundingClientRect().top - list.getBoundingClientRect().top
        - list.querySelector('.quality-labels').offsetHeight;
      if (position.anchor > 0) {
        $('#review-resumed').textContent = ' · 已恢复至第 ' + (position.anchor+1) + ' 条附近';
      }
    } else if (position.top) list.scrollTop = position.top;
    rememberReview(list);
  });
  return `<div class="panel quality-panel ${quality ? '' : 'content-review'}" data-module="${esc(module)}">
    <div class="row review-tools"><h2>${module}</h2>
      <small aria-live="polite">已确认 <span id="quality-done"></span> / ${queue.length} 条<span id="review-drafts"></span></small>
      ${originalResultFilter()}
      <select aria-label="检查状态" onchange="changeReviewPage(0,this.value)">${options.join('')}</select>
      ${readonly ? '' : '<button id="jump-pending" onclick="jumpPending()">下一条待审</button>'}
    </div>
    <div class="quality-scroll" data-key="${esc(reviewPositionKey())}" onscroll="rememberReview(this)">
      <div class="quality-line quality-labels"><span>序号</span><span>${quality ? '玩家反馈' : module === '封禁处理' ? '举报内容' : '审核内容'}</span><span>${quality ? '客服回复' : '原处理结果'}</span>${quality ? '' : '<span>处理时间</span>'}${module === '封禁处理' ? '<span>封禁结束时间</span>' : ''}<span>${readonly ? '检查结果' : '标记与备注'}</span></div>
      ${rows.join('') || `<p class="muted">${queue.length ? '没有符合筛选条件的条目' : '本周期没有抽检样本'}</p>`}
    </div>
    <div class="review-summary" ${queue.length ? '' : 'hidden'}><small id="review-range">${range}<span id="review-resumed"></span></small>
      <button id="position-retry" hidden onclick="rememberReview($('.quality-scroll'));flushPosition()">位置同步失败，重试</button>
      <button id="review-return" onclick="returnToReview(review.position.last)"></button>
      <div id="review-counts" aria-live="polite"></div></div>
    <div class="row review-pages" ${queue.length ? '' : 'hidden'}>
      ${reviewPager()}
      ${readonly ? '' : '<button class="primary" id="confirm-review" onclick="confirmReviewPage()"></button>'}
    </div></div>`;
}

