# 门店现场照片核对

B1 使用 Qwen-MM-Plugins 的 `grounding` 和 `ocr` 实际处理会话内的归一化图片。固定版本见 `requirements.txt`，上游为 [QwenLM/Qwen-MM-Plugins](https://github.com/QwenLM/Qwen-MM-Plugins)，采用 Apache-2.0。部署到新机器时可在运行 Next.js 的账户下执行：

```sh
python3 -m venv ~/.local/share/nfc-b1-vision/venv
~/.local/share/nfc-b1-vision/venv/bin/pip install -r scripts/b1-field-photo/requirements.txt
```

默认使用现有百炼地址及 `ALIBABA_API_KEY`，图片模型为 `qwen3-vl-plus`。可独立配置 `B1_VISION_MODEL`、`B1_VISION_API_KEY`、`B1_VISION_BASE_URL`、`B1_VISION_PYTHON`。切换独立端点时使用该端点自己的密钥。系统需要 ffmpeg 和 ffprobe。

拍摄与核查参考 [retail-marketing-skills](https://github.com/sushpadhye6789/retail-marketing-skills/tree/df46d0f12feffc546127645278178bae905ae6e5/skills/visual-merchandising)，保留的 MIT 许可和上游指南位于 `third-party/b1-retail-patrol`。核对促销物料时先确认本期活动标准和执行时间，再根据问题选择入口全景、标识或价格近照。只有照片时只能描述该拍摄视角的可见情况。归一化图片随会话存放，模型输出的文字和标框供使用者点击照片复核。
