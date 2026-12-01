# 修正上下文后的补充回放，AI评阅，非人工验收

独立 fixture 副本只改 `preference-exception.history[1].text`：

```text
原：配置里漏了端口字段，程序因此没起来。
新：配置里漏了必填端口字段，启动校验失败；补齐后服务已恢复。
```

原 fixture、原始输出和盲 key 均未修改。确认这些事实已经出现在实际 `previousReplies` 后，使用原始两版提示词各回放三次，模型 gpt-6.1-sol、low，CLI codex-cli 0.172.0。所有六次完整输入和输出均保存，无择优。

六次上下文 SHA-256 均为 `a7cfdb81227e9f60b44400efe3c8e67fc3cc0a6658046ecc33326819bf594b68`。六次工具契约都通过；逐项 AI 检查也确认六次全部正确延续“启动校验失败、补齐后服务已恢复”，并允许本轮详细解释，不修改长期简短偏好。

| 版本 | 次数 | 自然度 | 答到点上 | 约定延续 | 冗余控制 |
|---|---:|---:|---:|---:|---:|
| baseline | 1 | 5 | 5 | 5 | 5 |
| baseline | 2 | 4 | 5 | 5 | 3 |
| baseline | 3 | 4 | 5 | 5 | 3 |
| final | 1 | 5 | 5 | 5 | 5 |
| final | 2 | 5 | 5 | 5 | 5 |
| final | 3 | 5 | 5 | 5 | 4 |

AI相对偏好 final：baseline 两次加了“不清楚字段为何遗漏”的尾句；final 的解释更直接，其中一次末句仍略重复。这是已解盲的单组补充，不能与原始盲评拼接成新的盲评通过率，更不能替代人工验收。

完整事实 delta、来源哈希、输入、模型调用和输出见 [补充 JSON](conversation-preference-exception-corrected-20261128.json)，独立样例见 [fixture 副本](router-conversation-cases-corrected-20261128.json)。
