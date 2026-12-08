# AI WorkHub V0.1 生产环境双击启动器模板 (`scripts/prod-launchers/`)

本目录保存与生产运行目录 `D:\Workspace\AIWorkHub\prod-v0.1\` 一致的 Windows 双击 `.bat` 入口模板（UTF-8 无 BOM + CRLF + `chcp 65001 >nul` + 执行结束 `pause` 防闪退）：

- `一键启动AIWorkHub.bat`：未初始化 Owner 时引导先运行初始化；就绪后自动打开 `http://127.0.0.1:3210/`。
- `一键关闭AIWorkHub.bat`：安全停止 WorkHub 与 Paperclip 并核验端口释放。
- `查看运行状态.bat`：展示运行状态、生命周期、端口监听与数据/日志目录。
- `一键备份数据.bat`：交互式隐藏输入 Owner 密码执行双端配对备份与交叉校验。
- `首次初始化账号.bat`：交互式创建或更新 Owner 账号密码（不接收明文命令行参数）。

> 自动化/脚本测试时，可临时设置环境变量 `WORKHUB_BAT_NO_PAUSE=1` 跳过结尾 `pause`，或设置 `WORKHUB_BAT_NO_BROWSER=1` 跳过自动弹窗打开浏览器；人工双击使用时默认均开启。
