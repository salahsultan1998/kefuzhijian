"""Supervisor-owned periods. Only explicit, versioned changes may edit an import."""
import hashlib
import json
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from flask import jsonify, request, send_file, session

from .agent_reports import agent_archive
from .grade_report import grade_pdf
from .grading import (MANUAL_FIELDS, REVIEWS, build_grades, maximum, parse_score,
                      review_statuses, unassigned_count, validate_limits)
from .import_records import import_records
from .period_records import MissingSource, PeriodRecords, edit_target


LIMITS = Path(__file__).resolve().parents[1] / 'config' / 'scoring.json'


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def get_limits():
    try:
        return validate_limits(json.loads(LIMITS.read_text(encoding='utf-8')))
    except (OSError, ValueError) as error:
        raise ValueError(f'config/scoring.json 配置错误：{error}') from error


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
    records = PeriodRecords(conn, session['user_id'])
    matches = related(records.periods, result['start'], result['end'], result['digest'])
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
        records = PeriodRecords(conn, session['user_id'])
        if records.find(key):
            return jsonify(id=key)
        row = conn.execute('SELECT value FROM pending_import WHERE user_id=? AND token=? AND expires>?',
                           (session['user_id'], key, time.time())).fetchone()
        if not row:
            return jsonify(error='核对已过期，请重新核对文件'), 410
        data = json.loads(row[0])
        start, end = data['start'], data['end']
        digest = data.pop('digest')
        matches = related(records.periods, start, end, digest)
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
        records.periods.insert(0, period)
        records.save_index()
        records.save_source(period, data)
        conn.execute('DELETE FROM pending_import WHERE user_id=? AND token=?', (session['user_id'], key))
    return jsonify(id=key)


