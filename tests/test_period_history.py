"""Compatibility of name-keyed manual scores with period-specific edits."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from app import create_app


class PeriodHistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        database = str(Path(tmp.name) / 'history.sqlite')
        self.database = database
        with patch('flask.Flask.auto_find_instance_path', return_value=tmp.name):
            app = create_app({'TESTING': True, 'DATABASE': database})
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.executemany("INSERT INTO users(username,password_hash) VALUES(?, '')", [('one',), ('two',)])
        self.client = app.test_client()
        self.client.environ_base['HTTP_X_CSRF_TOKEN'] = 'test'
        self.sign_in(1)

        # The current routes cannot create pre-UUID score records.
        self.period = dict(id='old', name='2026-11 客服考核', imported=True, status='进行中',
                           start='2026-11-01', end='2026-11-30', agents=[['a', '测试客服']])
        self.legacy = 'scores-2026-11 客服考核建议'
        self.original = {'a-score': '3', 'note': '旧备注'}
        history = json.dumps([self.period, dict(self.period, id='older')])
        source = json.dumps({'queues': {}, 'stats': {}})
        with closing(sqlite3.connect(database)) as conn, conn:
            for user in (1, 2):
                conn.executemany('INSERT INTO state(user_id,key,value) VALUES(?,?,?)', [
                    (user, 'demo-periods', history),
                    (user, 'import:old', source),
                    (user, 'import:older', source),
                ])
            conn.execute('INSERT INTO state(user_id,key,value) VALUES(1,?,?)',
                         (self.legacy, json.dumps(self.original)))

    def sign_in(self, user):
        with self.client.session_transaction() as session:
            session.update(user_id=user, csrf='test')

    def state(self, period_id):
        response = self.client.get('/api/periods/' + period_id)
        self.assertEqual(response.status_code, 200, response.json)
        return response.json['state']

    def suggestion_score(self, period_id):
        response = self.client.get(f'/api/periods/{period_id}/grades')
        self.assertEqual(response.status_code, 200, response.json)
        grades = response.json['grades']
        return grades['rows'][0]['cells'][grades['columns'].index('建议')]['score']

    def test_first_edit_uses_legacy_value_then_period_id_takes_precedence(self):
        key = 'scores-old建议'
        state = self.state('old')
        self.assertNotIn(self.legacy, state)
        self.assertEqual(json.loads(state[key]), self.original)
        self.assertEqual(self.suggestion_score('old'), 3)
        saved = self.client.post('/api/periods/old/edits', json={
            'key': key, 'revision': 0, 'changes': {'a-score': {'before': '3', 'after': '0'}},
        })
        self.assertEqual(saved.status_code, 200, saved.json)
        self.assertEqual(json.loads(self.state('old')[key]), {'a-score': '0', 'note': '旧备注'})
        self.assertEqual(self.suggestion_score('old'), 0)
        self.assertEqual(self.suggestion_score('older'), 3)
        self.assertEqual(json.loads(self.state('older')['scores-older建议']), self.original)
        self.sign_in(2)
        self.assertNotIn(key, self.state('old'))
        self.assertNotIn('scores-older建议', self.state('older'))
        self.assertIsNone(self.suggestion_score('old'))

    def test_deleting_legacy_versions_keeps_shared_scores_until_last_use(self):
        body = dict(confirm=True, status='进行中', revision=0, archived=False)
        self.assertEqual(self.client.post('/api/periods/old/delete', json=body).status_code, 200)
        self.assertEqual(self.suggestion_score('older'), 3)
        self.assertEqual(self.client.post('/api/periods/older/delete', json=body).status_code, 200)
        with closing(sqlite3.connect(self.database)) as conn:
            self.assertIsNone(conn.execute('SELECT value FROM state WHERE user_id=1 AND key=?', (self.legacy,)).fetchone())
        self.sign_in(2)
        self.assertIn('import:old', self.state('old'))
        self.assertIn('import:older', self.state('older'))

    def test_empty_id_record_suppresses_legacy_fallback(self):
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute("INSERT INTO state(user_id,key,value) VALUES(1,'scores-old建议','{}')")
        self.assertEqual(json.loads(self.state('old')['scores-old建议']), {})
        self.assertIsNone(self.suggestion_score('old'))
        self.assertEqual(self.suggestion_score('older'), 3)

    def test_new_version_does_not_inherit_same_month_scores(self):
        data = dict(start=self.period['start'], end=self.period['end'], names={'a': '测试客服'},
                    queues={}, stats={}, preview={'errors': [], 'sources': {}})
        with patch('workbench.periods.import_records', return_value=data):
            preview = self.client.post('/api/import', data={
                'feedback_file': (BytesIO(b'csv'), 'f.csv'),
                'audit_file': (BytesIO(b'xlsx'), 'a.xlsx'),
            })
        self.assertEqual(preview.status_code, 200, preview.json)
        result = self.client.post('/api/import', json={'token': preview.json['token'], 'newVersion': True})
        self.assertEqual(result.status_code, 200, result.json)
        new_id = result.json['id']
        self.assertNotIn(f'scores-{new_id}建议', self.state(new_id))
        self.assertIsNone(self.suggestion_score(new_id))
        self.assertEqual(json.loads(self.state('old')['scores-old建议']), self.original)

    def test_legacy_key_is_private_to_period_routes(self):
        self.assertNotIn(self.legacy, self.client.get('/api/state').json)
        path = '/api/state/' + self.legacy
        self.assertEqual(self.client.put(path, json={'value': '{}'}).status_code, 409)
        self.assertEqual(self.client.delete(path).status_code, 409)
