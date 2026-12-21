"""Calculate saved previews and final grades with the same scoring rules."""
import math
from dataclasses import dataclass, field

REVIEWS = ('反馈质量', '内容审核', '封禁处理')
MANUAL = (
    ('竞品报告', 'score', '竞品完成度'),
    ('竞品报告', 'quality', '竞品质量'),
    ('游戏体验', 'score', '游戏体验'),
    ('建议', 'score', '建议'),
    ('临时任务', 'score', '临时任务'),
)
MANUAL_FIELDS = {(module, field): column for module, field, column in MANUAL}
COLUMNS = ['反馈速度', *REVIEWS, *(column for _, _, column in MANUAL)]


@dataclass
class GradeInputs:
    reviews: dict[str, dict[int, dict]] = field(default_factory=dict)
    manual: dict[tuple[str, str], object] = field(default_factory=dict)
    overrides: dict[tuple[str, str], dict] = field(default_factory=dict)


def validate_limits(limits):
    for column in COLUMNS:
        value = limits.get(column) if isinstance(limits, dict) else None
        if (type(value) not in (int, float) or not math.isfinite(value)
                or value < 0 or round(value, 2) != value):
            raise ValueError(f'请检查「{column}」满分，应为非负数且最多保留两位小数')
    return limits


def parse_score(raw, maximum):
    if type(raw) not in (str, int, float):
        return None
    try:
        value = float(raw)
    except (ValueError, OverflowError):
        return None
    if math.isfinite(value) and 0 <= value <= maximum and round(value, 2) == value:
        return value
    return None


def _weighted(passed, count, maximum):
    # Round each component to the nearest cent before adding the total.
    cents = round(maximum * 100)
    return ((2 * passed * cents + count) // (2 * count)) / 100


def _unavailable(note, override, maximum):
    cell = dict(score=None, note=note, eligible=True)
    if isinstance(override, dict):
        score = parse_score(override.get('score'), maximum)
        reason = override.get('reason')
        if score is not None and isinstance(reason, str) and reason.strip():
            cell.update(score=score, reason=reason.strip())
    return cell


def unassigned_count(period, data):
    roster = {person[0] for person in period['agents']}
    return sum(record.get('owner') not in roster
               for queue in data['queues'].values() for record in queue)


def confirmed_status(record):
    # A reopened decision counts as pending until the page is confirmed again.
    return None if 'draft' in record else record.get('status')


def build_grades(period, data, inputs: GradeInputs, limits, *, preview=False):
    validate_limits(limits)
    # Legacy periods may contain unmapped samples. Keep them readable, but
    # never let a partial roster authorize an override or finalization.
    unassigned = unassigned_count(period, data)
    if unassigned and not preview:
        raise ValueError('有样本无法对应到周期客服名单，请核对名单后重新导入')
    rows = []
    for agent, name in period['agents']:
        stats = data['stats'].get(agent, {})
        valid = stats.get('valid', 0)
        if valid:
            speed = dict(score=_weighted(valid - stats['late'], valid, limits['反馈速度']), note='')
        else:
            speed = _unavailable('无有效时长', inputs.overrides.get((agent, '反馈速度')), limits['反馈速度'])
        cells = [speed]
        pending = False
        for module in REVIEWS:
            saved = inputs.reviews.get(module, {})
            good, bad = ('合格', '不合格') if module == '反馈质量' else ('正常', '错误')
            statuses = [confirmed_status(saved.get(i, {}))
                        for i, record in enumerate(data['queues'].get(module, []))
                        if record.get('owner') == agent]
            passed = statuses.count(good)
            judged = passed + statuses.count(bad)
            checked = judged + statuses.count('无法判断')
            count = len(statuses)
            if not judged and checked == count:
                note = '全部无法判断' if count else '无样本'
                cells.append(_unavailable(note, inputs.overrides.get((agent, module)), limits[module]))
            else:
                pending |= checked != count
                score = _weighted(passed, judged, limits[module]) if judged else None
                cells.append(dict(score=score, note=f'{checked}/{count} 已查'))
        for _, _, column in MANUAL:
            raw = inputs.manual.get((agent, column))
            score = parse_score(raw, limits[column])
            note = ''
            if score is None:
                note = '未录入' if raw is None or not str(raw).strip() else '分数无效'
            cells.append(dict(score=score, note=note))
        total = None
        if not pending and all(cell['score'] is not None for cell in cells):
            total = sum(round(cell['score'] * 100) for cell in cells) / 100
        rows.append(dict(id=agent, name=name, cells=cells, total=total))

    completed = sum(row['total'] is not None for row in rows)
    return dict(columns=COLUMNS, rows=rows, completed=completed,
                complete=not unassigned and bool(rows) and completed == len(rows),
                maximum=sum(round(limits[c] * 100) for c in COLUMNS) / 100)
