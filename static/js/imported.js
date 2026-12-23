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
    <small>超时率 = 超时条数 ÷ 有效条数。超过 ${data.rules?.timeout_minutes ?? 360} 分钟计为超时，平均时长仅统计阈值内的有效工单。</small>
    ${missing ? `<p class="muted">另有 ${missing} 条反馈时间无效，无法归入考核周期，已在导入时排除。</p>` : ''}
    <div class="speed-scroll"><table><thead><tr><th>远程客服</th><th>反馈总数</th><th>有效条数</th><th>异常条数</th>
      <th>平均分钟</th><th>超时条数</th><th>超时率</th><th>得分 / ${scoreLimits.反馈速度}</th></tr></thead>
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
    return `<a class="review-media" href="${url}" target="_blank" rel="noopener noreferrer">
      <img loading="lazy" referrerpolicy="no-referrer" src="${url}" alt="审核图片，点击查看原图" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><span hidden>预览不可用 · 打开原内容</span></a>`;
  }).join('');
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

function rememberReview(list) {
  if (!list.isConnected) return;
  const position = reviewPosition(list.dataset.key);
  position.top = list.scrollTop;
  try { localStorage.setItem(list.dataset.key, JSON.stringify(position)); } catch { /* In-memory position still works. */ }
}

function compactReviewRow(record, index) {
  const {readonly, quality} = review;
  const {mark, comment, status, confirmed} = review.row(index);
  const label = '第 ' + (index+1) + ' 条';
  const actions = readonly ? `<span>${esc(status || '未确认')}</span>` :
    `<label class="error-check"><input type="checkbox" aria-label="${label} 标为错误"
      ${mark === 'bad' ? 'checked' : ''} onchange="markReview(${index},this.checked ? review.bad : review.good)">错误</label>
    <button class="unknown" aria-label="${label} 无法判断" aria-pressed="${mark === 'skip'}"
      onclick="markReview(${index},this.getAttribute('aria-pressed') === 'true' ? review.good : '无法判断')">无法判断</button>`;
  const memo = readonly && !comment ? '' : `<button class="memo ${comment ? 'has-note' : ''}" aria-label="${label} 备注"
    aria-expanded="false" aria-controls="note-${index}" onclick="toggleReviewNote(${index})">${comment ? '已备注' : '备注'}</button>`;
  return `<div class="quality-line${confirmed ? ' confirmed' : ''}" id="quality-row-${index}" data-index="${index}" data-mark="${mark}">
    <span class="quality-number">${index+1}</span>
    <div class="quality-text" dir="auto">${quality ? sourceText(record.text) : auditContent(record)}${quality ? '' : `<small class="review-meta">${esc(record.type)} · ${esc(record.time)}</small>`}</div>
    <div class="quality-text" dir="auto">${esc(record.result || '（空）')}${module === '封禁处理' && record.end ? `<small class="review-meta">封禁结束时间 ${esc(record.end)}</small>` : ''}</div>
    <div class="quality-actions">${actions}${memo}</div>
    ${memo ? `<div class="review-note" id="note-${index}" hidden>
      <textarea rows="2" dir="auto" aria-label="${label} 备注内容" placeholder="记录原因或需要复查的地方"
        ${readonly ? 'readonly' : ''} oninput="editReviewNote(this)" onblur="saveReviewNote(this)">${esc(comment)}</textarea>
    </div>` : ''}</div>`;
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

function markReview(index, status) {
  updateReviewDraft(index, {status});
  const row = $('#quality-row-'+index);
  row.querySelector('input').checked = status === review.bad;
  row.querySelector('.unknown').setAttribute('aria-pressed', String(status === '无法判断'));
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
  const {visible, total, position, readonly, good} = review;
  const {done, drafts, pending, revise, bad, skip, next} = review.summary();
  $('#quality-done').textContent = done;
  $('#review-drafts').textContent = drafts ? ' · '+drafts+' 条草稿' : '';
  $('#review-counts').innerHTML = `<span>${pending ? '预计' : ''}${good} ${visible.length-bad-skip}</span>
    <span class="${bad ? 'has-errors' : ''}">错误 ${bad}</span><span>无法判断 ${skip}</span>`;
  const back = $('#review-return');
  back.hidden = !Number.isInteger(position.last) || position.last < 0 || position.last >= total;
  if (!back.hidden) back.textContent = '回看第 ' + (position.last+1) + ' 条';
  const forward = $('#review-next');
  forward.hidden = !readonly && !pending;
  forward.disabled = !next;
  if (readonly) return;
  $('#jump-pending').disabled = done >= total;
  const button = $('#confirm-review');
  if (pending) {
    button.textContent = revise ? (next ? '保存改判并继续' : '保存改判') : (next ? '确认本页并继续' : '确认本页');
  } else {
    button.textContent = next ? '下一页' : done === total ? '已全部确认' : '返回待确认页';
  }
  button.disabled = !pending && !next && done === total;
}

function changeReviewPage(page, filter) {
  if (confirmingReview || !leaveForm()) return;
  review.move(page, filter);
  renderReview();
}

function renderReview(target) {
  $('#content').innerHTML = reviewMarkup(sourceData().queues[module] || []);
  const list = $('.quality-scroll');
  if ($('.quality-panel').getBoundingClientRect().top < 0) $('.quality-panel').scrollIntoView({block:'start'});
  const row = target == null ? null : $('#quality-row-'+target);
  if (row) {
    row.classList.add('returned');
    row.querySelector('input, button')?.focus({preventScroll:true});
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
  const top = list.getBoundingClientRect().top + $('.quality-labels').offsetHeight;
  const anchor = [...list.querySelectorAll('[data-index]')].find(row => row.getBoundingClientRect().bottom > top);
  const index = anchor ? Number(anchor.dataset.index) : review.visible[0];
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
    const {target, complete} = await review.confirm({
      flushDrafts,
      savePage:changes => postEdits(current, key, changes)
    });
    cache.set(key, JSON.stringify(review.entries));
    renderReview(target);
    if (complete) toast(module+'已全部确认');
  } catch (error) {
    if (error.status === 409) stalePeriod = true;
    toast(error.status || saveError ? error.message : '未收到确认结果，请在本页重试');
  } finally {
    confirmingReview = false;
    app.inert = false;
    showSync();
  }
}

function reviewPositionKey() {
  return 'review-position:' + current.id + ':' + module;
}

function importedQueue(data) {
  const queue = data.queues[module] || [];
  review = new ReviewPage({
    name:module, total:queue.length, entries:reviewEntries(module),
    readonly:current.status === '已完成', position:reviewPosition(reviewPositionKey())
  });
  return reviewMarkup(queue);
}

function reviewMarkup(queue) {
  const {position, visible, start, pages, filters, bad, readonly, quality} = review;
  const rows = visible.map(index => compactReviewRow(queue[index], index));
  const options = filters.map(value => `<option value="${value}" ${value === position.filter ? 'selected' : ''}>${value === bad ? '错误' : value}</option>`);
  const sizes = ReviewPage.sizes.map(n => `<option ${n === position.size ? 'selected' : ''}>${n}</option>`);
  const range = visible.length ? `第 ${start+1}–${start+visible.length} 条 · ${position.page+1} / ${pages} 页` : '0 条';
  const view = review;
  queueMicrotask(() => {
    if (view !== review || !$('.quality-scroll')) return;
    updateReviewSummary();
    if (position.top) $('.quality-scroll').scrollTop = position.top;
  });
  return `<div class="panel quality-panel ${quality ? '' : 'content-review'}">
    <div class="row review-tools"><h2>${module}</h2>
      <small aria-live="polite">已确认 <span id="quality-done"></span> / ${queue.length} 条<span id="review-drafts"></span></small>
      <select aria-label="检查状态" onchange="changeReviewPage(0,this.value)">${options.join('')}</select>
      <label class="review-size">每页<select aria-label="每页条数" onchange="changeReviewSize(Number(this.value))">${sizes.join('')}</select>条</label>
      ${readonly ? '' : '<button id="jump-pending" onclick="jumpPending()">下一条待审</button>'}
    </div>
    <div class="quality-scroll" data-key="${esc(reviewPositionKey())}" onscroll="rememberReview(this)">
      <div class="quality-line quality-labels"><span>序号</span><span>${quality ? '玩家反馈' : module === '封禁处理' ? '举报内容' : '审核内容'}</span><span>${quality ? '客服回复' : '原处理结果'}</span><span>${readonly ? '检查结果' : '标记与备注'}</span></div>
      ${rows.join('') || `<p class="muted">${queue.length ? '没有符合筛选条件的条目' : '本周期没有抽检样本'}</p>`}
    </div>
    <div class="review-summary" ${queue.length ? '' : 'hidden'}><small id="review-range">${range}</small>
      <div id="review-counts" aria-live="polite"></div></div>
    <div class="row review-pages" ${queue.length ? '' : 'hidden'}>
      <div class="review-back">
        <button ${position.page===0 ? 'disabled' : ''} onclick="changeReviewPage(review.position.page-1)">上一页</button>
        <button id="review-next" onclick="changeReviewPage(review.position.page+1)">下一页</button>
        <button id="review-return" onclick="returnToReview(review.position.last)"></button>
      </div>
      ${readonly ? '' : '<button class="primary" id="confirm-review" onclick="confirmReviewPage()"></button>'}
    </div></div>`;
}

