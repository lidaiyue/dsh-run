# dsh-run

DeepSeek Harness Web 对话顶栏极简运行插件：自动检测当前工作区应用类型，在 **macOS Terminal.app** 或 **Windows Terminal / PowerShell** 中启动 / 重启 / 停止，实时查看终端输出。

## 特性

- **顶栏紧凑胶囊**：挂在对话区顶部工具栏（不占右侧栏），直接显示状态圆点、应用名和 ▶ / ↻ / ■ 快捷按钮；点击应用名展开下拉面板切换模块或修改启动命令。
- **自动检测**：识别 Spring Boot (Maven 单/多模块、Gradle)、Node.js (`pnpm` / `yarn` / `bun` / `npm`)、Python (Django / FastAPI / Flask / 普通脚本)、Go、Rust；根目录无匹配时会扫描一级子目录；Windows 自动优先使用 `mvnw.cmd`、`gradlew.bat` 与 `python`。
- **跨平台可视化终端**：
  - **macOS**：通过 AppleScript 打开自带 `Terminal.app`；已有窗口时自动 `⌘T` 新开标签页（未授辅助功能权限时自动回退为新窗口），重启时复用空闲标签页。
  - **Windows**：优先通过 `wt.exe` 在 **Windows Terminal** 现有窗口中打开新标签页；未安装 Windows Terminal 时自动回退为独立的 PowerShell 控制台窗口。
- **启动 / 重启 / 停止**：PID 记录在系统临时目录（不污染项目目录）；macOS 向进程树发送 `SIGTERM`/`SIGKILL`，Windows 通过 `taskkill /T` 清理整棵进程树。

## 安装

```sh
dsh plugin --profile web add @lidaiyue/dsh-run
```

或从 GitHub 安装：

```sh
dsh plugin --profile web add https://github.com/lidaiyue/dsh-run
```

安装后手动重启 `dsh web` 并刷新浏览器即可。

## License

[MIT](LICENSE)
