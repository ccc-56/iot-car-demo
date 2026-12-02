# 实验：用 AWS IoT Core 模拟车联网（GPS 上报 + Shadow 远程开空调）

> 区域：**ap-southeast-1（新加坡）**，资源统一 `iotlab-` 前缀。全程 Console 操作，约 20 分钟，费用几乎为 0。
> 本实验用 **MQTT test client** 扮演"车"（它用你的 Console 登录身份连接）；真实车辆用的是"一车一张 X.509 证书"，原理相同。

## 要搞懂的 3 个原理

| 原理 | 对应步骤 |
|---|---|
| 车只管往 topic 发消息，云端用 **Rules Engine（SQL）** 决定数据去哪 | 步骤 3–4 |
| 远程控制不是直接"打电话给车"，而是改 **Shadow 的 desired**，云端算出差异（**delta**）推给车 | 步骤 5 |
| 车离线时命令不会丢，存在 Shadow 里，车上线后自己来**取** | 步骤 6 |

---

## 步骤 1：建 DynamoDB 表（存车辆轨迹）

DynamoDB → Tables → **Create table**
- Table name：`iotlab-car-telemetry`
- Partition key：`vin`（String）
- Sort key：`ts`（Number）
- 容量模式用 **On-demand**（如果默认不是，选 Customize settings 改成 On-demand）
- **Create table**

> 原理：`vin`（车架号）做分区键，`ts`（时间戳）做排序键 → "查某辆车按时间排序的轨迹"一次 Query 就出来。

## 步骤 2：注册一辆车（Thing）

IoT Core → 左侧 **Manage → All devices → Things** → **Create things** → **Create single thing** → Next
- Thing name：`iotlab-car-001`
- Device Shadow：选 **Unnamed shadow (classic)**
- Next → 证书页选 **Skip creating a certificate at this time** → **Create thing**

> 原理：Thing 是车在云端的"档案"；Shadow 是这辆车的状态副本（JSON 文档）。
> 注：Console 建的 Shadow 里默认带一个 `"welcome": "aws-iot"`，不用管它。
> **重要**：Console 的 Shadow 页面只显示 desired 和 reported，**不显示 delta**。delta 是 AWS 实时算出来的，只出现在 MQTT 消息里（`update/delta` 推送、`get/accepted` 回复）。下面都用 MQTT test client 看 delta。

## 步骤 3：建规则，把上报数据写进 DynamoDB

IoT Core → 左侧 **Message routing → Rules** → **Create rule**
- Rule name：`iotlab_car_gps`（规则名只能用下划线）→ Next
- SQL statement：
  ```sql
  SELECT *, topic(2) AS vin, timestamp() AS ts FROM 'vehicle/+/telemetry'
  ```
  → Next
- Rule actions → Action 1 选 **DynamoDBv2**
  - Table name：`iotlab-car-telemetry`
  - IAM role：**Create new role** → 名字 `iotlab-rule-role` → Create
- Next → **Create**

> 原理：`+` 是通配符，任何车发到 `vehicle/<车架号>/telemetry` 都会被这条规则捕获；`topic(2)` 取 topic 第 2 段（车架号）作为 `vin`，`timestamp()` 由云端打时间戳。车端代码不需要知道数据库的存在。

## 步骤 4：模拟车辆上报 GPS

IoT Core → 左侧 **Test → MQTT test client**
1. **Subscribe to a topic** 页：Topic filter 填 `vehicle/#` → **Subscribe**（扮演"监控大屏"）
2. 切到 **Publish to a topic** 页：
   - Topic name：`vehicle/iotlab-car-001/telemetry`
   - Message payload：
     ```json
     {"lat": 31.231, "lng": 121.471, "speed": 61, "battery": 81}
     ```
   - 点 **Publish**，改一下数字再发 2 次
3. 下方订阅窗口能看到 3 条消息
4. 去 DynamoDB → Tables → `iotlab-car-telemetry` → **Explore table items**：看到 3 条，每条自动带上 `vin = iotlab-car-001` 和 `ts`

## 步骤 5：远程开空调（Shadow）

1. 在 MQTT test client **Subscribe** 页，订阅：
   ```
   $aws/things/iotlab-car-001/shadow/update/delta
   ```
   （扮演"车在等命令"）
2. **新开一个浏览器标签**：IoT Core → Things → `iotlab-car-001` → **Device Shadows** 标签 → 点 **Classic Shadow** → Device Shadow document 处点 **Edit**，改成：
   ```json
   {"state": {"desired": {"ac": "on", "temp": 22}}}
   ```
   → **Update**（扮演"手机 App 点了开空调"）
3. 回到 MQTT test client：delta topic 收到
   ```json
   {"state": {"ac": "on", "temp": 22}, ...}
   ```
   这就是"车收到的命令"——云端只把 desired 和 reported **不一样的部分**推给车。
4. 扮演车执行完回报：**Publish** 页
   - Topic：`$aws/things/iotlab-car-001/shadow/update`
   - Payload：
     ```json
     {"state": {"reported": {"ac": "on", "temp": 22}}}
     ```
5. 确认 delta 消失（命令执行完成）：
   - **Subscribe**：`$aws/things/iotlab-car-001/shadow/get/accepted`
   - **Publish**：Topic `$aws/things/iotlab-car-001/shadow/get`，Payload `{}`
   - get/accepted 收到的回复里有 desired 和 reported，两边一致，**没有 `delta` 字段**

## 步骤 6：车离线时下命令

1. MQTT test client 订阅列表里，把 `.../shadow/update/delta` 那条 **Unsubscribe**（模拟车开进隧道断网）
2. Shadow 页面 **Edit**：
   ```json
   {"state": {"desired": {"temp": 18}}}
   ```
   → Update。此时没人订阅 delta，命令没人收到，但它存在 Shadow 里：Shadow 页面能看到 desired 的 temp 是 18、reported 还是 22
3. 模拟"车上线后主动查一次"：
   - get/accepted 在步骤 5 已经订阅过，保持即可
   - **Publish**：Topic `$aws/things/iotlab-car-001/shadow/get`，Payload `{}`
   - get/accepted 收到完整 Shadow，里面 `"delta": {"temp": 18}` —— 车拿到了离线期间的命令
4. 车回报：Publish 到 `$aws/things/iotlab-car-001/shadow/update`，Payload `{"state": {"reported": {"temp": 18}}}` → 再 Publish 一次 `shadow/get`，回复里没有 `delta` 了

> 原理：delta 消息是"推"，车不在线就错过；但 Shadow 文档一直存着期望状态，车上线后用 `get` "拉"一次就能补上。这就是车联网弱网场景必须用 Shadow 的原因。

---

## 清理（按顺序）

1. IoT Core → Message routing → Rules → `iotlab_car_gps` → **Delete**
2. 先删 Shadow：Things → `iotlab-car-001` → Device Shadows → 勾选 **Classic Shadow** → **Delete**
   （**删 Thing 不会自动删 Shadow**，必须单独删，否则下次建同名 Thing 时旧状态还在）
3. IoT Core → Things → `iotlab-car-001` → **Delete**
4. IAM → Roles → 搜 `iotlab-rule-role` → **Delete**
5. DynamoDB → Tables → `iotlab-car-telemetry` → **Delete**
