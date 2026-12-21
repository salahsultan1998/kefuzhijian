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

function confirmed(entry) {
  return Boolean(entry?.status && !entry.draft);
}

// Scores and exported details must never see an unconfirmed change.
function decisions(name) {
  const entries = reviewEntries(name);
  for (const index in entries) {
    if (!confirmed(entries[index])) delete entries[index];
  }
  return entries;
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
      <td>${speedGrade(data.stats[id], id) ?? '—'}</td></tr>`;
  });
  const missing = data.preview?.sources?.feedback?.invalid;
  return `<div class="panel speed-panel"><h2>反馈速度</h2>
    <small>超时率 = 超时条数 ÷ 有效条数。超过 ${data.rules?.timeout_minutes ?? 360} 分钟计为超时，平均时长仅统计阈值内的有效工单。</small>
    ${missing ? `<p class="muted">另有 ${missing} 条反馈时间无效，无法归入考核周期，已在导入时排除。</p>` : ''}
    <div class="speed-scroll"><table><thead><tr><th>远程客服</th><th>反馈总数</th><th>有效条数</th><th>异常条数</th>
      <th>平均分钟</th><th>超时条数</th><th>超时率</th><th>得分 / ${gradeLimits().反馈速度}</th></tr></thead>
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

const reviewSizes = [10, 20, 50, 100];
const reviewPositions = new Map();
let review;

function reviewPosition(key) {
  if (!reviewPositions.has(key)) {
    let position;
    try { position = JSON.parse(localStorage.getItem(key)); } catch { /* Storage may be disabled. */ }
    if (!position || typeof position !== 'object') position = {};
    if (!reviewSizes.includes(position.size)) {
      // The old list always showed 20 records per page.
      position.size = 50;
      position.page = Math.floor((position.page || 0) * 20 / position.size);
      position.top = 0;
    }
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

function reviewIndexes(queue, entries, filter) {
  const indexes = [];
  queue.forEach((_, index) => {
    const entry = entries[index];
    const status = (entry?.draft || entry)?.status;
    if (filter === '全部' || (filter === '待检查' ? !confirmed(entry) : status === filter))
      indexes.push(index);
  });
  return indexes;
}

function reviewMark(entry) {
  const status = (entry?.draft || entry)?.status;
  return status === review.bad ? 'bad' : status === '无法判断' ? 'skip' : 'ok';
}

function compactReviewRow(record, index, entry) {
  const {readonly, quality} = review;
  const mark = reviewMark(entry);
  const comment = (entry?.draft || entry)?.comment || '';
  const label = '第 ' + (index+1) + ' 条';
  const actions = readonly ? `<span>${esc(entry?.status || '未确认')}</span>` :
    `<label class="error-check"><input type="checkbox" aria-label="${label} 标为错误"
      ${mark === 'bad' ? 'checked' : ''} onchange="markReview(${index},this.checked ? review.bad : review.good)">错误</label>
    <button class="unknown" aria-label="${label} 无法判断" aria-pressed="${mark === 'skip'}"
      onclick="markReview(${index},this.getAttribute('aria-pressed') === 'true' ? review.good : '无法判断')">无法判断</button>`;
  const memo = readonly && !comment ? '' : `<button class="memo ${comment ? 'has-note' : ''}" aria-label="${label} 备注"
    aria-expanded="false" aria-controls="note-${index}" onclick="toggleReviewNote(${index})">${comment ? '已备注' : '备注'}</button>`;
  return `<div class="quality-line${confirmed(entry) ? ' confirmed' : ''}" id="quality-row-${index}" data-index="${index}" data-mark="${mark}">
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
  const {entries, position, good} = review;
  const {draft, ...original} = entries[index] || {};
  const next = {status:good, ...(draft || original), ...patch};
  const same = next.status === (original.status || good) && (next.comment || '') === (original.comment || '');
  entries[index] = same ? original : {...original, draft:next};
  demoStorage.setItem(decisionKey(module), JSON.stringify(entries));
  const row = $('#quality-row-'+index);
  row.dataset.mark = reviewMark(entries[index]);
  row.classList.toggle('confirmed', confirmed(entries[index]));
  $('.quality-line.returned')?.classList.remove('returned');
  position.last = index;
  review.cursor = index;
  rememberReview($('.quality-scroll'));
  updateReviewSummary();
}

function updateReviewSummary() {
  const {entries, visible, total, position, pages, readonly, good} = review;
  const records = Object.values(entries);
  const done = records.filter(confirmed).length;
  const drafts = records.filter(entry => entry.draft).length;
  const pending = visible.filter(index => !confirmed(entries[index]));
  const bad = visible.filter(index => reviewMark(entries[index]) === 'bad').length;
  const skip = visible.filter(index => reviewMark(entries[index]) === 'skip').length;
  const next = position.page + 1 < pages;
  $('#quality-done').textContent = done;
  $('#review-drafts').textContent = drafts ? ' · '+drafts+' 条草稿' : '';
  $('#review-counts').innerHTML = `<span>${pending.length ? '预计' : ''}${good} ${visible.length-bad-skip}</span>
    <span class="${bad ? 'has-errors' : ''}">错误 ${bad}</span><span>无法判断 ${skip}</span>`;
  const back = $('#review-return');
  back.hidden = !Number.isInteger(position.last) || position.last < 0 || position.last >= total;
  if (!back.hidden) back.textContent = '回看第 ' + (position.last+1) + ' 条';
  const forward = $('#review-next');
  forward.hidden = !readonly && !pending.length;
  forward.disabled = !next;
  if (readonly) return;
  $('#jump-pending').disabled = done >= total;
  const button = $('#confirm-review');
  const revise = pending.length && pending.every(index => entries[index]?.status);
  if (pending.length) {
    button.textContent = revise ? (next ? '保存改判并继续' : '保存改判') : (next ? '确认本页并继续' : '确认本页');
  } else {
    button.textContent = next ? '下一页' : done === total ? '已全部确认' : '返回待确认页';
  }
  button.disabled = !pending.length && !next && done === total;
}

function changeReviewPage(page, filter, target) {
  if (confirmingReview || !leaveForm()) return;
  const {position} = review;
  position.filter = filter ?? position.filter;
  position.page = page;
  position.top = 0;
  $('#content').innerHTML = importedQueue(sourceData());
  const list = $('.quality-scroll');
  if ($('.quality-panel').getBoundingClientRect().top < 0) $('.quality-panel').scrollIntoView({block:'start'});
  const row = target == null ? null : $('#quality-row-'+target);
  if (row) {
    review.cursor = target;
    row.classList.add('returned');
    row.querySelector('input, button')?.focus({preventScroll:true});
    row.scrollIntoView({block:'center'});
  }
  rememberReview(list);
}

function returnToReview(index) {
  changeReviewPage(Math.floor(index / review.position.size), '全部', index);
}

function changeReviewSize(size) {
  const list = $('.quality-scroll');
  const top = list.getBoundingClientRect().top + $('.quality-labels').offsetHeight;
  const anchor = [...list.querySelectorAll('[data-index]')].find(row => row.getBoundingClientRect().bottom > top);
  const index = anchor ? Number(anchor.dataset.index) : review.visible[0];
  const filtered = reviewIndexes(sourceData().queues[module], review.entries, review.position.filter);
  const offset = filtered.findIndex(i => i >= index);
  review.position.size = size;
  changeReviewPage(Math.floor(Math.max(0,offset) / size), undefined, filtered[offset]);
}

function jumpPending() {
  const {entries, cursor} = review;
  const queue = sourceData().queues[module];
  let index = queue.findIndex((_, i) => i > cursor && !confirmed(entries[i]));
  if (index < 0) index = queue.findIndex((_, i) => !confirmed(entries[i]));
  if (index >= 0) returnToReview(index);
}

async function confirmReviewPage() {
  if (confirmingReview || review.readonly || !leaveForm()) return;
  const {entries, visible, position, good, pages} = review;
  const changes = {};
  // Work from the exact original indexes rendered when the page opened.
  for (const index of visible) {
    const before = entries[index] ?? null;
    if (confirmed(before)) continue;
    changes[index] = {before, after:{status:good, ...(before?.draft || before)}};
  }
  if (!Object.keys(changes).length) {
    if (position.page+1 < pages) changeReviewPage(position.page+1);
    else jumpPending();
    return;
  }

  // A page is one transaction. Keep it out of the optimistic single-edit queue
  // so a conflict can never turn confirmation into a partial save.
  confirmingReview = true;
  app.inert = true;
  showSync();
  try {
    await drainWrites();
    if (writes.length || saveError) return toast('请先处理未保存的草稿');
    const key = decisionKey(module);
    const response = await api('/api/periods/'+current.id+'/edits', {
      key, changes, revision:current.revision || 0
    });
    current.revision = response.revision;
    stalePeriod ||= response.stale;
    for (const [index, change] of Object.entries(changes)) entries[index] = change.after;
    cache.set(key, JSON.stringify(entries));
  } catch (error) {
    if (error.status === 409) stalePeriod = true;
    toast(error.status ? error.message : '未收到确认结果，请在本页重试');
    return;
  } finally {
    confirmingReview = false;
    app.inert = false;
    showSync();
  }

  // The pending filter shrinks as records are confirmed. Advance by original
  // index instead of skipping the next page of the shortened list.
  const indexes = reviewIndexes(sourceData().queues[module], entries, position.filter);
  const offset = indexes.findIndex(index => index > visible[visible.length-1]);
  if (offset >= 0) changeReviewPage(Math.floor(offset / position.size));
  else if (Object.values(entries).filter(confirmed).length < review.total) {
    review.cursor = visible[visible.length-1];
    jumpPending();
  } else {
    changeReviewPage(position.page, indexes.length ? position.filter : '全部');
    toast(module+'已全部确认');
  }
}

function importedQueue(data) {
  const queue = data.queues[module] || [];
  const entries = reviewEntries(module);
  const readonly = current.status === '已完成';
  const quality = module === '反馈质量';
  const [good,bad] = quality ? ['合格','不合格'] : ['正常','错误'];
  const filters = ['全部', '待检查', good, bad, '无法判断'];
  const key = 'review-position:' + current.id + ':' + module;
  const position = reviewPosition(key);
  if (!filters.includes(position.filter)) position.filter = '全部';
  const indexes = reviewIndexes(queue, entries, position.filter);
  const pages = Math.max(1, Math.ceil(indexes.length / position.size));
  position.page = Number.isInteger(position.page) ? Math.max(0, Math.min(position.page, pages-1)) : 0;
  const start = position.page * position.size;
  const visible = indexes.slice(start, start+position.size);
  review = {entries, visible, position, pages, quality, good, bad, readonly, total:queue.length, cursor:(visible[0] ?? 0)-1};
  const rows = visible.map(index => compactReviewRow(queue[index], index, entries[index]));
  const options = filters.map(value => `<option value="${value}" ${value === position.filter ? 'selected' : ''}>${value === bad ? '错误' : value}</option>`);
  const sizes = reviewSizes.map(n => `<option ${n === position.size ? 'selected' : ''}>${n}</option>`);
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
    <div class="quality-scroll" data-key="${esc(key)}" onscroll="rememberReview(this)">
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

