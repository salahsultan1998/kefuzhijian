// Summarize saved checks without generating or changing the sample.
function summaryCheckCounts(statuses, good, bad, expected) {
  const normal = statuses.filter(value => value === good).length;
  const errors = statuses.filter(value => value === bad).length;
  const unknown = statuses.filter(value => value === '无法判断').length;
  const judged = normal + errors;
  return { normal, errors, unknown, done: judged + unknown, expected,
    rate: judged ? (normal / judged * 100).toFixed(1) + '%' : null };
}

function summaryManualValue(values, key) {
  const raw = values[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function summaryRows() {
  const manual = Object.fromEntries(['竞品报告', '游戏体验', '建议', '临时任务'].map(name =>
    [name, JSON.parse(demoStorage.getItem('scores-' + current.name + name) || '{}')]));
  return people().map(([id, name]) => {
    const feedback = summaryCheckCounts(reviews(id).map(record => record.score), '合格', '不合格', 16);
    const audit = Object.fromEntries(auditModules.map(name => {
      const state = auditState(name, id);
      const sample = state.sample || [];
      const statuses = sample.map(key => state.decisions[key]?.status);
      return [name, summaryCheckCounts(statuses, '正常', '错误',
        state.sample ? sample.length : Math.ceil(240 * auditRate(name) / 100))];
    }));
    return { id, name, feedback, audit,
      competitorCompletion: summaryManualValue(manual['竞品报告'], id + '-score'),
      competitorQuality: summaryManualValue(manual['竞品报告'], id + '-quality'),
      game: summaryManualValue(manual['游戏体验'], id + '-score'),
      suggestions: summaryManualValue(manual['建议'], id + '-score'),
      extra: summaryManualValue(manual['临时任务'], id + '-score') };
  });
}

function summaryScoreCell(value) {
  return value === null ? '<span class="summary-muted">未录入</span>' : esc(value);
}

function summaryCheckCell(value) {
  if (!value.done) return `<span class="summary-muted">未检查</span><small>0 / ${value.expected} 条</small>`;
  return `<span>${value.rate ? '合格率 ' + value.rate : '暂无可判定结果'}</span>
    <small>已检查 ${value.done} / ${value.expected} · 错误 ${value.errors}</small>
    ${value.unknown ? `<small>无法判断 ${value.unknown}</small>` : ''}`;
}

function scoreSummaryView() {
  return `<div class="panel score-summary" style="margin-top:0">
    <div class="row"><div><h2>成绩汇总</h2><p class="muted">查看本周期每位客服的检查结果和已录入分数</p></div>
      <span class="pill">示例数据</span></div>
    <div class="summary-notice">计分规则、满分与权重待配置，总分暂不计算。合格率只统计已判定记录，无法判断不计入分母；未检查不代表合格。</div>
    <div class="summary-table-scroll" tabindex="0" aria-label="客服成绩汇总，可横向滚动">
      <table class="summary-table"><thead><tr>
        <th scope="col">客服</th><th scope="col">回复速度</th><th scope="col">回复质量</th>
        <th scope="col">内容审核</th><th scope="col">封禁处理</th>
        <th scope="col">竞品报告<br><small>完成度 / 质量</small></th>
        <th scope="col">游戏体验</th><th scope="col">建议</th><th scope="col">临时任务</th><th scope="col">总分</th>
      </tr></thead><tbody>${summaryRows().map(row => `<tr>
        <th scope="row">${esc(row.name)}<small>ID ${esc(row.id)}</small></th>
        <td><span class="summary-muted">待导入</span><small>尚无真实时长统计</small></td>
        <td>${summaryCheckCell(row.feedback)}</td>
        <td>${summaryCheckCell(row.audit['内容审核'])}</td>
        <td>${summaryCheckCell(row.audit['封禁处理'])}</td>
        <td>${summaryScoreCell(row.competitorCompletion)} / ${summaryScoreCell(row.competitorQuality)}</td>
        <td>${summaryScoreCell(row.game)}</td><td>${summaryScoreCell(row.suggestions)}</td>
        <td>${summaryScoreCell(row.extra)}</td><td><span class="summary-muted">待配置</span></td>
      </tr>`).join('')}</tbody></table>
    </div><p class="summary-footnote">分数在对应模块录入并保存，返回本页即可更新。当前抽检使用示例样本，结果不代表真实绩效。</p>
  </div>`;
}


const beforeSummaryContent = content;
content = function () {
  return module === '成绩汇总' ? scoreSummaryView() : beforeSummaryContent();
};
const beforeSummaryWorkspace = workspace;
workspace = function () {
  beforeSummaryWorkspace();
  if (module === '成绩汇总') document.querySelector('main').style.maxWidth = '1600px';
};
