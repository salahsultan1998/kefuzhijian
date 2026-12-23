"""Sync local supervisor credentials while preserving each account's SQLite ID."""
from contextlib import closing
import json
import sqlite3
from tempfile import NamedTemporaryFile
from pathlib import Path

from werkzeug.security import check_password_hash, generate_password_hash


def ensure_account_columns(conn):
    conn.execute('BEGIN IMMEDIATE')
    columns = {row[1] for row in conn.execute('PRAGMA table_info(users)')}
    if 'enabled' not in columns:
        conn.execute('ALTER TABLE users ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1')
    if 'session_version' not in columns:
        conn.execute('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0')


def sync_users(database, path):
    original = path.read_bytes()
    config = json.loads(original)
    if not isinstance(config, dict) or set(config) != {'users'} or not isinstance(config['users'], list):
        raise ValueError('请在 users.json 中提供 users 数组')
    seen = set()
    scrub = False
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute('BEGIN IMMEDIATE')
        for index, item in enumerate(config['users'], 1):
            if not isinstance(item, dict) or set(item) != {'username', 'password', 'enabled'}:
                raise ValueError(f'第 {index} 项需要 username、password、enabled 三个字段')
            name, password, enabled = item['username'], item['password'], item['enabled']
            if not isinstance(name, str) or not name.strip() or name != name.strip() or name in seen:
                raise ValueError(f'第 {index} 项账号为空、重复或首尾含空格')
            seen.add(name)
            if not isinstance(enabled, bool) or not isinstance(password, str):
                raise ValueError(f'第 {index} 项需要字符串密码和布尔值 enabled')
            row = conn.execute('SELECT password_hash, enabled FROM users WHERE username=?', (name,)).fetchone()
            if (not row or password) and len(password) < 8:
                raise ValueError(f'第 {index} 项新增或重置密码至少需要 8 位')
            if not row:
                conn.execute('INSERT INTO users(username,password_hash,enabled) VALUES(?,?,?)',
                             (name, generate_password_hash(password), enabled))
            else:
                reset = password and not check_password_hash(row[0], password)
                if reset or enabled != row[1]:
                    hashed = generate_password_hash(password) if reset else row[0]
                    conn.execute('UPDATE users SET password_hash=?, enabled=?, session_version=session_version+1 '
                                 'WHERE username=?', (hashed, enabled, name))
            if password:
                item['password'] = ''
                scrub = True
        if path.read_bytes() != original:
            raise ValueError('配置已变更，请重新同步')

    # Commit first so a failed database write never loses a supplied password.
    if scrub:
        try:
            with NamedTemporaryFile('w', dir=path.parent, encoding='utf-8', delete=False) as tmp:
                json.dump(config, tmp, ensure_ascii=False, indent=2)
                tmp.write('\n')
            if path.read_bytes() != original:
                Path(tmp.name).unlink()
                raise ValueError('账号已同步，配置文件有新修改，请核对并清除明文密码')
            Path(tmp.name).replace(path)
        except OSError as error:
            raise ValueError('账号已同步，清除明文密码失败，请检查文件权限并重新同步') from error
    return len(seen)
