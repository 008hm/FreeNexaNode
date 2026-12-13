# 备用部署（NexaCloud 挂了的时候用）

这份文件让同一个仓库可以直接部署到别的容器平台。镜像和代码完全一样：
Node 外壳 + 官方 Xray-core，入口 `/healthz`，订阅 `/<UUID>/sub`。

前提只有一条：**平台要能把 HTTP/HTTPS 转进来**（Render、Koyeb、Railway、任何 VPS 都满足）。
Xray 只监听 `127.0.0.1`，外面由平台做 TLS 终止，所以 WS 和 XHTTP 都走平台的 443。

---

## 先决条件：UUID

沿用原来的 UUID 就行（客户端不用重新生成），也可以换新的：

```
d353b343-0fc6-4779-893c-7748cc8bb7ee
```

平台环境变量里必须有：

| 变量 | 必填 | 说明 |
|---|---|---|
| `UUID` | 是 | 36 位 UUID，不合法会直接退出并打印原因 |
| `HOST` | 否 | 固定订阅里写的域名。**不填就用请求的 Host**，平台域名下一般不用填 |
| `YX` | 否 | 优选 IP，`ip:443,ip:443,...`，填了会替换订阅里的优选节点 |
| `PORT` | 否 | 默认 3000；平台注入 `PORT` 时以平台为准 |

---

## 方案 A：Render（最省事，免费，不用信用卡）

1. `https://dashboard.render.com` → 用 GitHub 登录（只授权 `FreeNexaNode` 这个仓库）。
2. **New** → **Web Service** → 选 `008hm/FreeNexaNode` → Branch `main`。
3. Render 会自动识别出 `Dockerfile`，Language 显示 **Docker**，不用改。
4. Instance Type 选 **Free**；Region 建议 **Singapore**（国内移动延迟最低）。
5. **Environment Variables** 加一条：`UUID` = 上面的 UUID。
6. **Create Web Service** → 等 3~5 分钟构建完 → 打开 `https://<名字>.onrender.com/healthz`，返回 `ok` 就成了。

订阅地址（把 `<名字>` 换掉）：

```
https://<名字>.onrender.com/<UUID>/sub
https://<名字>.onrender.com/<UUID>/sub?target=clash
https://<名字>.onrender.com/<UUID>/sub?isp=cmcc&ipv6=1
```

⚠️ Render 免费实例**闲置 15 分钟会休眠**，下次连接要等 ~50 秒唤醒。
当备用够用，当主节点会烦。想不休眠就升到 $7/月。

---

## 方案 B：Koyeb（免费 1 个服务，冷启动只要几秒）

1. `https://app.koyeb.com` → GitHub 登录（部分账号会要求绑卡验证，$29 预授权会撤销）。
2. **Create Service** → **GitHub** → 选 `008hm/FreeNexaNode`，Branch `main`。
3. Builder 选 **Dockerfile**（路径 `Dockerfile`，工作目录 `/`）。
4. Instance 选 **Free**；Region 选 **Singapore** 或 **Frankfurt**。
5. **Environment variables** 加 `UUID`；
   **Ports** 确认是 `3000` → protocol **HTTP** → 勾选 *Expose publicly*。
6. **Health checks** 填 `/healthz`（HTTP，端口 3000）。
7. Deploy → 拿到 `https://<名字>-<org>.koyeb.app` → 试 `/healthz`。

Koyeb 免费实例闲置 **60 分钟**才缩容，冷启动 1~5 秒，比 Render 适合当节点。

---

## 方案 C：自己的 VPS / 任何能跑 Docker 的机器

```bash
git clone https://github.com/008hm/FreeNexaNode.git
cd FreeNexaNode
echo "UUID=d353b343-0fc6-4779-893c-7748cc8bb7ee" > .env
docker compose up -d --build
curl -s localhost:3000/healthz   # ok
```

然后自己用 Nginx/Caddy 反代 `https://你的域名` → `127.0.0.1:3000`，
或者把 `HOST` 设成域名再用平台自带 TLS。反代必须转发 WebSocket 升级头，否则只能用 XHTTP：

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
    proxy_buffering off;
}
```

---

## 部署完怎么验

```powershell
# 1. 健康检查
curl.exe -sS https://<域名>/healthz

# 2. 订阅（应返回 base64）
curl.exe -sS https://<域名>/<UUID>/sub

# 3. Clash 订阅（应是 YAML，含 proxies:）
curl.exe -sS "https://<域名>/<UUID>/sub?target=clash"

# 4. 节点清单（方便肉眼确认优选 IP 有没有生效）
curl.exe -sS https://<域名>/<UUID>/nodes
```

客户端导入 `/<UUID>/sub` 即可。**换成新域名后要重新导入一次订阅**，
因为订阅里的服务器地址是按请求的 Host 生成的。

---

## 注意

- 这些平台都只给一个域名，**不会**让 `freenexanode0066.nexaclouds.online` 复活；
  那个域名只有 NexaCloud 能发布。NexaCloud 一旦恢复，仓库里的定时工作流会自动把原域名部署上线。
- 免费平台会休眠/限速，只适合当备用。国内移动线路建议先用 `?isp=cmcc&ipv6=1` 那套订阅试。
- 平台如果只放行 HTTP/1.1 且不透传 `Upgrade`，WS 节点会握手失败，用 XHTTP 节点（订阅里第一个）即可。
