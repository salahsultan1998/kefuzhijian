"""Exercise public period routes against an isolated database and two browser sessions."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from app import create_app


class PeriodRoutes(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.app = create_app({'TESTING': True, 'SECRET_KEY': 'period-test',
                               'DATABASE': str(Path(tmp.name) / 'periods.sqlite')})
        with closing(sqlite3.connect(self.app.config['DATABASE'])) as conn, conn:
            conn.executemany("INSERT INTO users(username,password_hash) VALUES(?, '')", [('one',), ('two',)])
        self.client = self.session(1)
        self.limits = {
            '反馈速度': 10, '反馈质量': 30, '内容审核': 15, '封禁处理': 15,
            '竞品完成度': 5, '竞品质量': 10, '游戏体验': 10, '建议': 5, '临时任务': 5,
        }
        limits = patch('workbench.periods.get_limits', return_value=self.limits)
        limits.start()
        self.addCleanup(limits.stop)

    def session(self, user_id):
        client = self.app.test_client()
        with client.session_transaction() as session:
            session.update(user_id=user_id, csrf='test')
        client.environ_base['HTTP_X_CSRF_TOKEN'] = 'test'
        return client

    def preview(self, errors=(), names=None):
        data = {
            'start': '2026-11-01', 'end': '2026-11-30', 'names': names or {'a': '测试客服'},
            'stats': {'a': {'total': 2, 'valid': 2, 'late': 0, 'mean': 35}},
            'queues': {
                '反馈质量': [{'owner': 'a', 'text': '样本文本'}],
                '内容审核': [{'owner': 'a'}, {'owner': 'a'}],
                '封禁处理': [],
            },
            'preview': {
                'errors': list(errors),
                'sources': {'feedback': {'filename': 'f.csv'}, 'audit': {'filename': 'a.xlsx'}},
            },
        }
        with patch('workbench.periods.import_records', return_value=data):
            response = self.client.post('/api/import', data={
                'feedback_file': (BytesIO(b'csv'), 'f.csv'),
                'audit_file': (BytesIO(b'xlsx'), 'a.xlsx'),
            })
        self.assertEqual(response.status_code, 200, response.json)
        return response.json

    def commit(self, preview, new_version=False):
        return self.client.post('/api/import', json={'token': preview['token'], 'newVersion': new_version})

    def create(self):
        response = self.commit(self.preview())
        self.assertEqual(response.status_code, 200, response.json)
        return response.json['id']

    def details(self, period_id):
        response = self.client.get('/api/periods/' + period_id)
        self.assertEqual(response.status_code, 200, response.json)
        return response.json

    def grade_snapshot(self, period_id):
        details = self.details(period_id)
        response = self.client.get(f'/api/periods/{period_id}/grades')
        self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(response.json, {
            'grades': details['grades'], 'limits': details['limits'],
            'revision': details['period'].get('revision', 0), 'status': details['period']['status'],
        })
        self.assertNotIn('样本文本', str(response.json))
        return response.json['grades']

    def listing(self):
        state = self.client.get('/api/state').json
        self.assertFalse(set(state) - {'demo-periods'})
        self.assertNotIn('样本文本', str(state))
        return json.loads(state.get('demo-periods', '[]'))

    def edit(self, period_id, key, after, revision=0, client=None, before=None):
        changes = {field: {'before': (before or {}).get(field), 'after': value}
                   for field, value in after.items()}
        return (client or self.client).post('/api/periods/' + period_id + '/edits',
                                            json={'key': key, 'changes': changes, 'revision': revision})

    def test_preview_blocks_invalid_sources_and_commit_is_idempotent(self):
        rejected = self.preview(['所有处理时间均在周期外'])
        self.assertTrue(rejected['preview']['errors'])
        self.assertNotIn('token', rejected)
        self.assertEqual(self.client.post('/api/import', json={}).status_code, 400)
        first = self.preview()
        with_other_window = self.preview()
        self.assertEqual(self.listing(), [])
        saved = self.commit(first)
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(self.commit(first).json['id'], saved.json['id'])
        self.assertEqual(self.commit(with_other_window, True).status_code, 409)
        self.assertEqual(len(self.listing()), 1)
        repeat = self.preview()
        self.assertTrue(repeat['matches'][0]['sameFiles'])
        self.assertEqual(self.commit(repeat).status_code, 409)
        second_id = self.commit(repeat, True).json['id']
        self.assertNotEqual(second_id, saved.json['id'])
        self.assertEqual([p['version'] for p in self.listing()], [2, 1])
        self.assertEqual(self.details(second_id)['period']['files'], ['f.csv', 'a.xlsx'])

    def test_isolation_archive_restore_and_lightweight_list(self):
        other = self.session(2)
        preview = self.preview()
        self.assertEqual(other.post('/api/import', json={'token': preview['token']}).status_code, 410)
        key = self.commit(preview).json['id']
        route = '/api/periods/' + key
        self.assertEqual(other.get(route).status_code, 404)
        self.assertEqual(other.get(route + '/grades').status_code, 404)
        self.assertEqual(other.post(route + '/archive', json={'archived': True}).status_code, 404)
        self.assertNotIn(key, str(other.get('/api/state').json))
        scores = f'scores-{key}建议'
        self.assertEqual(self.edit(key, scores, {'a-score': '3'}, client=other).status_code, 409)
        self.assertEqual(self.edit(key, scores, {'a-score': '0'}).status_code, 200)
        self.assertEqual(self.client.post(route + '/archive', json={'archived': True}).status_code, 200)
        self.assertTrue(self.listing()[0]['deleted'])
        self.assertEqual(self.client.get(route).status_code, 404)
        self.assertEqual(self.client.get(route + '/grades').status_code, 404)
        self.assertEqual(self.edit(key, scores, {'a-score': '2'}).status_code, 409)
        self.assertEqual(self.client.post(route + '/archive', json={'archived': False}).status_code, 200)
        self.assertFalse(self.listing()[0]['deleted'])
        self.assertEqual(json.loads(self.details(key)['state'][scores]), {'a-score': '0'})

    def test_delete_checks_owner_and_revision_and_only_removes_this_version(self):
        key = self.create()
        sibling = self.commit(self.preview(), True).json['id']
        kept = self.details(sibling)
        url = '/api/periods/' + key
        route = url + '/delete'
        body = dict(confirm=True, status='进行中', archived=False, revision=0)
        self.assertEqual(self.client.post(route, json={}).status_code, 400)
        self.assertEqual(self.session(2).post(route, json=body).status_code, 404)
        for name, fields in {
            f'decisions:{key}:内容审核': {'0': {'draft': {'status': '错误'}}},
            f'scores-{key}建议': {'a-score': 3, 'a-note': '备注'},
            'overrides:' + key: {'a:封禁处理': {'score': 12, 'reason': '已复核'}},
        }.items():
            self.assertEqual(self.edit(key, name, fields).status_code, 200)
        position = dict(module='内容审核', position=dict(page=0, size=10, filter='全部'))
        self.assertEqual(self.client.post(url + '/review-position', json=position).status_code, 200)
        self.assertEqual(self.client.post(route, json=body).status_code, 409)
        body['revision'] = self.details(key)['period']['revision']
        self.client.post(url + '/archive', json={'archived': True})
        self.assertEqual(self.client.post(route, json=body).status_code, 409)
        body['archived'] = True
        response = self.client.post(route, json=body)
        self.assertEqual([p['id'] for p in response.json['periods']], [sibling])
        self.assertEqual(self.client.post(route, json=body).status_code, 404)
        self.assertEqual(self.client.get(url).status_code, 404)
        self.assertEqual(self.details(sibling), kept)
        with closing(sqlite3.connect(self.app.config['DATABASE'])) as conn:
            self.assertFalse(conn.execute('SELECT key FROM state WHERE instr(key, ?)', (key,)).fetchall())

    def test_delete_rolls_back_if_saving_the_index_fails(self):
        key = self.create()
        self.edit(key, f'scores-{key}建议', {'a-score': 4})
        before = self.details(key)
        with closing(sqlite3.connect(self.app.config['DATABASE'])) as conn, conn:
            conn.execute("""CREATE TRIGGER reject_index BEFORE INSERT ON state
                            WHEN NEW.key='demo-periods' BEGIN SELECT RAISE(ABORT, 'test'); END""")
        body = dict(confirm=True, status='进行中', archived=False, revision=1)
        with self.assertLogs(self.app.logger, level='ERROR'):
            response = self.client.post('/api/periods/' + key + '/delete', json=body)
        self.assertEqual(response.status_code, 503)
        self.assertIn('未删除', response.json['error'])
        self.assertEqual(self.details(key), before)

    def test_grade_pdf_rejects_stale_or_inaccessible_periods(self):
        key = self.create()
        url = '/api/periods/' + key
        route = url + '/grades.pdf'
        body = dict(status='进行中', revision=0, limits=self.limits)
        self.assertEqual(self.session(2).post(route, json=body).status_code, 404)
        self.assertEqual(self.client.post(route, json={**body, 'limits': {}}).status_code, 409)
        self.assertEqual(self.client.post(route, json={**body, 'revision': 5}).status_code, 409)
        with patch('workbench.periods.grade_pdf', return_value=BytesIO(b'%PDF-test')) as render:
            result = self.client.post(route, json=body)
            self.assertEqual(result.mimetype, 'application/pdf')
            self.assertEqual(result.data, b'%PDF-test')
            self.assertEqual(render.call_args.args[1], self.grade_snapshot(key))
        self.client.post(url + '/archive', json={'archived': True})
        self.assertEqual(self.client.post(route, json=body).status_code, 404)

    def test_agent_reports_reject_stale_wrong_owner_and_archived_requests(self):
        key = self.create()
        url = f'/api/periods/{key}'
        route = url + '/reports.zip'
        body = dict(scope='errors', status='进行中', revision=0, limits=self.limits)
        self.assertEqual(self.session(2).post(route, json=body).status_code, 404)
        self.assertEqual(self.client.post(route, json={**body, 'scope': 'raw'}).status_code, 400)
        self.assertEqual(self.client.post(route, json={**body, 'limits': {}}).status_code, 409)
        self.assertEqual(self.edit(key, f'scores-{key}建议', {'a-note': '仅本人可见'}).status_code, 200)
        self.assertEqual(self.client.post(route, json=body).status_code, 409)
        body['revision'] = 1
        with patch('workbench.periods.agent_archive', return_value=BytesIO(b'PK-test')) as render:
            result = self.client.post(route, json=body)
            self.assertEqual(result.mimetype, 'application/zip')
            self.assertEqual(render.call_args.args[2:], (self.grade_snapshot(key), self.limits, 'errors'))
        self.client.post(url + '/archive', json={'archived': True})
        self.assertEqual(self.client.post(route, json=body).status_code, 404)

    def test_review_position_resumes_across_sessions_without_changing_grades(self):
        key = self.create()
        url = f'/api/periods/{key}'
        route = url + '/review-position'
        reviews = f'decisions:{key}:内容审核'
        draft = {'1': {'draft': {'status': '错误', 'comment': '待复核'}}}
        edit = self.edit(key, reviews, draft).json
        self.assertTrue(edit['savedAt'])
        grades = self.grade_snapshot(key)
        positions = {
            '反馈质量': {'page': 0, 'size': 50, 'filter': '全部'},
            '内容审核': {'page': 0, 'size': 20, 'filter': '待检查', 'result': '未通过', 'anchor': 1, 'last': 1},
            '封禁处理': {'page': 0, 'size': 10, 'filter': '正常', 'result': '删除'},
        }
        for module, pos in positions.items():
            body = {'module': module, 'position': pos}
            self.assertEqual(self.client.post(route, json=body).status_code, 200)
        self.assertEqual(self.session(2).post(route, json=body).status_code, 404)
        self.assertEqual(self.client.put('/api/state/review-position:' + key, json={'value': '{}'}).status_code, 409)
        for change in [{'filter': '无法判断'}, {'result': '错误'}, {'size': 0}, {'page': -1}, {'last': True}]:
            invalid = {'module': '内容审核', 'position': {**positions['内容审核'], **change}}
            self.assertEqual(self.client.post(route, json=invalid).status_code, 400)
        invalid = {'module': '反馈质量', 'position': {**positions['反馈质量'], 'result': '通过'}}
        self.assertEqual(self.client.post(route, json=invalid).status_code, 400)
        resumed = self.session(1).get(url).json
        self.assertEqual(resumed['progress'], {'lastModule': '封禁处理', 'positions': positions})
        self.assertEqual(resumed['period']['reviewSaved'], {'内容审核': edit['savedAt']})
        self.assertEqual(resumed['period']['revision'], edit['revision'])
        self.assertEqual(json.loads(resumed['state'][reviews]), draft)
        self.assertEqual(self.grade_snapshot(key), grades)
        self.assertNotIn('positions', self.listing()[0])
        self.client.post(url + '/archive', json={'archived': True})
        self.assertEqual(self.client.post(route, json=body).status_code, 404)

    def test_two_windows_merge_distinct_rows_but_refuse_stale_edits(self):
        key = self.create()
        second = self.session(1)
        reviews = f'decisions:{key}:内容审核'
        normal, error = {'status': '正常'}, {'status': '错误'}
        first = self.edit(key, reviews, {'0': normal})
        self.assertEqual(first.status_code, 200)
        merged = self.edit(key, reviews, {'1': error}, client=second)
        self.assertTrue(merged.json['stale'])
        self.assertEqual(merged.json['revision'], 2)
        retry = self.edit(key, reviews, {'1': error}, client=second)
        self.assertEqual(retry.json['revision'], 2)
        conflict = self.edit(key, reviews, {'0': error}, client=second)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual((conflict.json['field'], conflict.json['saved']), ('0', normal))
        self.assertEqual(self.edit(key, reviews, {'0': error}, before={'0': normal}, revision=2).status_code, 200)
        self.assertEqual(self.edit(key, reviews, {'0': normal}).status_code, 409)
        self.assertEqual(json.loads(self.details(key)['state'][reviews]), {'0': error, '1': error})
        self.assertEqual(len(self.listing()), 1)

    def test_rejects_phantom_reviews_and_ineligible_overrides(self):
        key = self.create()
        reviews = f'decisions:{key}:反馈质量'
        for field in ('1', '-1', '00', 'unknown'):
            self.assertEqual(self.edit(key, reviews, {field: {'status': '合格'}}).status_code, 400)
        self.assertNotIn(reviews, self.details(key)['state'])
        for column in ('反馈速度', '反馈质量', '内容审核'):
            item = {'a:' + column: {'score': 3, 'reason': '测试'}}
            self.assertEqual(self.edit(key, 'overrides:' + key, item).status_code, 409)
        self.assertNotIn('overrides:' + key, self.details(key)['state'])
        for value in [{'status': '无法判断'}, {'draft': {'status': '无法判断'}}]:
            self.assertEqual(self.edit(key, reviews, {'0': value}).status_code, 400)
        # Only pre-existing versions can contain an excluded decision.
        with closing(sqlite3.connect(self.app.config['DATABASE'])) as conn, conn:
            conn.execute('INSERT INTO state VALUES (1,?,?)',
                         (reviews, json.dumps({'0': {'status': '无法判断'}})))
        item = {'a:反馈质量': {'score': 0, 'reason': '原始内容无法读取'}}
        self.assertEqual(self.edit(key, 'overrides:' + key, item, revision=1).status_code, 200)

    def test_drafts_preserve_original_decision_and_support_undo(self):
        key = self.create()
        reviews = f'decisions:{key}:内容审核'
        original = {'0': {'status': '正常', 'comment': '已复核'}, '1': {'comment': '旧备注'}}
        self.assertEqual(self.edit(key, reviews, original).status_code, 200)
        draft = {'status': '错误', 'comment': '待复核'}
        for invalid in [{'draft': draft}, {'status': '错误', 'comment': '已复核', 'draft': draft},
                        {'status': '正常', 'comment': '改写原备注', 'draft': draft}]:
            self.assertEqual(self.edit(key, reviews, {'0': invalid}, before=original).status_code, 400)
        staged = {index: dict(row, draft=draft) for index, row in original.items()}
        self.assertEqual(self.edit(key, reviews, staged, before=original).status_code, 200)
        self.assertEqual(json.loads(self.details(key)['state'][reviews]), staged)
        self.assertEqual(self.edit(key, reviews, original, before=staged).status_code, 200)
        self.assertEqual(json.loads(self.details(key)['state'][reviews]), original)
        feedback = f'decisions:{key}:反馈质量'
        new = {'0': {'draft': {'status': '合格'}}}
        self.assertEqual(self.edit(key, feedback, new).status_code, 200)
        self.assertEqual(self.edit(key, feedback, {'0': {}}, before=new).status_code, 200)
        self.assertEqual(json.loads(self.details(key)['state'][feedback]), {'0': {}})

    def test_invalid_drafts_and_page_outside_queue_do_not_write_any_rows(self):
        key = self.create()
        reviews = f'decisions:{key}:内容审核'
        valid = {'draft': {'status': '正常'}}
        for malformed in [None, {}, '错误', {'status': '合格'}, {'status': '正常', 'comment': 123},
                          {'status': '正常', 'draft': {'status': '错误'}}]:
            response = self.edit(key, reviews, {'0': valid, '1': {'draft': malformed}})
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.edit(key, reviews, {'0': valid, '2': valid}).status_code, 400)
        feedback = f'decisions:{key}:反馈质量'
        self.assertEqual(self.edit(key, feedback, {'0': valid}).status_code, 400)
        self.assertEqual(self.details(key)['period']['revision'], 0)
        self.assertNotIn(reviews, self.details(key)['state'])

    def test_page_confirmation_is_atomic_on_conflict_and_idempotent_on_retry(self):
        key = self.create()
        other = self.session(1)
        reviews = f'decisions:{key}:内容审核'
        confirmed = {'0': {'status': '正常'}, '1': {'status': '正常', 'comment': '图片已核对'}}
        staged = {i: {'draft': record} for i, record in confirmed.items()}
        missing = self.edit(key, reviews, confirmed, before=staged)
        self.assertEqual(missing.status_code, 409)
        self.assertIsNone(missing.json['saved'])
        self.assertEqual(self.edit(key, reviews, staged).status_code, 200)
        changed = {'1': {'draft': {'status': '错误'}}}
        self.assertEqual(self.edit(key, reviews, changed, before=staged, client=other).status_code, 200)
        conflict = self.edit(key, reviews, confirmed, before=staged)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json['field'], '1')
        latest = staged | changed
        self.assertEqual(json.loads(self.details(key)['state'][reviews]), latest)
        confirmed['1'] = changed['1']['draft']
        for _ in range(2):
            response = self.edit(key, reviews, confirmed, before=latest, revision=2)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json['revision'], 3)
        self.assertEqual(json.loads(self.details(key)['state'][reviews]), confirmed)

    def test_old_versions_are_distinct_and_incomplete_rosters_are_flagged(self):
        key = self.create()
        period = self.listing()[0]
        for field in ('version', 'created', 'sampleCounts'):
            period.pop(field)
        archived = dict(period, id='older', deleted=True)
        data = json.loads(self.details(key)['state']['import:' + key])
        data['queues']['内容审核'][0]['owner'] = 'unmapped'
        with closing(sqlite3.connect(self.app.config['DATABASE'])) as conn, conn:
            conn.executemany('UPDATE state SET value=? WHERE user_id=1 AND key=?', [
                (json.dumps([period, archived, {'id': 'demo'}]), 'demo-periods'),
                (json.dumps(data), 'import:' + key),
            ])
        self.assertEqual([p['version'] for p in self.listing()], [2, 1])
        self.assertEqual(self.details(key)['period']['unassigned'], 1)
        grades = self.grade_snapshot(key)
        self.assertFalse(grades['complete'])
        self.assertEqual(grades['rows'][0]['cells'][0]['score'], 10)
        route = '/api/periods/' + key + '/finalize'
        result = self.client.post(route, json={'revision': 0, 'limits': self.limits})
        self.assertEqual(result.status_code, 400)
        self.assertIn('客服名单', result.json['error'])
        self.assertEqual(self.client.post('/api/periods/' + key + '/grades.pdf',
                                          json={'revision': 0, 'limits': self.limits, 'status': '进行中'}).status_code, 409)
        self.assertEqual(self.edit(key, f'decisions:{key}:反馈质量', {'0': {'status': '合格'}}).status_code, 200)
        self.assertEqual(self.details(key)['period']['sampleCounts']['反馈质量'], 1)

    def test_draft_revision_tracks_scores_and_configuration(self):
        key = self.create()
        url = '/api/periods/' + key + '/revision'
        self.assertEqual(self.client.get(url).json['revision'], 0)
        self.assertEqual(self.details(key)['limits'], self.limits)
        manual = f'scores-{key}竞品报告'
        self.assertEqual(self.edit(key, manual, {'a-score': '1.234'}).status_code, 400)
        self.assertEqual(self.edit(key, manual, {'a-score': '1.23'}).status_code, 200)
        self.assertEqual(self.edit(key, manual, {'a-quality': '0'}, revision=1).status_code, 200)
        self.limits['建议'] = 8
        response = self.client.get(url).json
        self.assertEqual(response['revision'], 2)
        self.assertEqual(response['limits']['建议'], 8)
        self.assertNotIn('state', response)
        self.assertEqual(self.session(2).get(url).status_code, 404)
        grades = self.grade_snapshot(key)
        self.assertEqual(grades['maximum'], sum(self.limits.values()))
        cells = dict(zip(grades['columns'], grades['rows'][0]['cells']))
        self.assertEqual(cells['竞品完成度']['score'], 1.23)
        self.assertEqual(cells['竞品质量']['score'], 0)

    def test_manual_notes_follow_agent_and_module_without_affecting_grades(self):
        key = self.commit(self.preview(names={'a': '甲', 'a-2': '乙'})).json['id']
        before = self.grade_snapshot(key)
        second = self.session(1)
        for module in ('竞品报告', '游戏体验', '建议', '临时任务'):
            manual = f'scores-{key}{module}'
            self.assertEqual(self.edit(key, manual, {'a-note': module}).status_code, 200)
            other = {'a-2-note': 'ملاحظة'}
            self.assertEqual(self.edit(key, manual, other, client=second).status_code, 200)
            self.assertEqual(self.edit(key, manual, {'a-note': '冲突'}, client=second).status_code, 409)
            self.assertEqual(json.loads(self.details(key)['state'][manual]), {'a-note': module, **other})
        self.assertEqual(self.grade_snapshot(key), before)
        self.assertEqual(self.edit(key, manual, {'a-note': ''}, before={'a-note': '临时任务'}).status_code, 200)
        for invalid in [{'missing-note': '备注'}, {'a-note': 1}]:
            self.assertEqual(self.edit(key, manual, {'a-score': 5, **invalid}).status_code, 400)
        self.assertEqual(json.loads(self.details(key)['state'][manual]), {'a-note': '', **other})

    def test_manual_bounds_and_override_reason_are_atomic(self):
        key = self.create()
        manual = f'scores-{key}竞品报告'
        self.assertEqual(self.edit(key, manual, {'a-score': 5, 'a-quality': 11}).status_code, 400)
        self.assertNotIn(manual, self.details(key)['state'])
        self.assertEqual(self.edit(key, manual, {'a-score': 0, 'a-quality': 10}).status_code, 200)
        overrides = 'overrides:' + key
        for item in ({'score': 0}, {'score': 0, 'reason': '  '}, {'score': 16, 'reason': '超出范围'}):
            self.assertEqual(self.edit(key, overrides, {'a:封禁处理': item}).status_code, 400)
        self.assertNotIn(overrides, self.details(key)['state'])
        item = {'score': 0, 'reason': '主管已复核'}
        self.assertEqual(self.edit(key, overrides, {'a:封禁处理': item}).status_code, 200)
        self.assertEqual(json.loads(self.details(key)['state'][overrides])['a:封禁处理'], item)
        cell = self.grade_snapshot(key)['rows'][0]['cells'][3]
        self.assertEqual((cell['score'], cell['reason']), (0, '主管已复核'))

    def test_finalize_requires_complete_current_data_then_locks_results(self):
        rule = {'满分': 10, '满分时长': 30, '扣分间隔': 10, '每次扣分': 1, '最低分': 0}
        self.limits['反馈速度'] = rule
        key = self.create()
        route = '/api/periods/' + key + '/finalize'
        finalize = {'limits': self.limits.copy(), 'revision': 0}
        self.assertEqual(self.client.post(route, json=finalize).status_code, 409)
        updates = {
            f'decisions:{key}:反馈质量': {'0': {'status': '合格'}},
            f'decisions:{key}:内容审核': {'0': {'status': '正常'}, '1': {'status': '正常'}},
            f'scores-{key}竞品报告': {'a-score': 5, 'a-quality': 10},
            f'scores-{key}游戏体验': {'a-score': 10},
            f'scores-{key}临时任务': {'a-score': 5},
            f'scores-{key}建议': {'a-score': 5, 'a-note': '可执行'},
            'overrides:' + key: {'a:封禁处理': {'score': 12, 'reason': '无样本，主管复核'}},
        }
        for revision, (name, fields) in enumerate(updates.items()):
            response = self.edit(key, name, fields, revision=revision)
            self.assertEqual(response.status_code, 200, response.json)
        self.assertEqual(self.client.post(route, json=finalize).status_code, 409)
        feedback = f'decisions:{key}:反馈质量'
        staged = {'0': {'status': '合格', 'draft': {'status': '不合格'}}}
        self.assertEqual(self.edit(key, feedback, staged, before=updates[feedback]).status_code, 200)
        pending = self.grade_snapshot(key)
        self.assertFalse(pending['complete'])
        self.assertIsNone(pending['rows'][0]['total'])
        self.assertEqual(pending['rows'][0]['cells'][1], {'score': None, 'note': '0/1 已查'})
        finalize['revision'] = self.details(key)['period']['revision']
        self.assertEqual(self.client.post(route, json=finalize).status_code, 409)
        self.assertEqual(self.edit(key, feedback, updates[feedback], before=staged).status_code, 200)
        finalize['revision'] = self.details(key)['period']['revision']
        self.limits['反馈速度'] = {**rule, '满分时长': 40}
        self.assertEqual(self.client.post(route, json=finalize).status_code, 409)
        self.limits['反馈速度'] = rule
        preview = self.grade_snapshot(key)
        self.assertTrue(preview['complete'])
        locked = self.client.post(route, json=finalize)
        self.assertEqual(locked.status_code, 200, locked.json)
        self.assertEqual(locked.json['period']['status'], '已完成')
        saved = json.loads(self.details(key)['state']['import:' + key])['final']
        self.assertEqual(saved['grades'], preview)
        self.assertEqual(saved['at'], locked.json['period']['finalizedAt'])
        self.assertEqual(saved['grades']['rows'][0]['total'], 101.5)
        position = {'module': '内容审核', 'position': {'page': 0, 'size': 20, 'filter': '全部'}}
        self.assertEqual(self.client.post(f'/api/periods/{key}/review-position', json=position).status_code, 409)
        self.assertEqual(saved['grades']['rows'][0]['cells'][3]['reason'], '无样本，主管复核')
        self.limits['反馈速度'] = 20
        self.assertEqual(self.client.post(route, json=finalize).json, locked.json)
        self.assertEqual(self.edit(key, feedback, staged, before=updates[feedback]).status_code, 409)
        for name, fields in updates.items():
            self.assertEqual(self.edit(key, name, fields).status_code, 409)
        for field in ('demo-periods', 'import:' + key, *updates):
            self.assertEqual(self.client.put('/api/state/' + field, json={'value': '{}'}).status_code, 409)
            self.assertEqual(self.client.delete('/api/state/' + field).status_code, 409)
        self.assertEqual(json.loads(self.details(key)['state']['import:' + key])['final'], saved)
        self.assertEqual(saved['limits']['反馈速度'], rule)
        with patch('workbench.periods.get_limits', side_effect=ValueError('无效配置')):
            self.assertEqual(self.details(key)['limits'], saved['limits'])
            self.assertEqual(self.grade_snapshot(key), preview)
            info = self.client.get('/api/periods/' + key + '/revision').json
            self.assertEqual(info['status'], '已完成')
            self.assertIsNone(info['limits'])
            with patch('workbench.periods.grade_pdf', return_value=BytesIO(b'%PDF-test')) as render:
                pdf = self.client.post(f'/api/periods/{key}/grades.pdf', json={**finalize, 'status': '已完成'})
                self.assertEqual(pdf.status_code, 200)
                self.assertEqual(render.call_args.args[1:], (preview, saved['limits']))
            with patch('workbench.periods.agent_archive', return_value=BytesIO(b'PK-test')) as export:
                result = self.client.post(f'/api/periods/{key}/reports.zip',
                                          json={**finalize, 'status': '已完成', 'scope': 'all'})
                self.assertEqual(result.status_code, 200)
                self.assertEqual(export.call_args.args[2:], (preview, saved['limits'], 'all'))
        delete = f'/api/periods/{key}/delete'
        body = dict(confirm=True, status='已完成', revision=finalize['revision'], archived=False)
        self.assertEqual(self.client.post(delete, json=body).status_code, 400)
        self.assertEqual(self.client.post(delete, json={**body, 'confirmFinal': True}).status_code, 200)
        self.assertEqual(self.listing(), [])
