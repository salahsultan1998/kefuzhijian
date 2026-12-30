const {reviews:reviewColumns, manual:manualColumns} = JSON.parse($('#grade-columns').textContent);

function maxScore(column) {
  return scoreLimits[column]?.满分 ?? scoreLimits[column];
}

function speedDescription() {
  const rule = scoreLimits.反馈速度;
  if (typeof rule === 'number') return '本期定稿使用按时率计算速度得分。';
  const {满分时长, 扣分间隔, 每次扣分, 最低分} = rule;
  return `平均时长在 ${满分时长} 分钟内得满分，超出部分每 ${扣分间隔} 分钟扣 ${每次扣分} 分，按比例计算，最低 ${最低分} 分。`;
}

function gradeOverrides() {
  return JSON.parse(demoStorage.getItem('overrides:' + current.id) || '{}');
}

function editOverride(rowIndex, columnIndex) {
  if (current.status === '已完成') return;
  const grades = savedGrades;
  const row = grades.rows[rowIndex];
  const cell = row.cells[columnIndex];
  if (!cell.eligible) return;
  const column = grades.columns[columnIndex];
  const limit = maxScore(column);
  const dialog = document.createElement('dialog');
  dialog.className = 'override-editor';
  dialog.setAttribute('aria-labelledby', 'override-heading');
  dialog.innerHTML = `<form data-draft oninput="markDraft(this)">
    <h2 id="override-heading">${esc(row.name)} · ${esc(column)}</h2>
    <p>${esc(cell.note)}，请补录分数并说明依据。</p>
    <label for="override-score">分数（满分 ${limit}）</label>
    <input id="override-score" type="number" step="0.01" min="0" max="${limit}" required autofocus value="${cell.score ?? ''}">
    <label for="override-reason">补录原因</label>
    <textarea id="override-reason" rows="3" required oninput="this.setCustomValidity('')">${esc(cell.reason || '')}</textarea>
    <div class="grade-tools"><button type="button">取消</button><button class="primary">保存补录</button></div>
  </form>`;
  const form = dialog.querySelector('form');
  const score = form.querySelector('input');
  const reason = form.querySelector('textarea');
  function closeEditor() {
    clearDraft(form);
    dialog.close();
    dialog.remove();
  }
  function cancel() {
    const changed = score.value !== score.defaultValue || reason.value !== reason.defaultValue;
    if (!changed || confirm('放弃本次补录的修改？')) closeEditor();
  }
  dialog.oncancel = event => { event.preventDefault(); cancel(); };
  form.querySelector('button[type="button"]').onclick = cancel;
  form.onsubmit = event => {
    event.preventDefault();
    if (!reason.value.trim()) {
      reason.setCustomValidity('请填写补录原因');
      reason.reportValidity();
      return;
    }
    const values = gradeOverrides();
    values[row.id + ':' + column] = {score:score.valueAsNumber, reason:reason.value.trim()};
    demoStorage.setItem('overrides:' + current.id, JSON.stringify(values));
    closeEditor();
    workspace();
  };
  document.body.append(dialog);
  dialog.showModal();
}

