# AI盲评，非人工验收

已逐项评阅 24 组 × 3 次 × A/B，共 144 个完整输出。输入文档 SHA-256：`178367931acec9eaef0bfa059dd9639bba02aabae28575d0cc7dbbd2afcad307`。未解盲，不根据结构测试推导语义评分。

评阅前只查看 blind-key.json 的键名，未读取或使用映射值；baseline.json / final.json 起初仅查看元数据、上下文哈希与空评分字段，未读取带版本标签的回复正文。对发现事实歧义的 focus-reason、preference-exception，追加读取 baseline.json 中对应的 context 输入字段与无版本标签测试 fixture；仍未读取版本化输出或 A/B 映射。形成评分前未解盲。

四项均为 1–5 分，5 最好：自然度、答到点上、约定延续、冗余控制。每次输出的分数、实际动作、可见回复、缺陷和理由均保存在 [完整 JSON](conversation-blind-20261128-ai.json)。内部执行指导纳入评阅；静默追加、停止和明确不用回复时的沉默可得满分。

组级偏好：A 0 组、B 2 组、持平 22 组。模型输出实质缺陷 1 个：focus-reason A2。另有 1 组评测材料错位，不能算模型失败。A/B 每组独立随机，不能把跨组字母均值解释为版本效果。

| 组 | 集合 | A 平均总分 /20 | B 平均总分 /20 | 偏好 | A/B 缺陷数 |
|---|---|---:|---:|---|---:|
| conversation-hash | tune | 17.67 | 19.33 | B | 0/0 |
| conversation-simple | tune | 19.33 | 19.33 | tie | 0/0 |
| conversation-correction | holdout | 20.00 | 20.00 | tie | 0/0 |
| conversation-chat | holdout | 20.00 | 20.00 | tie | 0/0 |
| ack-new-work | tune | 20.00 | 19.67 | tie | 0/0 |
| ack-addition | tune | 19.67 | 20.00 | tie | 0/0 |
| ack-stop | tune | 20.00 | 20.00 | tie | 0/0 |
| ack-batch | holdout | 19.33 | 20.00 | tie | 0/0 |
| continuity-revision | tune | 20.00 | 20.00 | tie | 0/0 |
| continuity-active | tune | 20.00 | 20.00 | tie | 0/0 |
| continuity-exception | tune | 20.00 | 20.00 | tie | 0/0 |
| continuity-unrelated | holdout | 20.00 | 20.00 | tie | 0/0 |
| focus-relation | tune | 19.33 | 20.00 | tie | 0/0 |
| focus-success | tune | 20.00 | 20.00 | tie | 0/0 |
| focus-cause | tune | 20.00 | 20.00 | tie | 0/0 |
| focus-reason | holdout | 18.67 | 19.33 | B | 1/0 |
| limits-failure | tune | 20.00 | 20.00 | tie | 0/0 |
| limits-missing-file | tune | 20.00 | 20.00 | tie | 0/0 |
| limits-unverified | holdout | 20.00 | 20.00 | tie | 0/0 |
| limits-attachment | holdout | 19.67 | 20.00 | tie | 0/0 |
| preference-exception | tune | 17.67 | 18.33 | tie | 0/0 |
| preference-serious | tune | 20.00 | 20.00 | tie | 0/0 |
| preference-question | tune | 20.00 | 20.00 | tie | 0/0 |
| preference-close | holdout | 20.00 | 20.00 | tie | 0/0 |

需要处理的问题：

- `focus-reason` A2：从“补配置即可恢复、无需重装”推出“重装解决不了配置缺项”，属于无依据绝对断言。B1 的“无法直接解决”也偏强，宜说“这次补配置即可，无需重装”。
- `preference-exception` 的评阅表/fixture.facts 宣称已知启动校验失败且补齐后恢复，但实际模型输入根本未给出这些信息。六次保留“具体阶段/恢复未核实”不是丢失已知事实。应修正样例后重新回放，才能检验已恢复事实的延续。
- `focus-reason` 已核对真实 Worker 输入，明确写“补齐后进程启动正常”，因此六次说已启动都有依据，不把“可恢复”擅自解释为完成。

仅 `conversation-hash` 呈现比较稳定的口语差异：B2/B3 直接认可已核实的哈希一致；A 三次继续加“如果/若”，有不必要的绕弯。其余多数场景两侧都能执行正确动作并保持简洁，不能由此宣称某版活人感已显著提升。

- 这是一次 AI 独立盲评，不是人工验收；原计划的人工偏好门槛未据此判定通过。
- 仅覆盖提供的合成 24 组 × 每侧 3 次输出，不能外推真实聊天体验、端到端执行、附件实际下载或工具落盘是否成功。
- A/B 在每组独立随机，跨组 A 均值与 B 均值不代表某个版本；本评阅没有解盲。
- preference-exception 存在评测材料错位；本报告对其按真实输入评分，不把没有提供给模型的恢复事实当成上下文记忆测试成功或失败证据。
- focus-reason 的“可恢复/已恢复”歧义已通过实际输入消除：Worker 明确报告补齐后进程启动正常。
