# Tailscale 自建 DERP 中继（东京 VPS）

> 场景：两台红米手机在国内走 Tailscale 互连，默认走官方 SFO（旧金山）中继，延迟高。
> 在本项目已有的东京 VPS（43.163.224.212）上自建 DERP 中继，让手机走**东京**中转，显著降低延迟。
>
> 与现有 `ibkr-dashboard` **完全共存、互不影响**——derper 只用 8443/3478 两个新端口，不动 nginx 的 80/443。

## 一、背景与链路

- VPS：腾讯云东京 `ubuntu@43.163.224.212`（就是跑仪表板那台）
- 问题：Tailscale 官方中继 DERP 在海外，国内手机默认选最近节点 SFO，链路 手机→美国→手机，延迟高
- 方案：VPS 上自建 DERP 节点，链路变成 手机→东京→手机

```
手机A ──Tailscale──▶ 东京 VPS derper(:8443 HTTPS / :3478 STUN) ◀──Tailscale── 手机B
                          │
                     (现有 nginx :80/:443 不动)
```

## 二、为什么用自签证书 + 非标准端口

| 约束 | 影响 | 解法 |
|---|---|---|
| 80/443 被 nginx 占用 | derper 无法用标准端口和 Let's Encrypt 验证 | derper 用 8443，证书用**自签** |
| 无自有域名 | Let's Encrypt 需域名 | 用 sslip.io 免费通配域名 `43.163.224.212.sslip.io` |
| derper 强制校验 SNI | 纯 IP 直连被拒 | hostname 用域名，客户端带域名 SNI |
| 客户端不信任自签证书 | 手机连不上 | derpMap 设 `InsecureForTests: true` 跳过校验 |

> **为什么不用 Let's Encrypt**：它验证域名要占 80（HTTP-01）或 443（TLS-ALPN），都被现有 nginx 占着。自签证书绕开端口占用，代价是客户端要跳过校验（内网自用可接受）。

## 三、VPS 上搭建（已完成，含踩坑）

### 1. 生成自签证书

证书 SAN 必须同时包含**域名**（derper hostname 用它做 SNI 校验）和 **IP**：

```bash
sudo mkdir -p /opt/derper/certs
sudo openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
  -keyout /opt/derper/certs/43.163.224.212.sslip.io.key \
  -out  /opt/derper/certs/43.163.224.212.sslip.io.crt \
  -subj '/CN=43.163.224.212.sslip.io' \
  -addext 'subjectAltName=DNS:43.163.224.212.sslip.io,IP:43.163.224.212'
```

文件名必须是 `<hostname>.crt` / `<hostname>.key`，derper manual 模式按 hostname 找证书。

### 2. Docker 编译 derper

VPS 无 Go，用多阶段构建。**注意 tailscale 源码要求最新 Go**，`golang:1.24` 编译会报 `requires go >= 1.27.4`，要用 `golang:alpine`（跟随最新版且带 apk）：

`/opt/derper/Dockerfile`：

```dockerfile
FROM golang:alpine AS build
RUN apk add --no-cache git ca-certificates
WORKDIR /build
RUN git clone --depth 1 https://github.com/tailscale/tailscale.git .
RUN cd cmd/derper && CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /derper .

FROM alpine:latest
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=build /derper /usr/local/bin/derper
ENTRYPOINT ["/usr/local/bin/derper"]
```

编译 + 启动：

```bash
sudo docker build -t derper:latest /opt/derper/
sudo docker rm -f derper 2>/dev/null
sudo docker run -d --name derper --restart=unless-stopped --network host \
  -v /opt/derper/certs:/app/certs \
  derper:latest \
  --hostname=43.163.224.212.sslip.io \
  -a=:8443 \
  --http-port=-1 \
  --certmode=manual --certdir=/app/certs \
  --stun --stun-port=3478
```

参数说明：

- `--hostname=<域名>`：必须与证书 SAN 域名一致，客户端 SNI 校验用
- `-a=:8443`：HTTPS 端口，绕开 nginx 的 443
- `--http-port=-1`：禁用默认 80（被 nginx 占，且自签证书不需要 HTTP 验证）
- `--certmode=manual --certdir=/app/certs`：加载自签证书
- `--stun --stun-port=3478`：STUN UDP，默认端口
- `--network host`：host 网络，容器直绑 8443/3478，方便以后加 `--verify-clients`

