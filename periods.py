"""Supervisor-owned periods. Only explicit, versioned changes may edit an import."""
import hashlib
import json
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from flask import jsonify, request, session

from grading import REVIEWS, build_grades, parse_score, unassigned_count, validate_limits
from import_records import import_records


MANUAL = ('竞品报告', '游戏体验', '建议', '临时任务')
LIMITS = Path(__file__).parent / 'static' / 'scoring.json'


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def get_limits():
    try:
        return validate_limits(json.loads(LIMITS.read_text(encoding='utf-8')))
    except (OSError, ValueError) as error:
        raise ValueError(f'scoring.json 配置错误：{error}') from error


def read_value(conn, key, default=None):
    row = conn.execute('SELECT value FROM state WHERE user_id=? AND key=?',
                       (session['user_id'], key)).fetchone()
    return row[0] if row else default


def put_value(conn, key, value):
    conn.execute('INSERT OR REPLACE INTO state(user_id,key,value) VALUES (?,?,?)',
                 (session['user_id'], key, json.dumps(value, ensure_ascii=False)))


def overview(conn):
    periods = json.loads(read_value(conn, 'demo-periods', '[]'))
    # Old lists were stored newest first, including archived versions.
    versions = {}
    for period in reversed(periods):
        if not period.get('imported'):
            continue
        dates = period['start'], period['end']
        version = period.setdefault('version', versions.get(dates, 0) + 1)
        versions[dates] = max(version, versions.get(dates, 0))
    return periods


def imported_periods(periods):
    return [p for p in periods if p.get('imported')]


def find_period(periods, period_id):
    return next((p for p in periods if p.get('imported') and p.get('id') == period_id), None)


def editable_keys(period_id):
    return [f'decisions:{period_id}:{name}' for name in REVIEWS] + [
        f'scores-{period_id}{name}' for name in MANUAL] + ['overrides:' + period_id]


def period_state(conn, period):
    state = {}
    for key in editable_keys(period['id']):
        value = read_value(conn, key)
        # Old imports predate UUID-scoped manual scores. Never inherit these on a new version.
        if value is None and key.startswith('scores-') and not period.get('isolatedRecords'):
            legacy = key.replace('scores-' + period['id'], 'scores-' + period['name'], 1)
            value = read_value(conn, legacy)
        if value is not None:
            state[key] = value
    return state


def related(periods, start, end, digest):
    return [dict(id=p['id'], version=p.get('version', 1), archived=bool(p.get('deleted')),
                 sameFiles=p.get('digest') == digest, created=p.get('created'))
            for p in periods if p.get('imported') and (
                (p['start'], p['end']) == (start, end) or p.get('digest') == digest)]


def preview_import(conn):
    feedback = request.files.get('feedback_file')
    audit = request.files.get('audit_file')
    if not feedback or not audit:
        return jsonify(error='请选择 CSV 和 Excel 两份文件'), 400
    if not feedback.filename.lower().endswith('.csv') or not audit.filename.lower().endswith(('.xlsx', '.xls')):
        return jsonify(error='需要一份 CSV 和一份 Excel'), 400
    digest = hashlib.sha256()
    for source in (feedback, audit):
        digest.update(hashlib.file_digest(source.stream, 'sha256').digest()
                      if hasattr(hashlib, 'file_digest') else hashlib.sha256(source.read()).digest())
        source.seek(0)
    try:
        result = import_records(feedback, audit)
    except ValueError as error:
        return jsonify(error=str(error)), 400
    except Exception:
        return jsonify(error='无法解析导出文件，请核对文件格式和工作表'), 400
    preview = result['preview']
    if preview['errors']:
        return jsonify(preview=preview)
    key = str(uuid4())
    result['digest'] = digest.hexdigest()
    matches = related(overview(conn), result['start'], result['end'], result['digest'])
    result['prior'] = [p['id'] for p in matches]
    with conn:
        conn.execute('DELETE FROM pending_import WHERE expires <= ?', (time.time(),))
        conn.execute('INSERT INTO pending_import VALUES(?,?,?,?)',
                     (session['user_id'], key, time.time() + 1800, json.dumps(result, ensure_ascii=False)))
    return jsonify(preview=preview, token=key, matches=matches)


