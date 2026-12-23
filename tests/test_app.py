import tempfile, unittest, json
from pathlib import Path
from app import create_app, add_user
class BackendTests(unittest.TestCase):
 def test_login_persistence_and_isolation(self):
  with tempfile.TemporaryDirectory() as tmp:
   config={'TESTING':True,'SECRET_KEY':'test-only','DATABASE':str(Path(tmp)/'db.sqlite3')}
   app=create_app(config)
   add_user(app,'alice','testing123');add_user(app,'bob','testing456')
   def login(client,name='alice',password='testing123'):
    client.get('/login')
    with client.session_transaction() as s: token=s['csrf']
    self.assertEqual(client.post('/login',data={'username':name,'password':password,'csrf':token}).status_code,302)
    with client.session_transaction() as s:return {'X-CSRF-Token':s['csrf']}
   c=app.test_client();self.assertEqual(c.get('/api/state').status_code,401)
   c.get('/login');self.assertEqual(c.post('/login',data={}).status_code,403)
   headers=login(c);self.assertEqual(c.get('/').status_code,200)
   self.assertEqual(c.put('/api/state/test',json={'value':'{}'}).status_code,403)
   self.assertEqual(c.put('/api/state/test',json={'value':'bad'},headers=headers).status_code,400)
   value=json.dumps({'status':'错误','comment':'检查评论'})
   self.assertEqual(c.put('/api/state/audit:示例',json={'value':value},headers=headers).status_code,200)
   restarted=create_app(config).test_client();login(restarted)
   self.assertEqual(restarted.get('/api/state').json['audit:示例'],value)
   bob=app.test_client();login(bob,'bob','testing456');self.assertEqual(bob.get('/api/state').json,{})
   self.assertEqual(c.delete('/api/state/audit:示例',headers=headers).status_code,200)
   self.assertEqual(c.get('/api/state').json,{})
   self.assertEqual(c.post('/logout',headers=headers).status_code,200)
   self.assertEqual(c.get('/api/state').status_code,401)
if __name__=='__main__':unittest.main()
