# 客服质检平台 HTTPS 部署交接

记录于 2026-12-24。下次把这份文件发给 Codex 即可继续。以下是上次对话中的环境快照，未实时连接服务器。HTTPS 仍在计划中。

## 下次从这里开始

> 请先核实服务器现状，再带我一步一步给客服质检平台配置 HTTPS。使用公网 IP，保留 8089 端口，不购买域名。每次给我一小组可复制的命令，等我贴出结果再继续。先保护 8089，未经我确认不要修改另一个网站 8088。不要要求我发送密码、私钥、Cookie 或真实客服数据。

## 已知环境

- 阿里云 Ubuntu 服务器，公网 IPv4 为 `47.79.38.65`。上次通过 root 终端操作，项目在 `/opt/kefuzhijian`，虚拟环境为 `.venv`。
- Nginx 1.24.0。此前 8089 已能通过 HTTP 登录、导入文件并打开周期。最初的 502 出现在服务未运行时，启动后恢复。
- systemd 服务名为 `kefuzhijian.service`。此前建议以 `www-data` 启动 Gunicorn，入口为 `app:create_app()`，1 个 worker、4 个线程、超时 180 秒。实际参数以服务器为准。
- SQLite 已初始化。保留 `instance/support.sqlite3`、`instance/session.key` 和 `config/users.json`。它们不随 Git 部署。切换 HTTPS 无需重建数据库或重置账号。

| Nginx 入口 | 配置文件位于 /etc/nginx/sites-available/ | 用途 |
| --- | --- | --- |
| 80 | default | 以前是默认站点，拟用于 HTTP-01 验证，根目录待查 |
| 8088 | ai-feedback-ip | 另一个网站 AI Feedback，反代到 127.0.0.1:5050 |
| 8089 | kefuzhijian | 客服质检，反代到 127.0.0.1:5001 |

目标地址为 `https://47.79.38.65:8089/`。Nginx 负责 TLS，Gunicorn 保持本机 HTTP。只用 8089 时无需额外开放 443 或公网 5001。家庭和公司出口 IP 可能变化，安全组白名单的实际状态待查。HTTPS 不替代访问控制。

## 第一步只读检查

在服务器执行，先看结果再决定是否安装或签发。分享输出时遮盖敏感信息。

```bash
cat /etc/os-release
systemctl is-active nginx kefuzhijian
systemctl show kefuzhijian -p User -p Group -p WorkingDirectory
ss -lntp | grep -E ':(80|443|5001|5050|8088|8089) '
nginx -t
nginx -T 2>/dev/null | grep -E 'configuration file|listen |server_name |root |proxy_pass |ssl_certificate |acme-challenge'
curl -I http://127.0.0.1:5001/
command -v certbot && certbot --version && certbot certificates
snap list certbot
systemctl list-timers --all | grep -i certbot
```

另查阿里云安全组和主机防火墙。确认 IP 仍属于这台服务器。若已有证书或续期任务，先检查能否复用，避免重复安装或签发。

## 计划实施顺序

1. **备份配置。** 将实际生效的 Nginx 站点和 systemd 配置备份到仅 root 可读、位于站点目录之外的位置。记录 8088 当前响应，避免把备份放进 sites-enabled。
2. **准备验证路径。** 按 [Let's Encrypt 官方 IP 证书指南](https://letsencrypt.org/2026/03/11/shorter-certs-certbot) 复核最新要求。此前确认 Webroot 模式需要 Certbot 5.4 或更高版本。HTTP-01 需要公网 TCP 80，不能仅允许家庭 IP。确认默认站点能直接提供 `/.well-known/acme-challenge/` 下的测试文件，从外网验证后清理。不要把项目目录当作 Web 根目录。续期也需要该路径可用。
3. **申请证书。** 先用测试环境验证，成功后签发正式证书。下方命令仅在确认实际根目录为 `/var/www/html` 且没有现成证书时使用。测试加 `--dry-run`，正式签发时去掉该参数。通过 `certbot certificates` 核实证书路径和到期时间。

```bash
certbot certonly --dry-run --preferred-profile shortlived \
  --webroot --webroot-path /var/www/html --ip-address 47.79.38.65
```

4. **切换 8089。** 在原有 server 块把监听改为 `listen 8089 ssl;`。按实际路径配置 `ssl_certificate` 指向 fullchain.pem，`ssl_certificate_key` 指向 privkey.pem。可用公共 snippet 供以后复用。保留 Host 中的端口、`X-Forwarded-Proto $scheme`、64M 上传限制和 180 秒代理超时。先执行 `nginx -t && systemctl reload nginx`。同一张 IP 证书可以跨端口复用，每个入口仍需单独启用 TLS。旧 HTTP 书签需改为 HTTPS。
5. **自动续期。** IP 短期证书有效期约 6 天。确认定时器已启用、下次执行时间正常，并配置成功续期后的 deploy hook 执行 `nginx -t && systemctl reload nginx`。检查已有 hook 后再添加。用 `certbot renew --cert-name 实际证书名 --dry-run --run-deploy-hooks` 验证，检查日志和到期监控。不要仅靠手动续期。
6. **应用配置。** 当前 app.py 已设置 HttpOnly 和 SameSite=Lax。计划添加 `SESSION_COOKIE_NAME='kefuzhijian_session'` 和 `SESSION_COOKIE_SECURE=os.getenv('COOKIE_SECURE') == '1'`。确认 HTTPS 可用后，在服务器 systemd 的 [Service] 设置 `Environment=COOKIE_SECURE=1`，执行 `systemctl daemon-reload` 和 `systemctl restart kefuzhijian`。本地 HTTP 保持默认。改名后需要重新登录。
7. **验收。** 从外网执行 `curl -I https://47.79.38.65:8089/`，不加 `-k`。确认浏览器信任证书、未登录跳转到 /login、登录后进入首页、刷新保持会话、退出生效。用模拟数据验证导入、审核保存和 PDF 下载。复查 8088 仍按原方式访问。若失败，先限制公网访问，恢复备份配置并检查后重载。不要通过明文 HTTP 提交真实密码或数据。

## 两个需要跟进的问题

- **登录异常尚未定位。** 曾经提交后停在 /login 显示错误，手动访问 / 又已登录。已有日志缺少当次登录请求。若复现，检查 `grep '/login' /var/log/nginx/access.log | tail -20`、对应时间的服务日志和浏览器跳转链。Cookie 冲突和重复提交只是推测。
- **同 IP 的端口不能隔离 Cookie。** 独立名称能避免同名覆盖，但 HTTPS 下同一 IP 的其他端口仍可能收到 Cookie。若两个站点需要严格隔离，应使用不同主机名或独立 IP。此前还出现过一次访问 /.git/config 返回 404 的记录，无法据此确认入侵或目标端口。
