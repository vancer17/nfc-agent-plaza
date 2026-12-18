#!/bin/bash
# 只移除本组件的程序和单元。绝不清理摄像头绑定、账户、配额覆盖或录像。
set -euo pipefail
app="${HOME:?}/.local/share/nfc-camera-edge"
units="$HOME/.config/systemd/user"
[[ -f "$app/camera_edge/__main__.py" && ! -L "$app" ]]
systemctl --user stop nfc-camera-authorize.service nfc-camera-edge.service
systemctl --user disable nfc-camera-edge.service
rm -f -- "$units/nfc-camera-edge.service" "$units/nfc-camera-authorize.service"
systemctl --user daemon-reload
rm -rf -- "$app"
