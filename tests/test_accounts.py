import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from app import create_app, add_user
from workbench.accounts import sync_users


class AccountTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'users.json'
        self.db = str(Path(tmp.name) / 'accounts.db')
        with patch('flask.Flask.auto_find_instance_path', return_value=tmp.name):
            self.app = create_app({'TESTING': True, 'DATABASE': self.db})
        add_user(self.app, 'old', 'original')

    def sync(self, *users):
        self.path.write_text(json.dumps({'users': [
            dict(username=name, password=password, enabled=enabled) for name, password, enabled in users
        ]}))
        sync_users(self.db, self.path)

    def login(self, name, password, expected=302):
        client = self.app.test_client()
        client.get('/login')
        with client.session_transaction() as session:
            token = session['csrf']
        result = client.post('/login', data=dict(username=name, password=password, csrf=token))
        self.assertEqual(result.status_code, expected)
        return client

    def test_reset_disable_and_isolation(self):
        self.sync(('old', '', True), ('new', 'new-password', True))
        self.assertNotIn('new-password', self.path.read_text())
        sync_users(self.db, self.path)
        old = self.login('old', 'original')
        with old.session_transaction() as session:
            old.environ_base['HTTP_X_CSRF_TOKEN'] = session['csrf']
        self.assertEqual(old.put('/api/state/sample', json={'value': '42'}).status_code, 200)
        self.assertEqual(self.login('new', 'new-password').get('/api/state').json, {})
        self.sync(('old', 'replacement', True))
        self.assertEqual(old.get('/api/state').status_code, 401)
        self.login('old', 'original', 401)
        active = self.login('old', 'replacement')
        self.sync(('old', '', False))
        self.login('old', 'replacement', 401)
        self.assertEqual(active.get('/api/state').status_code, 401)
        self.sync(('old', '', True))
        self.assertEqual(self.login('old', 'replacement').get('/api/state').json, {'sample': '42'})

    def test_startup_sync_and_restart(self):
        config = dict(TESTING=True, DATABASE=self.db, USERS_FILE=self.path)
        self.path.write_text(json.dumps({'users': [
            dict(username='new', password='new-password', enabled=True)
        ]}))
        with patch('flask.Flask.auto_find_instance_path', return_value=str(self.path.parent)):
            self.app = create_app(config)
            self.assertEqual(json.loads(self.path.read_text())['users'][0]['password'], '')
            client = self.login('new', 'new-password')
            self.app = create_app(config)
            self.assertEqual(client.get('/api/state').status_code, 200)
            self.login('new', 'new-password')
            self.path.write_text('{"users":[{"username":"new","password":"","enabled":false}]}')
            self.app = create_app(config)
            self.login('new', 'new-password', 401)
            self.assertEqual(client.get('/api/state').status_code, 401)

    def test_invalid_batch_rolls_back(self):
        with self.assertRaises(ValueError):
            self.sync(('old', '', False), ('new', '', True))
        self.login('old', 'original')
