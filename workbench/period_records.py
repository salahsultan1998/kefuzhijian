"""Account-scoped period records and compatibility with pre-versioned imports.

The caller owns the SQLite transaction. Browser state keeps its original keys;
grading receives only the resolved values for this version.
"""
import json
from dataclasses import dataclass

from .grading import GradeInputs, MANUAL_FIELDS, REVIEWS


INDEX = 'demo-periods'
PROTECTED = ('import:', 'decisions:', 'scores-', 'overrides:', 'review-position:')
HIDDEN = (*PROTECTED, 'audit-demo-', 'demo-reviews-')
MANUAL_MODULES = tuple(dict.fromkeys(module for module, _ in MANUAL_FIELDS))


def reserved_key(key):
    return key == INDEX or key.startswith(PROTECTED)


@dataclass(frozen=True)
class EditTarget:
    key: str
    kind: str
    module: str = ''


def edit_targets(period_id):
    for name in REVIEWS:
        yield EditTarget(f'decisions:{period_id}:{name}', 'review', name)
    for name in MANUAL_MODULES:
        yield EditTarget(f'scores-{period_id}{name}', 'manual', name)
    yield EditTarget(f'overrides:{period_id}', 'override')


def edit_target(period_id, key):
    return next((item for item in edit_targets(period_id) if item.key == key), None)


def period_keys(period):
    period_id = period['id']
    keys = {target.key for target in edit_targets(period_id)}
    keys.update(('import:' + period_id, 'review-position:' + period_id))
    if not period.get('isolatedRecords'):
        keys.update('scores-' + period['name'] + module for module in MANUAL_MODULES)
    return keys


@dataclass
class PeriodSnapshot:
    period_id: str
    source: dict
    state: dict

    def grade_inputs(self):
        inputs = GradeInputs()
        for target in edit_targets(self.period_id):
            if target.key not in self.state:
                continue
            fields = json.loads(self.state[target.key])
            if target.kind == 'review':
                queue = self.source['queues'].get(target.module, [])
                inputs.reviews[target.module] = {
                    i: fields[str(i)] for i in range(len(queue)) if str(i) in fields
                }
            elif target.kind == 'manual':
                for field, value in fields.items():
                    agent, _, suffix = field.rpartition('-')
                    column = MANUAL_FIELDS.get((target.module, suffix))
                    if column:
                        inputs.manual[agent, column] = value
            else:
                for field, value in fields.items():
                    agent, _, column = field.rpartition(':')
                    inputs.overrides[agent, column] = value
        return inputs


class PeriodRecords:
    def __init__(self, conn, user_id):
        self.conn = conn
        self.user_id = user_id
        self.periods = json.loads(self._read(INDEX) or '[]')
        # Old lists were stored newest first, including archived versions.
        versions = {}
        for period in reversed(self.periods):
            if not period.get('imported'):
                continue
            dates = period['start'], period['end']
            version = period.setdefault('version', versions.get(dates, 0) + 1)
            versions[dates] = max(version, versions.get(dates, 0))

    def _read(self, key):
        row = self.conn.execute('SELECT value FROM state WHERE user_id=? AND key=?',
                                (self.user_id, key)).fetchone()
        return row[0] if row else None

    def _put(self, key, value):
        self.conn.execute('INSERT OR REPLACE INTO state(user_id,key,value) VALUES (?,?,?)',
                          (self.user_id, key, json.dumps(value, ensure_ascii=False)))

    def imported(self):
        return [p for p in self.periods if p.get('imported')]

    def find(self, period_id):
        return next((p for p in self.imported() if p.get('id') == period_id), None)

    def public_state(self):
        # Filter in SQL so listing periods never loads the original sample data.
        exclusions = ' AND '.join('key NOT GLOB ?' for _ in HIDDEN)
        rows = self.conn.execute(
            'SELECT key,value FROM state WHERE user_id=? AND key != ? AND ' + exclusions,
            (self.user_id, INDEX, *(prefix + '*' for prefix in HIDDEN)))
        state = dict(rows)
        periods = self.imported()
        if periods:
            state[INDEX] = json.dumps(periods, ensure_ascii=False)
        return state

    def review_progress(self, period_id):
        return json.loads(self._read('review-position:' + period_id) or '{}')

    def save_position(self, period_id, module, position):
        # Navigation never changes the grade revision or the review decisions.
        progress = self.review_progress(period_id)
        progress.setdefault('positions', {})[module] = position
        progress['lastModule'] = module
        self._put('review-position:' + period_id, progress)

    def save_index(self):
        self._put(INDEX, self.periods)

    def delete_period(self, period):
        self.periods.remove(period)
        keys = period_keys(period)
        # Pre-versioned imports can share manual scores stored under the month name.
        for other in self.imported():
            keys.difference_update(period_keys(other))
        self.conn.executemany('DELETE FROM state WHERE user_id=? AND key=?',
                              [(self.user_id, key) for key in keys])
        self.save_index()

    def save_source(self, period, data):
        self._put('import:' + period['id'], data)

    def _value(self, period, target):
        value = self._read(target.key)
        # Only old imports can fall back to a name. Even an empty ID record wins.
        if value is None and target.kind == 'manual' and not period.get('isolatedRecords'):
            value = self._read('scores-' + period['name'] + target.module)
        return value

    def read_edit(self, period, target):
        return json.loads(self._value(period, target) or '{}')

    def save_edit(self, period, target, values):
        self._put(target.key, values)
        period['revision'] = period.get('revision', 0) + 1
        self.save_index()

    def snapshot(self, period):
        source_key = 'import:' + period['id']
        raw = self._read(source_key)
        if not raw:
            raise MissingSource('缺少原始周期数据')
        state = {source_key: raw}
        for target in edit_targets(period['id']):
            value = self._value(period, target)
            if value is not None:
                state[target.key] = value
        return PeriodSnapshot(period['id'], json.loads(raw), state)


class MissingSource(Exception):
    pass
