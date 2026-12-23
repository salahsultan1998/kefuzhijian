const {reviews:reviewColumns, manual:manualColumns} = JSON.parse($('#grade-columns').textContent);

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
  const limit = scoreLimits[column];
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
  const limits = scoreLimits;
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
    `<th scope="col">${esc(column)}<small>${limits[column]} 分</small></th>`).join('');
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
  const locked = current.status === '已完成';
  return `<div class="panel grade-panel"><div class="row"><div><h2>周期成绩</h2><small>${gradeStatus(grades)}</small></div>
    <div class="grade-tools"><button onclick="exportGrades()" ${current.unassigned ? 'disabled' : ''}>导出成绩报告</button>
      ${locked ? '' : `<button class="primary" onclick="finalizePeriod()" ${grades.complete && !current.unassigned ? '' : 'disabled'}>定稿</button>`}</div></div>
    <p class="muted">反馈速度得分为满分乘以按时率。抽检得分为满分乘以合格率，无法判断的记录不计入分母。</p>
    <div class="grade-scroll" tabindex="0" aria-label="各项成绩，可横向滚动">${gradeTable(grades, !locked && !current.unassigned)}</div>
    ${!locked && !grades.complete ? '<p class="muted">完成所有审核、手动评分及必要的补录后，可定稿。</p>' : ''}
    ${overrideNotes(grades)}</div>`;
}

async function exportGrades() {
  if (current.unassigned || !await flushEdits()) return;
  const grades = savedGrades;
  const label = sourceData().final ? '定稿' : '草稿';
  const title = `${esc(current.name)} · 成绩报告（${label}）`;
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title>
    <style>body{font:14px/1.6 system-ui,sans-serif;color:#203344}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
    th,td{padding:8px;border:1px solid #ccd5d8;text-align:right}th:first-child{text-align:left}
    small{display:block;color:#52646c}li div{white-space:pre-wrap;overflow-wrap:anywhere}
    @page{size:landscape}tr,li{break-inside:avoid}</style>
    <h1>${title}</h1><p>${esc(current.start)} 至 ${esc(current.end)} · 版本 ${esc(current.version ?? 1)} · ${gradeStatus(grades)}</p>
    ${gradeTable(grades)}${overrideNotes(grades)}</html>`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([html], {type:'text/html;charset=utf-8'}));
  a.download = `${current.start}-v${current.version ?? 1}-成绩报告-${label}.html`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
