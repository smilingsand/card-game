# 阶段执行记录

## 当前入口

| 目录/文件                                 | 状态                                                          | 用途                                                            |
| ----------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| [P1](P1/README.md)                        | 历史完成                                                      | 单人本地掼蛋 MVP 的任务、测试、发布与收口证据。                 |
| [P2](P2/README.md)                        | 已完成；P2.7 Production 已人工验收                            | 移动/PWA、normal-vNext 产品策略和发布记录。                     |
| [P2.5](P2.5/tasks.md)                     | 历史归档，已撤销                                              | expert-24 路线的可恢复 Git 历史；不是执行入口。                 |
| [P7](P7/README.md)                        | P7-00 至 P7-23 已验收；2026-08-27 已完成 Preview/Production | normal-vNext 的公开信息策略升级；不恢复 P2.5。                  |
| P8（`proj-info/claude/`，本地文档） | 已启用；2026-12-23 用户试玩一轮，反馈已修正 | 新策略 `tactical-v1` 取代 normal-vNext，用于单机、联机和提示。 |
| P9（`proj-info/claude/`，本地文档） | 2026-12-25 合并上线 | 更强的 `tactical-v2`；牌桌可选 v2 或 v1。 |
| [P3](P3/README.md)                        | 本地多人已完成 P3-01 至 P3-10；P3-11 由 `docs/multiplayer-acceptance.md` 取代并已通过（2026-12-24），P3-12 未启动 | 权威多人后端仅限本地 Vite/Miniflare/SQLite 联调，尚未公网部署。 |
| [P1-P3 执行计划](P1-P3-execution-plan.md) | 当前总表                                                      | 唯一的跨阶段依赖、状态和验收门槛来源。                          |

## 当前产品与版本

- 产品策略默认 `tactical-v2`，可选原版 `tactical-v1`；normal-vNext 只作离线对照和兜底，normal-v1 仅作离线历史对照。
- P2.7 - normal-vNext 策略稳定化已在本地和 GitHub 版本化，并于 2026-07-23 部署到 Vercel Production；正式入口为 `https://card-game-wentop.vercel.app/`，用户已完成试玩并确认验收。
- P7-23 和单人发布开关已随 P7 Production 发布；根目录 `settings.ini` 默认禁用多人入口。GitHub 自动部署已启用：推送 `main` 会更新 Production。
- 多人模式的验收标准见 `docs/multiplayer-acceptance.md`；P3-12 的公网部署仍未获得启动条件。

## 维护规则

- 新任务只从总表中依赖已满足、状态为 `not_started` 的条目启动。
- 每个活动阶段至少维护 README、tasks、test-matrix 和 release。
- 历史阶段不重写原始证据；后续结论写入当前发布记录、ADR 或交接说明。
- P2.5 恢复必须先新增 ADR、重新评审并完成人工 Preview 验收。