def commit_import(conn, body):
    key = body.get('token')
    if not isinstance(key, str) or not key:
        return jsonify(error='请先核对两份文件'), 400
    with conn:
        conn.execute('BEGIN IMMEDIATE')
        periods = overview(conn)
        if find_period(periods, key):
            return jsonify(id=key)
        row = conn.execute('SELECT value FROM pending_import WHERE user_id=? AND token=? AND expires>?',
                           (session['user_id'], key, time.time())).fetchone()
        if not row:
            return jsonify(error='核对已过期，请重新核对文件'), 410
        data = json.loads(row[0])
        start, end = data['start'], data['end']
        digest = data.pop('digest')
        matches = related(periods, start, end, digest)
        if [p['id'] for p in matches] != data.pop('prior'):
            return jsonify(error='其他窗口已创建同周期版本，请重新核对'), 409
        if matches and body.get('newVersion') is not True:
            return jsonify(error='已有相同周期或文件，请确认是否另建版本'), 409
        version = max([len(matches), *(p['version'] for p in matches)]) + 1
        period = dict(id=key, imported=True, isolatedRecords=True, start=start, end=end,
                      name=start[:7]+' 客服考核', status='进行中', revision=0,
                      agents=list(data['names'].items()), version=version, created=timestamp(),
                      sampleCounts={name: len(queue) for name, queue in data['queues'].items()},
                      digest=digest, files=[s['filename'] for s in data['preview']['sources'].values()])
        periods.insert(0, period)
        put_value(conn, 'demo-periods', periods)
        put_value(conn, 'import:'+key, data)
        conn.execute('DELETE FROM pending_import WHERE user_id=? AND token=?', (session['user_id'], key))
    return jsonify(id=key)


