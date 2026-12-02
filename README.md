# 车联网 Demo（AWS IoT Core）

一个网页同时扮演 **车辆** 和 **车主 App**，演示车联网的三个核心机制：

| 机制 | 页面上看到什么 |
|---|---|
| 遥测上报：MQTT → Rules Engine → DynamoDB | 车每秒上报 GPS，地图实时移动；"加载历史轨迹"从 DynamoDB 查出来画在地图上 |
| 远程控制：Device Shadow（desired / reported / delta） | 点"远程开空调" → delta 推给车 → 车执行后回报 → delta 清空，车内温度下降 |
| 弱网：离线指令不丢 | 点"模拟断网"后再调温度，delta 一直挂着；"恢复网络"后车用 `shadow/get` 补拉指令并执行 |

## 架构

```
浏览器(车辆模拟器) ──MQTT over WSS(SigV4)──▶ AWS IoT Core ──Rule: vehicle/+/telemetry──▶ DynamoDB (TTL 1 天)
                                                │
浏览器(车主 App) ◀──订阅 telemetry / shadow ────┤ Device Shadow: iotlab-car-001
                 ──publish desired ───────────▶ │
                 ──DynamoDB Query(SigV4)──▶ 历史轨迹

浏览器凭证：Cognito Identity Pool 匿名身份 → 最小权限 IAM 角色的临时凭证（只能连 iotlab-* 客户端、只能读写这辆车的 topic/Shadow、只能 Query 这张表）
前端托管：私有 S3 + CloudFront (OAC)
```

- 前端不引入 AWS SDK：`web/aws.js` 用 Web Crypto 手写 SigV4（IoT WebSocket 预签名 URL + DynamoDB 请求）。
- 地图用高德瓦片，路线是上海人民广场—外滩环线（坐标已转 GCJ-02）。

## 部署 / 销毁

> 另附 Console 手动版实验：[docs/console-lab.md](docs/console-lab.md)

```bash
cd terraform
terraform init
terraform apply      # 约 3–5 分钟（CloudFront 最慢），输出 demo_url
terraform destroy    # 用完删除
```

区域默认 `ap-southeast-1`，所有资源带 `Project=iot-lab` 标签。闲置几乎不花钱（全按量计费）。

## 面试演示脚本（约 3 分钟）

1. **启动车辆** → 讲：车用 MQTT 连 IoT Core，每秒 publish 到 `vehicle/<VIN>/telemetry`；车端不知道数据库存在，Rule 用 SQL `topic(2) AS vin` 决定写到哪。
2. **远程开空调** → 指右侧 Shadow：App 只改 `desired`，云端算出 `delta` 推给车，车执行完上报 `reported`，delta 消失。强调"不是直接给车发命令，而是声明期望状态"。
3. **模拟断网 → 调温度** → delta 变黄挂着、App 显示"车辆离线，指令已存进 Shadow"；**恢复网络** → 日志里车先 `shadow/get` 拉到离线期间的指令再执行。讲：隧道、地下车库是常态，所以必须用 Shadow。
4. **加载历史轨迹** → 从 DynamoDB 按 `vin` Query；断网那段轨迹是空的（直线）。讲：分区键 vin + 排序键 ts，TTL 自动过期省钱。

## 可能被追问

- **真车怎么认证？** 一车一张 X.509 证书 + IoT Policy（`${iot:Connection.Thing.ThingName}` 限定只能发自己的 topic），量产用 Fleet Provisioning；本 Demo 浏览器无法存证书，所以用 Cognito 临时凭证 + IAM 最小权限代替。
- **几百万辆车写入扛得住吗？** IoT Core 全托管自动扩展；高频数据 Rule 先进 Kinesis 再批量落库/进 S3 数据湖，DynamoDB 只存最新状态。
- **省流量？** 车端边缘过滤/按条件采集（Greengrass、FleetWise），MQTT 报文头小。
- **QoS？** 遥测和 Shadow 都用 QoS 1（至少一次）。车离线期间要让 IoT Core 暂存消息需用持久会话（cleanSession=false）；本 Demo 的离线指令靠 Shadow 解决，不依赖会话。
