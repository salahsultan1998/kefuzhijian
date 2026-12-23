// A page keeps the original sample indexes until navigation or a successful save.
function confirmed(entry) {
  return Boolean(entry?.status && !entry.draft);
}

export class ReviewPage {
  static sizes = [10, 20, 50, 100];
  static resultTypes = ['通过', '未通过', '删除', '无操作', '其他'];

  static decisions(entries) {
    return Object.fromEntries(Object.entries(entries).filter(([, entry]) => confirmed(entry)));
  }

  constructor({name, total, entries, results = [], position = {}, readonly = false}) {
    this.total = total;
    this.entries = entries;
    this.readonly = readonly;
    this.quality = name === '反馈质量';
    this.good = this.quality ? '合格' : '正常';
    this.bad = this.quality ? '不合格' : '错误';
    this.filters = ['全部', '待检查', this.good, this.bad];
    this.results = this.quality ? [] : results.map(value => {
      const result = (value || '').trim();
      return ReviewPage.resultTypes.includes(result) ? result : '其他';
    });
    if (this.quality || !this.results.includes(position.result)) delete position.result;
    this.position = position;
    if (!ReviewPage.sizes.includes(position.size)) {
      // Positions saved before page sizes were selectable used 20 rows.
      position.size = 50;
      position.page = Math.floor((position.page || 0) * 20 / position.size);
      position.top = 0;
    }
    const top = position.top;
    this.move(position.page, position.filter, position.anchor);
    position.top = top || 0;
  }

  row(index) {
    const entry = this.entries[index];
    const value = entry?.draft || entry;
    const mark = value?.status === this.bad ? 'bad' : value?.status === '无法判断' ? 'legacy' : 'ok';
    return {mark, comment:value?.comment || '', status:value?.status, confirmed:confirmed(entry)};
  }

  #matchesResult(index) {
    return !this.position.result || this.results[index] === this.position.result;
  }

  filterResult(result) {
    if (this.saving) return;
    this.position.result = this.results.includes(result) ? result : undefined;
    this.move(0);
  }

  #indexes() {
    const {filter} = this.position;
    const indexes = [];
    for (let i = 0; i < this.total; i++) {
      if (!this.#matchesResult(i)) continue;
      const entry = this.entries[i];
      if (filter === '全部' || (filter === '待检查' ? !confirmed(entry) : (entry?.draft || entry)?.status === filter))
        indexes.push(i);
    }
    return indexes;
  }

  move(page, filter = this.position.filter, target) {
    if (this.saving) return;
    const pos = this.position;
    pos.filter = this.filters.includes(filter) ? filter : '全部';
    const indexes = this.#indexes();
    this.filteredCount = indexes.length;
    this.pages = Math.max(1, Math.ceil(indexes.length / pos.size));
    const offset = target == null ? -1 : indexes.indexOf(target);
    if (offset >= 0) page = Math.floor(offset / pos.size);
    pos.anchor = offset >= 0 ? target : undefined;
    pos.page = Number.isInteger(page) ? Math.max(0, Math.min(page, this.pages - 1)) : 0;
    pos.top = 0;
    this.start = pos.page * pos.size;
    this.visible = indexes.slice(this.start, this.start + pos.size);
    this.cursor = pos.anchor ?? (this.visible[0] ?? 0) - 1;
    return target;
  }

  // Page labels are one-based. Keep the ends reachable on long queues.
  pageNumbers() {
    if (this.pages <= 7) return Array.from({length:this.pages}, (_, i) => i + 1);
    const current = this.position.page + 1;
    if (current <= 4) return [1, 2, 3, 4, 5, null, this.pages];
    if (current >= this.pages - 3)
      return [1, null, ...Array.from({length:5}, (_, i) => this.pages - 4 + i)];
    return [1, null, current - 1, current, current + 1, null, this.pages];
  }

  resize(size, anchor) {
    if (this.saving || !ReviewPage.sizes.includes(size)) return;
    const indexes = this.#indexes();
    const offset = indexes.findIndex(index => index >= anchor);
    this.position.size = size;
    return this.move(Math.floor(Math.max(0, offset) / size), this.position.filter, indexes[offset]);
  }

  returnTo(index) {
    if (this.saving) return;
    if (!this.#matchesResult(index)) delete this.position.result;
    return this.move(Math.floor(index / this.position.size), '全部', index);
  }

  jumpPending() {
    for (let step = 1; step <= this.total; step++) {
      const index = (this.cursor + step) % this.total;
      if (this.#matchesResult(index) && !confirmed(this.entries[index]))
        return this.move(0, this.position.filter === '待检查' ? '待检查' : '全部', index);
    }
  }

  edit(index, patch) {
    if (this.readonly || this.saving || !this.visible.includes(index)) return;
    if (patch.status !== undefined && ![this.good, this.bad].includes(patch.status)) return;
    const {draft, ...original} = this.entries[index] || {};
    const next = {status:this.good, ...(draft || original), ...patch};
    const same = next.status === (original.status || this.good) && (next.comment || '') === (original.comment || '');
    this.entries[index] = same ? original : {...original, draft:next};
    this.position.last = this.cursor = index;
  }

  summary() {
    const records = Object.values(this.entries);
    const pending = this.visible.filter(index => !confirmed(this.entries[index]));
    const marks = this.visible.map(index => this.row(index).mark);
    return {
      done:records.filter(confirmed).length,
      drafts:records.filter(entry => entry.draft).length,
      pending:pending.length,
      pendingInResult:!this.position.result || this.results.some((_, i) =>
        this.#matchesResult(i) && !confirmed(this.entries[i])),
      revise:pending.length > 0 && pending.every(index => this.entries[index]?.status),
      bad:marks.filter(mark => mark === 'bad').length,
      good:marks.filter(mark => mark === 'ok').length,
      needsDecision:pending.find(index => this.row(index).mark === 'legacy'),
      next:this.position.page + 1 < this.pages
    };
  }

  async confirm({flushDrafts, savePage}) {
    if (this.readonly || this.saving) return;
    const changes = {};
    for (const index of this.visible) {
      const before = this.entries[index] ?? null;
      if (confirmed(before)) continue;
      if (this.row(index).mark === 'legacy') return {target:index, needsDecision:true};
      changes[index] = {before, after:{status:this.good, ...(before?.draft || before)}};
    }
    const pos = this.position;
    if (!Object.keys(changes).length) {
      if (pos.page + 1 < this.pages) this.move(pos.page + 1);
      else return {target:this.jumpPending()};
      return {};
    }

    // One batch, outside the per-field retry queue. Failure leaves the page intact.
    this.saving = true;
    try {
      await flushDrafts();
      await savePage(changes);
      for (const [index, change] of Object.entries(changes)) this.entries[index] = change.after;
    } finally {
      this.saving = false;
    }

    // With a shrinking pending filter the next batch may still be on page 1.
    this.cursor = this.visible.at(-1);
    const indexes = this.#indexes();
    const offset = indexes.findIndex(index => index > this.cursor);
    if (offset >= 0) this.move(Math.floor(offset / pos.size));
    else if (this.summary().done < this.total) {
      const target = this.jumpPending();
      if (target !== undefined) return {target};
      this.move(pos.page);
      return {resultComplete:true};
    }
    else {
      this.move(pos.page, indexes.length ? pos.filter : '全部');
      return {complete:true};
    }
    return {};
  }
}