def install_period_routes(app, db):
    @app.post('/api/import')
    def import_period():
        if request.is_json:
            body = request.get_json(silent=True)
            if not isinstance(body, dict):
                return jsonify(error='请重新核对文件'), 400
            return commit_import(db(), body)
        return preview_import(db())

    @app.get('/api/periods/<period_id>')
    def open_period(period_id):
        with db() as conn:
            conn.execute('BEGIN')
            period = find_period(overview(conn), period_id)
            if not period or period.get('deleted'):
                return jsonify(error='周期不存在或已移入归档'), 404
            state = period_state(conn, period)
            state['import:'+period_id] = read_value(conn, 'import:'+period_id)
            if not state['import:'+period_id]:
                return jsonify(error='缺少原始周期数据'), 409
        data = json.loads(state['import:'+period_id])
        period['unassigned'] = unassigned_count(period, data)
        try:
            limits = data['final']['limits'] if data.get('final') else get_limits()
        except ValueError as error:
            return jsonify(error=str(error)), 400
        return jsonify(period=period, state=state, limits=limits)

    @app.get('/api/periods/<period_id>/revision')
    def check_revision(period_id):
        period = find_period(overview(db()), period_id)
        if not period or period.get('deleted'):
            return jsonify(error='周期不存在或已移入归档'), 404
        try:
            limits = get_limits() if period['status'] == '进行中' else None
        except ValueError as error:
            return jsonify(error=str(error)), 400
        return jsonify(revision=period.get('revision', 0), status=period['status'], limits=limits)

    @app.post('/api/periods/<period_id>/archive')
    def archive_period(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or type(body.get('archived')) is not bool:
            return jsonify(error='请指定归档或恢复'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            periods = overview(conn)
            period = find_period(periods, period_id)
            if not period:
                return jsonify(error='周期不存在'), 404
            period['deleted'] = body['archived']
            put_value(conn, 'demo-periods', periods)
        return jsonify(periods=imported_periods(periods))

    @app.post('/api/periods/<period_id>/edits')
    def edit_period(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get('key') not in editable_keys(period_id):
            return jsonify(error='无效的考核模块'), 400
        key = body['key']
        changes = body.get('changes')
        if not isinstance(changes, dict) or not changes:
            return jsonify(error='缺少要保存的条目'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            periods = overview(conn)
            period = find_period(periods, period_id)
            if not period or period.get('deleted') or period['status'] != '进行中':
                return jsonify(error='该周期已归档或定稿，请刷新查看'), 409
            state = period_state(conn, period)
            saved = json.loads(state.get(key, '{}'))
            revision = period.get('revision', 0)
            limits = None
            if key.startswith('decisions:'):
                if 'sampleCounts' not in period:
                    data = json.loads(read_value(conn, 'import:'+period_id))
                    period['sampleCounts'] = {name: len(q) for name, q in data['queues'].items()}
            else:
                try:
                    limits = get_limits()
                    if key.startswith('overrides:'):
                        data = json.loads(read_value(conn, 'import:'+period_id))
                        grades = build_grades(period, data, state, limits)
                        eligible = {row['id'] + ':' + col for row in grades['rows']
                                    for col, cell in zip(grades['columns'], row['cells']) if cell.get('eligible')}
                        if not changes.keys() <= eligible:
                            return jsonify(error='该项已有可计分数据或尚未检查完，请重新载入成绩'), 409
                except ValueError as error:
                    return jsonify(error=str(error)), 400
            changed = False
            for field, change in changes.items():
                if not isinstance(change, dict) or not {'before', 'after'} <= change.keys():
                    return jsonify(error='缺少修改前后的值'), 400
                previous, updated = change['before'], change['after']
                if not valid_edit(key, field, updated, period, limits):
                    return jsonify(error='请检查评分、判定或补录原因'), 400
                if saved.get(field) == updated:
                    continue
                if saved.get(field) != previous:
                    label = f'第 {int(field)+1} 条' if key.startswith('decisions:') else '同一项'
                    return jsonify(error=f'其他窗口已修改{label}，请核对后继续保存',
                                   field=field, saved=saved.get(field)), 409
                if key.startswith('decisions:') and 'draft' in updated:
                    if confirmed_part(updated) != confirmed_part(previous or {}):
                        return jsonify(error='草稿必须保留上次确认的判定和备注'), 400
                changed = True
                saved[field] = updated
            if changed:
                put_value(conn, key, saved)
                period['revision'] = revision + 1
                put_value(conn, 'demo-periods', periods)
        return jsonify(revision=period.get('revision', 0), stale=body.get('revision') != revision)

    @app.post('/api/periods/<period_id>/finalize')
    def finalize_period(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(error='请刷新后再定稿'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            periods = overview(conn)
            period = find_period(periods, period_id)
            if not period or period.get('deleted'):
                return jsonify(error='未找到可定稿的周期'), 404
            if period['status'] == '已完成':
                return jsonify(period=period)
            if period.get('revision', 0) != body.get('revision'):
                return jsonify(error='其他窗口已更新成绩，请刷新复核后再定稿'), 409
            data = json.loads(read_value(conn, 'import:'+period_id))
            state = period_state(conn, period)
            try:
                limits = get_limits()
                if limits != body.get('limits'):
                    return jsonify(error='评分配置已变更，请刷新复核后再定稿'), 409
                grades = build_grades(period, data, state, limits)
            except (ValueError, OSError) as error:
                return jsonify(error=str(error)), 400
            if not grades['complete']:
                return jsonify(error='还有待检查或待补录项目，请核对成绩表'), 409
            at = timestamp()
            data['final'] = dict(at=at, limits=limits, grades=grades)
            period.update(status='已完成', finalizedAt=at)
            put_value(conn, 'import:'+period_id, data)
            put_value(conn, 'demo-periods', periods)
        return jsonify(period=period)


def confirmed_part(record):
    return {key: value for key, value in record.items() if key != 'draft'}


def valid_decision(record, allowed):
    if not isinstance(record, dict) or not record.keys() <= {'status', 'comment', 'draft'}:
        return False
    if not isinstance(record.get('comment', ''), str):
        return False
    # A pre-existing comment without a decision remains unconfirmed.
    if 'status' in record and record['status'] not in allowed:
        return False
    if 'draft' not in record:
        return True
    draft = record['draft']
    return (isinstance(draft, dict) and draft.keys() <= {'status', 'comment'}
            and draft.get('status') in allowed and isinstance(draft.get('comment', ''), str))


def valid_edit(key, field, updated, period, limits):
    if key.startswith('decisions:'):
        allowed = ('合格', '不合格', '无法判断') if key.endswith(':反馈质量') else ('正常', '错误', '无法判断')
        count = period['sampleCounts'].get(key.rsplit(':', 1)[1], 0)
        return (field.isdecimal() and len(field) <= len(str(count)) and str(int(field)) == field
                and int(field) < count and valid_decision(updated, allowed))
    if field == 'note' and key.startswith('scores-'):
        return isinstance(updated, str)
    people = {person[0] for person in period['agents']}
    if key.startswith('overrides:'):
        owner, _, column = field.rpartition(':')
        if (owner not in people or column not in ('反馈速度', *REVIEWS) or
                not isinstance(updated, dict) or not isinstance(updated.get('reason'), str)
                or not updated['reason'].strip()):
            return False
        value = updated.get('score')
    else:
        owner, _, suffix = field.rpartition('-')
        module = key[len('scores-' + period['id']):]
        if owner not in people or suffix not in ('score', 'quality'):
            return False
        if suffix == 'quality' and module != '竞品报告':
            return False
        if updated == '':
            return True
        column = module
        if module == '竞品报告':
            column = '竞品质量' if suffix == 'quality' else '竞品完成度'
        value = updated
    return parse_score(value, limits[column]) is not None
