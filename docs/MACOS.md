# macOS 与 MacPlay 后端

WinPlay 的主界面可以运行在 macOS 上，并复用 MacPlay 的接收管线，而不是把 Windows 原生桥接直接搬到 macOS。

## 适用范围

- macOS 14 或更新版本。
- Node.js 24 与现有 Electron 依赖。
- MacPlay 1.2.4 或更新版本。建议使用 1.3.2。

标准 macOS 用户仍可直接使用独立的 [MacPlay](https://github.com/Roylyl/MacPlay) 应用。本文说明的是 WinPlay 仓库内的开发与集成方式。

## 启动

拉取并校验官方 MacPlay 运行库：

```sh
npm run macplay:fetch
```

然后启动 WinPlay：

```sh
npm run build:engine
npm start
```

如果没有执行 `macplay:fetch`，WinPlay 会依次查找：

1. `WINPLAY_MACPLAY_APP` 或 `MACPLAY_APP` 指定的应用。
2. `.cache/macplay-runtime/` 内由 `macplay:fetch` 缓存的版本。
3. `~/Applications/MacPlay.app`。
4. `/Applications/MacPlay.app`。

未找到兼容运行库时，应用仍可打开界面和离线台架，但实时接收按钮会被禁用。

## 接收端后端

“连接 → 接收端后端”提供三个选择：

- `自动（按系统选择）`：Windows 使用原生 WinPlay 接收端，macOS 使用 MacPlay 接收端。
- `Windows原生接收端`：只在 Windows 主机上可运行。
- `MacPlay接收端（macOS）`：只在安装了兼容 MacPlay 运行库的 macOS 主机上可运行。

后端按主机能力启用，不能在一台机器上直接运行另一平台的原生接收端。切换后端前必须停止接收；切换后重新加载界面，下一次启动接收会使用新的后端。若保存了来自另一系统的显式后端，选择“自动”即可恢复当前主机原生后端。

## 管线边界

Electron 主进程负责连接设置、状态、窗口和系统设置入口。实时接收由 `MacPlayReceiver` 负责：

- `MacPlayBackend` 把 WinPlay 设置转换为无密码的 `session-settings.json`。
- Wi-Fi 密码通过 stdin 传入接收进程，不写入设置文件或日志。
- `MacPlayReceiver` 启动 `livi-helperd`、mDNS、CarPlay 控制协议和 GStreamer 音视频窗口。
- 接收进程通过 stdout 输出 NDJSON 状态；WinPlay 将其映射为现有连接状态、错误、重连和“显示画面”操作。
- 认证材料和 pairing identity 保存在 WinPlay 的 `data/macplay` 目录。首次启动会从 MacPlay 运行库复制内置认证材料；用户导入的配套文件优先。

CarPlay 画面由 MacPlay 的原生 GStreamer 窗口显示，不嵌入 Electron 页面。

## 可用能力

| 能力 | macOS 行为 |
| --- | --- |
| 有线 CarPlay | 由 MacPlay 管线自动检测 USB，并在启动后等待 iPhone |
| 无线 CarPlay | 选择现有局域网，填写 iPhone 所用 Wi-Fi 的 SSID、密码和信道 |
| 蓝牙设备列表 | 读取 macOS 已配对的 Apple 手机设备 |
| 网络接口 | 读取 Wi-Fi 与以太网接口、IPv4 和链路本地 IPv6 |
| 读取 Wi-Fi 名称 | 受 macOS 定位权限限制；读取失败时手动填写 |
| 读取 Wi-Fi 密码 | 不从系统向 WinPlay 暴露，需手动填写 |
| 系统媒体、Win32 显示器枚举、实时场景台架 | 仅 Windows |
| 移动热点模式 | macOS 不使用 Windows 移动热点，界面会固定为现有局域网 |

首次无线连接前，需要先在“系统设置 → 蓝牙”中完成 Mac 与 iPhone 的配对。网络必须允许两台设备互访；企业 802.1X、访客网络和设备隔离可能导致失败。

## 故障排查

- 提示“未找到 MacPlay 运行时”：执行 `npm run macplay:fetch`，或把兼容的 `MacPlay.app` 放入 `~/Applications` 或 `/Applications`。
- USB 一直等待：解锁 iPhone，重新插线，并在 iPhone 上确认信任。
- 无法读取 Wi-Fi 名称：手动填写 SSID、密码和信道；网络接口仍可从“无线网络”页选择。
- 蓝牙列表为空：在系统蓝牙设置中完成配对，保持 iPhone 蓝牙开启后点击“刷新iPhone列表”。
- 接收进程退出：查看“关于 → 最近日志”，其中会保留 MacPlay 管线映射后的安全诊断信息。

`.cache/` 和 MacPlay 应用不提交到仓库；其源码与第三方组件继续适用各自许可证。
