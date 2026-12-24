# dsh-run

DeepSeek Harness Web 对话顶栏极简运行插件：自动检测当前工作区应用类型，在 macOS 自带 **Terminal.app** 中启动 / 重启 / 停止，实时查看终端输出。

## 特性

- **顶栏紧凑胶囊**：挂在对话区顶部工具栏（不占右侧栏），直接显示状态圆点、应用名和 ▶ / ↻ / ■ 快捷按钮；点击应用名展开下拉面板切换模块或修改启动命令。
- **自动检测**：识别 Spring Boot (Maven 单/多模块、Gradle)、Node.js (`pnpm` / `yarn` / `bun` / `npm`)、Python (Django / FastAPI / Flask / 普通脚本)、Go、Rust；根目录无匹配时会扫描一级子目录。
- **可视化终端**：通过 AppleScript 打开 macOS 自带 `Terminal.app`；若已有打开窗口，会尝试 `⌘T` 在现有窗口开新标签页运行。
- **优雅降级**：若尚未授予 macOS「辅助功能」权限导致 `⌘T` 被拦截，会自动回退为新建 Terminal 窗口并提示。
- **启动 / 重启 / 停止**：PID 记录在系统临时目录（不污染项目目录），停止时向进程树发送 `SIGTERM`，超时后 `SIGKILL`。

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
