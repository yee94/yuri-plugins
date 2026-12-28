# Yuri Fluid Glow

在 Yuri Native 桌面窗口顶部绘制 WGSL 流体光晕，沿用当前主题和拼豆动画设置。需要支持 `shader` 和 `overlay` 装饰图层的 Yuri Native 桌面版本（从 `0.4.7-beta.24` 起）。宿主无法渲染 Shader 时显示静态渐变。

## 安装

将以下条目合并到 Yuri 所连接 OpenCode V2 服务的全局 `opencode.jsonc`，然后在 Yuri 的插件设置中重新加载插件。

```jsonc
{
  "plugins": [
    {
      "package": "yuri-fluid-glow",
      "options": { "speed": 0.27, "intensity": 1, "height": 33 }
    }
  ]
}
```

使用默认参数时也可以直接添加 `"yuri-fluid-glow"`。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `speed` | `0.27` | 流速，范围 `0–2`。设为 `0` 时显示静态光晕。 |
| `intensity` | `1` | 光晕强度，范围 `0–1.5`。设为 `0` 时停用整项装饰。 |
| `height` | `33` | 光晕覆盖的窗口高度百分比，范围 `10–100`。 |

停用时，在 Yuri 插件设置中关闭该插件，或从配置中移除对应条目并重新加载。

## 许可

本包沿用 [Elastic License 2.0](LICENSE)。着色器改编来源及第三方许可见 [NOTICE](NOTICE)。
