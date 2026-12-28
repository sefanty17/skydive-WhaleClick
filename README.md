<p align="center">
  <img src="docs/images/harbor.png" width="100%" alt="像素蓝鲸在日落的灯塔前追逐鼠标指针">
</p>

<h1 align="center">skydive-WhaleClick</h1>
<p align="center"><strong>把鼠标交给「大肥鱼」，一条会操作电脑的像素蓝鲸。</strong></p>
<p align="center">
  <a href="#看它动手">实机演示</a>　·　
  <a href="#先试试手感">角色预览</a>　·　
  <a href="docs/windows.md">Windows 安装指南</a>　·　
  <a href="#使用与隐私">使用与隐私</a>　·　<a href="#开源许可">Apache 2.0</a>
</p>

## 看它动手

桌面上有两张照片。你告诉它「把日落那张照片拖进收藏夹」，它游向那片橘色的天空，用鼻尖顶住照片，拖到文件夹，再松开。

![像素蓝鲸在本地测试相册中拖动日落照片，页面随后显示已收藏](docs/images/collect-sunset.gif)

<sub>Windows 实机演示 · 使用专门搭建的测试相册，剪短了等待时间，并为移动过程补帧。</sub>

你可以打字，也可以点一下麦克风。MiniSkydive 根据当前屏幕决定下一步，蓝鲸把鼠标和键盘动作演给你看。执行点击时，程序会先确认鼻尖到达了目标。

| 想做什么 | 可以这样说 | 看看它怎么做 |
| --- | --- | --- |
| 整理清单 | 「勾选相机和充电宝，再加上防晒霜。」 | 游到复选框旁逐个点击，打开像素键盘输入文字。 |
| 分摊房费 | 「房费 1266 元，四个人平分，用计算器算一下。」 | 打开计算器，输入算式，得到每人 316.5 元。 |
| 标出重点 | 「用红圈标出页面上的总价。」 | 伸出小画笔，沿着目标画圈。 |

## 先试试手感

安装 Git 和 Node.js 24，在准备放置项目的目录中执行以下命令。已有源码的用户可以从项目根目录直接运行最后两条命令。

```powershell
git clone https://github.com/sefanty17/skydive-WhaleClick.git
cd skydive-WhaleClick
npm ci
npm run dev
```

打开 [本地预览](http://127.0.0.1:1420)。点一下蓝鲸，按住拖动它，或者右键让它休息一会儿。浏览器预览只展示界面和角色动作。

想让它真正操作鼠标和键盘？请按 **[Windows 桌面版安装指南](docs/windows.md)** 准备本地语音识别、MiniSkydive 和自己的 DeepSeek API 密钥。

## 使用与隐私

> [!IMPORTANT]
> 桌面版能执行真实的鼠标和键盘操作。启动前请移开主屏上的敏感内容。模型请求会将主屏画面和任务内容发给 DeepSeek，并可能产生费用。

- **麦克风默认关闭。** 开启后可连续说话，语音在本机识别。监听期间，屏幕变化也可能触发模型请求。
- **随时接管。** 点击停止按钮中止任务。已执行的操作不会自动撤销，离开时请关闭麦克风。
- **本机记录。** 会话文字、事件和截图保存在 `本地运行/MiniSkydive历史/`。请勿把运行目录、凭据和历史记录提交到仓库。

## 想看看它怎么游？

从 [蓝鲸的点阵与姿势](src/characters/pixel-whale/) 开始，接着看 [鼻尖如何对准目标](src/body.ts) 和 [动作与原生执行器如何衔接](scripts/animation_executor.py)。桌面窗口与输入区域由 [Tauri 客户端](src-tauri/src/) 管理。

修改前端后，可运行 `npm test` 和 `npm run build` 检查交互逻辑、类型与构建结果。

## 开源许可

本项目的原创软件代码采用 [Apache License 2.0](LICENSE) 发布。欢迎使用、修改和分发。再发布时请附上许可证、保留适用声明，并标明你修改过的文件。项目来源及素材说明见 [NOTICE](NOTICE)。

### 上游与素材

- 原生会话及 Windows 执行器依赖 [MiG-NJU/MiniSkydive 固定提交](https://github.com/MiG-NJU/MiniSkydive/tree/3979e60fe35ad90b97a7f3c2ac1d9ec3cab85453)，按其 [Apache 2.0 许可](https://github.com/MiG-NJU/MiniSkydive/blob/3979e60fe35ad90b97a7f3c2ac1d9ec3cab85453/LICENSE) 单独获取。适配代码位于 `scripts/`、`src/` 和 `src-tauri/`。
- 语音准备脚本单独获取 [SenseVoice 模型](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17) 和 [Silero VAD](https://github.com/snakers4/silero-vad)。各外部依赖、模型和品牌权利分别归其权利人所有。
- 大肥鱼的像素造型和应用图标参考 DeepSeek 鲸鱼标识。本项目由社区独立开发，未获 DeepSeek 官方授权或背书。代码许可证不授予第三方商标、标识或美术素材的权利。复用这些形象前，请单独确认相应授权。
