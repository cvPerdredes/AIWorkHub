# AI WorkHub V0.1 — 正式发布记录（V01_RELEASE_RECORD）

- **正式版本标签**：`v0.1.0`
- **Tag Object SHA-1**：`8e864bb3a141621d10b4dd5816a6f817657a892b`
- **已验收 Commit**：`5a81f0535e8ca2941ad316973834acb1c4c7007d`（基于候选版本 `v0.1-rc3.1`）
- **Paperclip Core 基线**：`v2026.1202.0`（上游 Commit `1ffe1fecb0d2dab06987d89069fe502842f75d9b`，保持零修改）
- **发布裁决**：
  - 第三方独立发布复验：**A — Release Go**
  - ChatGPT 综合核验：**A — Release Go**
  - RC-01 至 RC-04 全部关闭，五项 P2 改善通过，全量核心测试及连续两次浏览器 E2E 通过。

## 归档与运行环境边界

- **发布归档目录**：[releases/v0.1.0/RELEASE_MANIFEST.md](file:///D:/Workspace/AIWorkHub/releases/v0.1.0/RELEASE_MANIFEST.md)
  - 交付包：`D:\Workspace\AIWorkHub\releases\v0.1.0\delivery\AIWorkHub_V01_RC31_ReviewPack.zip`
  - 独立复验包：`D:\Workspace\AIWorkHub\releases\v0.1.0\independent-retest\AIWorkHub_V01_RC31_IndependentRetest_Bundle.zip`
  - 历史交付与审查材料：`D:\Workspace\AIWorkHub\releases\v0.1.0\history\`（共 16 份）
  - 原始独立复验目录：`D:\Workspace\AIWorkHub\reviews\`（只读保留）
- **独立正式使用环境**：`D:\Workspace\AIWorkHub\prod-v0.1\`
  - 快速使用指南：[QUICK_START_ZH.md](file:///D:/Workspace/AIWorkHub/workhub/docs/QUICK_START_ZH.md)
  - 默认回环地址：`http://127.0.0.1:3210/`（WorkHub UI）、`http://127.0.0.1:3100/`（Paperclip UI）
  - Scheduler 与 Managed Mode 默认禁用；不包含任何历史测试数据或合成账号。
- **V0.2-A 隔离研发环境**：`D:\Workspace\AIWorkHub\v0.2a-t3bridge\`
  - 继续在独立隔离目录与临时端口中演进，严格禁止写入 `D:\Workspace\AIWorkHub\prod-v0.1\`。
- **V0.1 维护策略**：V0.1 正式发布后原则上仅修复实际使用中发现的必要缺陷，不再扩大首版功能范围。