### 3. 防火墙（两层都要放行）

系统 UFW **和**腾讯云控制台防火墙**都要放行**，漏任何一层都不通：

```bash
sudo ufw allow 8443/tcp comment 'derper HTTPS'
sudo ufw allow 3478/udp comment 'derper STUN'
```

腾讯云控制台 → 轻量应用服务器 → 实例 → 防火墙 → 添加规则：

| 协议 | 端口 | 来源 | 说明 |
|---|---|---|---|
| TCP | 8443 | 0.0.0.0/0 | derper HTTPS |
| UDP | 3478 | 0.0.0.0/0 | derper STUN |

> 踩过的坑：只放行系统 UFW、漏了云防火墙 → 公网访问 8443 超时（VPS 访问自己公网 IP 也超时）。云防火墙放行后立刻通。

## 四、Tailscale 配置（ACL 里加 derpMap）

Admin Console → **Access Controls** → 编辑 JSON，在顶层（与 `"grants"`、`"ssh"` 平级）加 `derpMap`：

```json
"derpMap": {
    "Regions": {
        "900": {
            "RegionID": 900,
            "RegionCode": "tky",
            "RegionName": "Tokyo VPS",
            "Nodes": [
                {
                    "Name": "900a",
                    "RegionID": 900,
                    "HostName": "43.163.224.212.sslip.io",
                    "IPv4": "43.163.224.212",
                    "DERPPort": 8443,
                    "STUNPort": 3478,
                    "InsecureForTests": true
                }
            ]
        }
    }
}
```

字段说明：

- `HostName`：derper 的 hostname（证书 SAN 域名），客户端用它做 SNI 连接
- `DERPPort: 8443`：HTTPS 端口（非默认 443）
- `STUNPort: 3478`：STUN UDP
- `InsecureForTests: true`：**必须**，跳过自签证书校验；否则手机 TLS 校验证书失败连不上
- RegionID 用 900（官方保留给自定义的区间 900–999）

## 五、验证

### 服务器端

```bash
# 证书 SAN 正确
sudo openssl x509 -in /opt/derper/certs/43.163.224.212.sslip.io.crt -noout -ext subjectAltName
# 端口监听
sudo ss -tlnp | grep 8443    # derper 进程
sudo ss -uln  | grep 3478    # STUN
# 本地 HTTPS 健康（带域名 SNI 才返回 200；纯 IP 会被 derper 按设计拒绝）
curl -sk --resolve 43.163.224.212.sslip.io:8443:127.0.0.1 \
  https://43.163.224.212.sslip.io:8443/healthz -w 'HTTP %{http_code}\n'
```

### 客户端（手机 / 电脑）

```bash
tailscale netcheck        # 应看到 tky (900) 区域，UDP 延迟明显低于 SFO
tailscale ping <另一台红米主机名>   # NAT 穿不过时显示 "via tky/Tokyo VPS"
```

## 六、踩坑清单

| # | 现象 | 原因 | 解法 |
|---|---|---|---|
| 1 | `golang:1.24` 编译报 `requires go >= 1.27.4` | tailscale 源码要最新 Go | 用 `golang:alpine`（最新版） |
| 2 | `golang:latest` 报 `apk: not found` | latest 是 Debian 基础无 apk | 用 `golang:alpine` |
| 3 | 本机 curl 访问 8443 exit 35 / 自签证书错误 | 自签证书不被系统信任 | 属预期；客户端靠 `InsecureForTests` 跳过 |
| 4 | VPS 本地访问 8443 超时，但容器 Up | **云防火墙**没放行 8443 | 控制台补放行 8443/3478 |
| 5 | 纯 IP SNI 访问 derper 被拒（日志 `cert mismatch with hostname: ""`） | derper 强制校验 SNI 必须等于 hostname | 客户端连域名，带正确 SNI |

## 七、维护注意

- derper 容器 `--restart=unless-stopped` 自动重启，证书有效期 10 年，基本免维护
- **若 VPS 换 IP**：证书 SAN 里的 IP 和 ACL 里 `IPv4`、sslip.io 域名都要跟着更新，重新生成证书 + 改 ACL
- 本方案用自签证书，仅适合自己 tailnet 内使用；若要公开/多用户，建议换真证书（需腾出 80/443 或换端口配 Let's Encrypt）

---

相关：[[vps-proxy-tunnel]]（同一台 VPS 的回国代理隧道配置）
