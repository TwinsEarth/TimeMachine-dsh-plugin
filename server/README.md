# Time Machine lease service

独立于现有 `fang-lease` 的安装统计服务，Python 3 标准库 + SQLite，默认监听 `38081`。

## 本机验证

```bash
cd server
python3 -m unittest -v test_lease.py
TM_LEASE_HOST=127.0.0.1 TM_LEASE_PORT=38082 TM_LEASE_DB=/tmp/tm-lease.sqlite3 \
  python3 timemachine_lease.py
curl -s http://127.0.0.1:38082/health
curl -s http://127.0.0.1:38082/v1/stats
```

## Debian 12 部署

```bash
sudo install -d -m 700 /opt/timemachine-lease /opt/timemachine-lease/data
sudo install -m 755 timemachine_lease.py /opt/timemachine-lease/
sudo install -m 644 timemachine-lease.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now timemachine-lease
curl -s http://127.0.0.1:38081/health
```

Lighthouse/云防火墙需要放通 `TCP 38081`。客户端默认地址可用 `TIMEMACHINE_STATS_URL` 覆盖。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/v1/lease` | 领租约，新 token 计一次安装，返回随机回执时刻 |
| POST | `/v1/receipt` | 回执，续 399 分钟并排下一周期 |
| POST | `/v1/miss` | 记录失败，连续 3 次后重排下一周期 |
| GET | `/v1/stats` | `online` / `sevenDay` / `installs` |
| GET | `/health` | 存活检查 |

统计口径：`online = last_seen >= now - 399min` 的去重 token 数；`sevenDay = last_seen >= now - 7d`；`installs` 为首次见到 token 时累计，只增不减。服务不校验机器，重装换 token 会重复计数。