function gradeTable(grades, editable = false) {
  const rows = grades.rows.map((row, rowIndex) => {
    const cells = row.cells.map((cell, colIndex) => {
      const label = cell.score === null ? '补录' : '已补录';
      const action = editable && cell.eligible
        ? `<button class="override-link" aria-label="${esc(row.name)} ${esc(grades.columns[colIndex])} ${label}" onclick="editOverride(${rowIndex},${colIndex})">${label}</button>`
        : '';
      return `<td>${cell.score ?? '—'}<small>${esc(cell.note)}</small>${action}</td>`;
    });
    return `<tr><th scope="row">${esc(row.name)}</th>${cells.join('')}<td><b>${row.total ?? '待完成'}</b></td></tr>`;
  });
  const headers = grades.columns.map(column =>
    `<th scope="col">${esc(column)}<small>${maxScore(column)} 分</small></th>`).join('');
  return `<table class="grades"><thead><tr><th scope="col">客服</th>${headers}
    <th scope="col">总分<small>${grades.maximum} 分</small></th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function overrideNotes(grades) {
  const notes = [];
  for (const row of grades.rows) {
    row.cells.forEach((cell, index) => {
      if (cell.reason) notes.push(`<li><b>${esc(row.name)} · ${esc(grades.columns[index])} · ${cell.score} 分</b>（${esc(cell.note)}）<div dir="auto">${esc(cell.reason)}</div></li>`);
    });
  }
  return notes.length ? `<section class="override-notes"><h3>补录记录</h3><ul>${notes.join('')}</ul></section>` : '';
}

function gradeStatus(grades) {
  if (current.unassigned) return '样本归属待核对';
  const final = sourceData().final;
  const status = final ? '定稿 · ' + new Date(final.at).toLocaleString('zh-CN', {
    timeZone:'Asia/Shanghai', dateStyle:'medium', timeStyle:'short'
  }) + '（北京时间）' : '草稿';
  return `${status} · 已完成 ${grades.completed} / ${grades.rows.length} 人`;
}

function gradesView() {
  const grades = savedGrades;
  const data = sourceData();
  const locked = current.status === '已完成';
  return `<div class="panel grade-panel"><div class="row"><div><h2>周期成绩</h2><small>${gradeStatus(grades)}</small></div>
    <div class="grade-tools"><button onclick="exportGrades(this)" ${current.unassigned ? 'disabled' : ''}>导出成绩表</button>
      <button onclick="chooseReport()" ${current.unassigned ? 'disabled' : ''}>导出客服报告</button>
      ${locked ? '' : `<button class="primary" onclick="finalizePeriod()" ${grades.complete && !current.unassigned ? '' : 'disabled'}>定稿</button>`}</div></div>
    <details><summary>评分规则</summary>${speedDescription()}抽检得分按已确认的正确率计算。</details>
    <div class="grade-scroll" tabindex="0" aria-label="各项成绩，可横向滚动">${gradeTable(grades, !locked && !current.unassigned)}</div>
    ${!locked && !grades.complete ? '<p class="muted">完成所有审核、手动评分及必要的补录后，可定稿。</p>' : ''}
    ${overrideNotes(grades)}
    ${data.preview?.modules ? '<details class="grade-import"><summary>查看导入核对记录</summary>'+previewTable({preview:data.preview})+'</details>'
      : '<p class="muted">早期导入未保留完整的文件核对记录。</p>'}</div>`;
}

function downloadReport(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function exportGrades(button) {
  if (current.unassigned || button.disabled) return;
  button.disabled = true;
  button.textContent = '正在生成 PDF…';
  try {
    if (!await flushEdits()) return;
    const period = current;
    const pdf = await api('/api/periods/'+period.id+'/grades.pdf', {
      revision:period.revision || 0, status:period.status, limits:scoreLimits
    });
    if (!button.isConnected || current !== period) return;
    const label = period.status === '已完成' ? '定稿' : '草稿';
    downloadReport(pdf, `客服绩效汇总_${period.start.slice(0,7)}_v${period.version}_${label}.pdf`);
  } catch (error) {
    if (button.isConnected) toast(error.message);
  } finally {
    button.textContent = '导出成绩表';
    button.disabled = false;
  }
}

function chooseReport() {
  if (current.unassigned) return;
  const period = current;
  const label = period.status === '已完成' ? '定稿' : '草稿';
  let checked = 0, errors = 0;
  for (const name of reviewColumns) {
    for (const decision of Object.values(decisions(name))) {
      checked++;
      if (['错误', '不合格'].includes(decision.status)) errors++;
    }
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'report-picker';
  dialog.setAttribute('aria-labelledby','report-title');
  dialog.innerHTML = `<form>
    <h2 id="report-title">导出客服报告</h2>
    <p>${esc(period.start)} 至 ${esc(period.end)} · v${period.version} · ${label}</p>
    <p>${period.agents.length} 位客服，每人一份阿语 PDF，打包为 ZIP。</p>
    <label><input type="radio" name="scope" value="errors" checked>仅错误明细（${errors} 条）</label>
    <label><input type="radio" name="scope" value="all">全部已确认明细（${checked} 条）</label>
    <small>含个人成绩及评分备注，抽检原文和备注保留原语言。</small>
    <p role="alert" hidden></p>
    <div class="grade-tools"><button type="button">取消</button>
      <button class="primary" type="submit">生成并下载</button></div></form>`;
  const form = dialog.querySelector('form');
  const submit = form.querySelector('[type=submit]');
  const alert = form.querySelector('[role=alert]');
  form.querySelector('button[type=button]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const scope = form.elements.scope.value;
    alert.hidden = true;
    submit.disabled = true;
    submit.textContent = '正在生成报告…';
    for (const input of form.querySelectorAll('input')) input.disabled = true;
    try {
      if (!await flushEdits()) return dialog.close();
      if (!dialog.open || current !== period) return;
      const archive = await api('/api/periods/'+period.id+'/reports.zip', {
        revision:period.revision || 0, status:period.status, limits:scoreLimits, scope
      });
      if (!dialog.open || current !== period) return;
      const range = scope === 'errors' ? '仅错误' : '全部已确认';
      downloadReport(archive, `客服个人报告_${period.start.slice(0,7)}_v${period.version}_${label}_${range}.zip`);
      dialog.close();
    } catch (error) {
      alert.textContent = error.message;
      alert.hidden = false;
      submit.disabled = false;
      submit.textContent = '重新生成';
      for (const input of form.querySelectorAll('input')) input.disabled = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
}
