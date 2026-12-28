# 在 Windows 上运行桌面版

[返回项目首页](../README.md)　/　[使用与隐私](../README.md#使用与隐私)

## 运行环境

请在 D 盘的干净目录中使用 Windows x64、PowerShell、Git、Python 3.13 x64（含 Tk）、Rust MSVC 工具链、Visual Studio C++ 构建工具及 WebView2。历史路径要求 D 盘。安装 Node.js 24，在项目根目录运行 `npm ci`。如果开着网页预览，先关闭它，避免占用端口 1420。

## 准备依赖

在根目录首次运行下列命令，单独下载官方 MiniSkydive、Python 依赖与本地语音模型。保留官方提交及配置原样，语音准备脚本会将独立版本的 sherpa-onnx 放入项目私有路径。

```powershell
$upstream = '.work/miniskydive-source-review'
$revision = '3979e60fe35ad90b97a7f3c2ac1d9ec3cab85453'
git init $upstream
git -C $upstream config core.autocrlf false
git -C $upstream fetch --depth 1 https://github.com/MiG-NJU/MiniSkydive.git $revision
git -C $upstream checkout --detach $revision
if ((git -C $upstream rev-parse HEAD) -ne $revision) { throw '请检查上游版本' }

py -3.13 -m venv .work/venv
$python = (Resolve-Path .work/venv/Scripts/python.exe).Path
& $python -m pip install httpx numpy onnxruntime pillow pydantic python-multipart sounddevice starlette uvicorn websockets pywin32 psutil
& $python -B scripts/prepare_voice.py
```

## 启动应用

每次在新的 PowerShell 窗口运行时设置 `PERCH_PYTHON`。下面会提示输入自己的 DeepSeek 密钥，只保留在当前进程环境及子进程中。原有凭据逻辑优先读取当前项目的 `.work/perch-local/deepseek.dpapi`，其次是 `DEEPSEEK_API_KEY`，最后可能读取用户目录中的 `.dsh/.credentials.yaml`。请先核对将使用的账号。

```powershell
$env:PERCH_PYTHON = (Resolve-Path .work/venv/Scripts/python.exe).Path
$key = Read-Host 'DeepSeek API Key' -AsSecureString
$env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', $key).Password
try { npm run tauri -- dev } finally { Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue }
```

本项目按源码目录加载 Python 桥接脚本和依赖，单独复制生成的 exe 无法完整运行。不要提交密钥、语音模型、历史数据、桌面截图或运行目录。

## 第一次试用

1. 在空白记事本里放好光标，移开含私人内容的其他窗口。
2. 在桌宠输入框里输入「在记事本里输入 你好，海洋」，按 Enter 发送。
3. 看看文字有没有出现在记事本里。需要中止时点击停止按钮。结束后关闭麦克风。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| 浏览器预览显示未连接 | 预览仅提供界面与角色互动。要操作桌面，需要按上面的步骤启动桌面版。 |
| 提示端口 1420 被占用 | 回到之前启动网页预览的终端，按 Ctrl+C 停止预览后再试。 |
| 找不到 Python 或上游模块 | 确认当前终端设置了 `PERCH_PYTHON`，并检查 `.work/miniskydive-source-review/src` 是否存在。 |
| 麦克风不可用 | 确认本地语音资源已准备好。也可以先用文字下达指令。 |