def install_period_routes(app, db):
    @app.errorhandler(MissingSource)
    def missing_source(error):
        return jsonify(error=str(error)), 409

    @app.post('/api/import')
    def import_period():
        if request.is_json:
            body = request.get_json(silent=True)
            if not isinstance(body, dict):
                return jsonify(error='请重新核对文件'), 400
            return commit_import(db(), body)
        return preview_import(db())

    @app.get('/api/periods/<period_id>')
    @app.get('/api/periods/<period_id>/grades', defaults={'grades_only': True})
    @app.post('/api/periods/<period_id>/grades.pdf', defaults={'download': 'grades'})
    @app.post('/api/periods/<period_id>/reports.zip', defaults={'download': 'reports'})
    def open_period(period_id, grades_only=False, download=False):
        with db() as conn:
            conn.execute('BEGIN')
            records = PeriodRecords(conn, session['user_id'])
            period = records.find(period_id)
            if not period or period.get('deleted'):
                return jsonify(error='周期不存在或已移入归档'), 404
            snapshot = records.snapshot(period)
            if not grades_only and not download:
                progress = records.review_progress(period_id)
        data = snapshot.source
        period['unassigned'] = unassigned_count(period, data)
        try:
            if data.get('final'):
                limits, grades = data['final']['limits'], data['final']['grades']
            else:
                limits = get_limits()
                grades = build_grades(period, data, snapshot.grade_inputs(), limits, preview=True)
            if download:
                body = request.get_json(silent=True)
                if period['unassigned']:
                    return jsonify(error='样本归属待核对，暂不能导出报告'), 409
                if (not isinstance(body, dict) or body.get('revision') != period.get('revision', 0)
                        or body.get('status') != period['status'] or body.get('limits') != limits):
                    return jsonify(error='周期或评分配置已更新，请重新载入成绩'), 409
                label = '定稿' if data.get('final') else '草稿'
                if download == 'reports':
                    archive = agent_archive(period, snapshot, grades, limits, body.get('scope'))
                    scope = '仅错误' if body['scope'] == 'errors' else '全部已确认'
                    filename = f"客服个人报告_{period['start'][:7]}_v{period['version']}_{label}_{scope}.zip"
                    return send_file(archive, mimetype='application/zip', as_attachment=True, download_name=filename)
                filename = f"客服绩效汇总_{period['start'][:7]}_v{period['version']}_{label}.pdf"
                return send_file(grade_pdf(period, grades, limits), mimetype='application/pdf',
                                 as_attachment=True, download_name=filename)
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if grades_only:
            return jsonify(grades=grades, limits=limits, status=period['status'],
                           revision=period.get('revision', 0))
        return jsonify(period=period, state=snapshot.state, limits=limits, grades=grades, progress=progress)

    @app.post('/api/periods/<period_id>/review-position')
    def save_position(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get('module') not in REVIEWS:
            return jsonify(error='无效的审核模块'), 400
        module = body['module']
        position = body.get('position')
        if not valid_position(position, module):
            return jsonify(error='无效的审核位置'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            records = PeriodRecords(conn, session['user_id'])
            period = records.find(period_id)
            if not period or period.get('deleted'):
                return jsonify(error='周期不存在或已移入归档'), 404
            if period['status'] != '进行中':
                return jsonify(error='该周期已定稿'), 409
            records.save_position(period_id, module, position)
        return jsonify(ok=True)

    @app.get('/api/periods/<period_id>/revision')
    def check_revision(period_id):
        period = PeriodRecords(db(), session['user_id']).find(period_id)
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
            records = PeriodRecords(conn, session['user_id'])
            period = records.find(period_id)
            if not period:
                return jsonify(error='周期不存在'), 404
            period['deleted'] = body['archived']
            records.save_index()
        return jsonify(periods=records.imported())

    @app.post('/api/periods/<period_id>/delete')
    def delete_period(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or body.get('confirm') is not True:
            return jsonify(error='请确认永久删除此周期'), 400
        try:
            with db() as conn:
                conn.execute('BEGIN IMMEDIATE')
                records = PeriodRecords(conn, session['user_id'])
                period = records.find(period_id)
                if not period:
                    return jsonify(error='周期不存在或已删除'), 404
                if (body.get('revision') != period.get('revision', 0)
                        or body.get('status') != period['status']
                        or body.get('archived') is not bool(period.get('deleted'))):
                    return jsonify(error='周期已更新，请刷新列表后重新确认删除'), 409
                if period['status'] == '已完成' and body.get('confirmFinal') is not True:
                    return jsonify(error='请确认同时删除已定稿成绩'), 400
                records.delete_period(period)
        except sqlite3.Error:
            app.logger.exception('Failed to delete period')
            return jsonify(error='数据库写入失败，未删除周期，请稍后重试'), 503
        return jsonify(periods=records.imported())

    @app.post('/api/periods/<period_id>/edits')
    def edit_period(period_id):
        body = request.get_json(silent=True)
        target = edit_target(period_id, body.get('key')) if isinstance(body, dict) else None
        if not target:
            return jsonify(error='无效的考核模块'), 400
        changes = body.get('changes')
        if not isinstance(changes, dict) or not changes:
            return jsonify(error='缺少要保存的条目'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            records = PeriodRecords(conn, session['user_id'])
            period = records.find(period_id)
            if not period or period.get('deleted') or period['status'] != '进行中':
                return jsonify(error='该周期已归档或定稿，请刷新查看'), 409
            saved = records.read_edit(period, target)
            revision = period.get('revision', 0)
            limits = None
            if target.kind == 'review':
                if 'sampleCounts' not in period:
                    data = records.snapshot(period).source
                    period['sampleCounts'] = {name: len(q) for name, q in data['queues'].items()}
            else:
                try:
                    limits = get_limits()
                    if target.kind == 'override':
                        snapshot = records.snapshot(period)
                        grades = build_grades(period, snapshot.source, snapshot.grade_inputs(), limits)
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
                if not valid_edit(target, field, updated, period, limits, saved.get(field)):
                    return jsonify(error='请检查评分、判定或补录原因'), 400
                if saved.get(field) == updated:
                    continue
                if saved.get(field) != previous:
                    label = f'第 {int(field)+1} 条' if target.kind == 'review' else '同一项'
                    return jsonify(error=f'其他窗口已修改{label}，请核对后继续保存',
                                   field=field, saved=saved.get(field)), 409
                if target.kind == 'review' and 'draft' in updated:
                    if confirmed_part(updated) != confirmed_part(previous or {}):
                        return jsonify(error='草稿必须保留上次确认的判定和备注'), 400
                changed = True
                saved[field] = updated
            if changed:
                if target.kind == 'review':
                    period.setdefault('reviewSaved', {})[target.module] = timestamp()
                records.save_edit(period, target, saved)
        return jsonify(revision=period.get('revision', 0), stale=body.get('revision') != revision,
                       savedAt=period.get('reviewSaved', {}).get(target.module))

    @app.post('/api/periods/<period_id>/finalize')
    def finalize_period(period_id):
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            return jsonify(error='请刷新后再定稿'), 400
        with db() as conn:
            conn.execute('BEGIN IMMEDIATE')
            records = PeriodRecords(conn, session['user_id'])
            period = records.find(period_id)
            if not period or period.get('deleted'):
                return jsonify(error='未找到可定稿的周期'), 404
            if period['status'] == '已完成':
                return jsonify(period=period)
            if period.get('revision', 0) != body.get('revision'):
                return jsonify(error='其他窗口已更新成绩，请刷新复核后再定稿'), 409
            snapshot = records.snapshot(period)
            data = snapshot.source
            try:
                limits = get_limits()
                if limits != body.get('limits'):
                    return jsonify(error='评分配置已变更，请刷新复核后再定稿'), 409
                grades = build_grades(period, data, snapshot.grade_inputs(), limits)
            except (ValueError, OSError) as error:
                return jsonify(error=str(error)), 400
            if not grades['complete']:
                return jsonify(error='还有待检查或待补录项目，请核对成绩表'), 409
            at = timestamp()
            data['final'] = dict(at=at, limits=limits, grades=grades)
            period.update(status='已完成', finalizedAt=at)
            records.save_source(period, data)
            records.save_index()
        return jsonify(period=period)


def valid_position(pos, module):
    if not isinstance(pos, dict) or not pos.keys() <= {'page', 'size', 'filter', 'result', 'anchor', 'last'}:
        return False
    if 'result' in pos and (module == '反馈质量' or pos['result'] not in ('通过', '未通过', '删除', '无操作', '其他')):
        return False
    if type(pos.get('size')) is not int or pos['size'] not in (10, 20, 50, 100):
        return False
    if pos.get('filter') not in ('全部', '待检查', *review_statuses(module)):
        return False
    return 'page' in pos and all(type(pos[k]) is int and 0 <= pos[k] < 2**31
                                 for k in ('page', 'anchor', 'last') if k in pos)


def confirmed_part(record):
    return {key: value for key, value in record.items() if key != 'draft'}


def valid_decision(record, allowed, saved):
    if not isinstance(record, dict) or not record.keys() <= {'status', 'comment', 'draft'}:
        return False
    if not isinstance(record.get('comment', ''), str):
        return False
    # A pre-existing comment without a decision remains unconfirmed.
    if 'status' in record and record['status'] not in allowed:
        # Only a regrade can retain an old excluded decision underneath its draft.
        if not (record['status'] == '无法判断' and saved and saved.get('status') == '无法判断'
                and 'draft' in record):
            return False
    if 'draft' not in record:
        return True
    draft = record['draft']
    return (isinstance(draft, dict) and draft.keys() <= {'status', 'comment'}
            and draft.get('status') in allowed and isinstance(draft.get('comment', ''), str))


def valid_edit(target, field, updated, period, limits, saved):
    if target.kind == 'review':
        allowed = review_statuses(target.module)
        count = period['sampleCounts'].get(target.module, 0)
        return (field.isdecimal() and len(field) <= len(str(count)) and str(int(field)) == field
                and int(field) < count and valid_decision(updated, allowed, saved))
    if field == 'note' and target.kind == 'manual':
        return isinstance(updated, str)
    people = {person[0] for person in period['agents']}
    if target.kind == 'override':
        owner, _, column = field.rpartition(':')
        if (owner not in people or column not in ('反馈速度', *REVIEWS) or
                not isinstance(updated, dict) or not isinstance(updated.get('reason'), str)
                or not updated['reason'].strip()):
            return False
        value = updated.get('score')
    else:
        owner, _, suffix = field.rpartition('-')
        if suffix == 'note':
            return owner in people and isinstance(updated, str)
        column = MANUAL_FIELDS.get((target.module, suffix))
        if owner not in people or column is None:
            return False
        if updated == '':
            return True
        value = updated
    return parse_score(value, maximum(limits, column)) is not None
