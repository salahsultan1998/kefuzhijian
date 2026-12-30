"""Local supervisor workbench for monthly customer support assessments."""
from contextlib import closing
import argparse
import getpass
import json
import os
from pathlib import Path
import secrets
import sqlite3
from datetime import timedelta
from flask import Flask, g, jsonify, redirect, render_template, request, session, url_for
from werkzeug.security import check_password_hash, generate_password_hash

from workbench.accounts import ensure_account_columns, sync_users
from workbench.grading import MANUAL, REVIEWS
from workbench.period_records import PeriodRecords, reserved_key
from workbench.periods import install_period_routes

USERS_FILE = Path(__file__).resolve().parent / 'config' / 'users.json'


def create_app(config=None):
    app = Flask(__name__, instance_relative_config=True)
    Path(app.instance_path).mkdir(parents=True, exist_ok=True)
    secret_file = Path(app.instance_path) / 'session.key'
    if not secret_file.exists():
        fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as f:
            f.write(secrets.token_hex(32))
    app.config.update(SECRET_KEY=secret_file.read_text(),
                      DATABASE=str(Path(app.instance_path) / 'support.sqlite3'),
                      MAX_CONTENT_LENGTH=64 * 1024 * 1024,
                      SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE='Lax',
                      PERMANENT_SESSION_LIFETIME=timedelta(hours=8), DEMO_MODE=False)
    if config:
        app.config.update(config)

    def db():
        if 'db' not in g:
            g.db = sqlite3.connect(app.config['DATABASE'])
            g.db.row_factory = sqlite3.Row
        return g.db

    @app.teardown_appcontext
    def close_db(_error):
        connection = g.pop('db', None)
        if connection:
            connection.close()

    with app.app_context():
        db().executescript('''
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_import (
          user_id INTEGER NOT NULL, token TEXT NOT NULL, expires REAL NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(user_id, token));
        CREATE TABLE IF NOT EXISTS state (
          user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(user_id, key), FOREIGN KEY(user_id) REFERENCES users(id));
        ''')
        ensure_account_columns(db())
        db().commit()

    users_file = app.config.get('USERS_FILE', None if app.testing else USERS_FILE)
    if users_file is not None and users_file.exists():
        try:
            sync_users(app.config['DATABASE'], users_file)
        except (ValueError, OSError, sqlite3.Error) as error:
            raise RuntimeError(f'启动时同步 config/users.json 失败：{error}') from error

    def csrf():
        if 'csrf' not in session:
            session['csrf'] = secrets.token_urlsafe(32)
        return session['csrf']

    @app.before_request
    def protect():
        if session.get('user_id') and request.endpoint != 'static':
            account = db().execute('SELECT enabled, session_version FROM users WHERE id=?',
                                   (session['user_id'],)).fetchone()
            if not account or not account['enabled'] or account['session_version'] != session.get('version', 0):
                session.clear()
        if request.path.startswith('/api/') and not session.get('user_id'):
            return jsonify(error='登录已过期，请重新登录'), 401
        if request.method in {'POST', 'PUT', 'DELETE'}:
            supplied = request.headers.get('X-CSRF-Token') or request.form.get('csrf', '')
            expected = session.get('csrf', '')
            if not expected or not secrets.compare_digest(supplied, expected):
                return jsonify(error='会话验证失败，请刷新页面'), 403

    @app.after_request
    def headers(response):
        response.headers['X-Content-Type-Options'] = 'nosniff'
        response.headers['X-Frame-Options'] = 'SAMEORIGIN'
        if not request.path.startswith('/static/'):
            response.headers['Cache-Control'] = 'no-store'
        return response

    @app.route('/login', methods=['GET', 'POST'])
    def login():
        error = None
        if request.method == 'POST':
            user = db().execute('SELECT * FROM users WHERE username=? AND enabled=1',
                                (request.form.get('username', ''),)).fetchone()
            if user and check_password_hash(user['password_hash'], request.form.get('password', '')):
                session.clear()
                session['user_id'] = user['id']
                session['version'] = user['session_version']
                session.permanent = True
                csrf()
                return redirect(url_for('index'))
            error = '账号或密码错误'
        return render_template('login.html', csrf=csrf(), error=error,
                               demo=app.config['DEMO_MODE']), (401 if error else 200)

    @app.post('/logout')
    def logout():
        session.clear()
        return jsonify(ok=True)

    @app.get('/')
    def index():
        if not session.get('user_id'):
            return redirect(url_for('login'))
        return render_template('index.html', csrf=csrf(), reviews=REVIEWS, manual=MANUAL)

    install_period_routes(app, db)

    @app.get('/api/state')
    def all_state():
        return jsonify(PeriodRecords(db(), session['user_id']).public_state())

    @app.route('/api/state/<path:key>', methods=['PUT', 'DELETE'])
    def write_state(key):
        if reserved_key(key):
            return jsonify(error='请刷新页面使用最新的周期保存接口'), 409
        if not key or len(key) > 500:
            return jsonify(error='无效的记录名称'), 400
        if request.method == 'DELETE':
            db().execute('DELETE FROM state WHERE user_id=? AND key=?', (session['user_id'], key))
        else:
            body = request.get_json(silent=True)
            if not isinstance(body, dict) or not isinstance(body.get('value'), str):
                return jsonify(error='保存内容必须为 JSON 字符串'), 400
            try:
                json.loads(body['value'])
            except (ValueError, TypeError):
                return jsonify(error='无效的 JSON 内容'), 400
            db().execute('INSERT INTO state(user_id,key,value) VALUES(?,?,?) '
                         'ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value',
                         (session['user_id'], key, body['value']))
        db().commit()
        return jsonify(ok=True)

    return app


def add_user(app, username, password):
    if not username.strip() or len(password) < 8:
        raise ValueError('账号不能为空，密码至少 8 位')
    with closing(sqlite3.connect(app.config['DATABASE'])) as connection:
        connection.execute('INSERT INTO users(username,password_hash) VALUES(?,?)',
                           (username.strip(), generate_password_hash(password)))
        connection.commit()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('command', nargs='?', choices=['run', 'init-user', 'sync-users'], default='run')
    parser.add_argument('--demo', action='store_true', help='Enable local demo account only')
    parser.add_argument('--port', type=int, default=5001)
    args = parser.parse_args()
    app = create_app({'DEMO_MODE': args.demo, 'USERS_FILE': USERS_FILE if args.command == 'run' else None})
    if args.command == 'sync-users':
        try:
            count = sync_users(app.config['DATABASE'], USERS_FILE)
            print(f'已同步 {count} 个账号')
        except (ValueError, OSError, sqlite3.Error) as error:
            parser.exit(1, f'同步失败：{error}\n')
    elif args.command == 'init-user':
        try:
            username = input('账号：').strip()
            password = getpass.getpass('密码（至少 8 位）：')
            if password != getpass.getpass('再次输入密码：'):
                raise ValueError('两次密码不一致')
            add_user(app, username, password)
            print('账号已创建。')
        except (ValueError, sqlite3.IntegrityError) as error:
            parser.exit(1, '创建失败：' + str(error) + '\n')
    else:
        if args.demo:
            try:
                add_user(app, 'demo', 'demo12345')
            except sqlite3.IntegrityError:
                pass
            print('本机演示账号：demo / demo12345（仅用于示例数据）')
        app.run(host='127.0.0.1', port=args.port, debug=False)
        