# 可选局域网 RTSP 分发

局域网客户端与 Web 预览共用正式监控桥的原画幅 H.264、源时间和隐私遮挡。此功能不创建检测器、不重复登录摄像头，也不读取实验统计。WebRTC、MSE 和 JPEG 预览不要求安装此组件。

使用 [MediaMTX v1.22.1](https://github.com/bluenviron/mediamtx/releases/tag/v1.22.1) 的 Linux amd64 发行包。核验解包后的 `mediamtx` SHA-256 为 `dba1aa55962ef70e9bfbed3d4c51cdb2121a289482461a098df48ee1fdc90acf`，将程序和上游许可证放在部署账号的 `~/.local/share/nfc-lan-rtsp/`，程序权限 0700。使用仓库中的 [用户服务单元](nfc-lan-rtsp.service)，不引用工作树或临时发布目录。

部署账号在独占的 `~/.config/nfc-lan-rtsp/` 保存权限为 0600 的 `mediamtx.yml` 和 `grant.json`。MediaMTX 仅监听指定内网地址，启用客户端身份验证、限制可读路径，使用 RTSP over TCP。账号、密码及实际监听地址只写现场配置，不提交仓库。现有配置迁移时保留原授权，不重新签发或扩大权限。

`grant.json` 绑定已有工作台监控配对及获准来源，例如：

```json
{"binding":"已有监控配对ID","sources":{"door":"camera-a","area":"camera-b"}}
```

在正式监控用户服务中设置 `MONITOR_LAN_RTSP_GRANT=%h/.config/nfc-lan-rtsp/grant.json`。当前分发支持 `door` 和 `area` 两个既有机位；每路仍必须在监控 `--allow-channel`、工作台配对和独立分发授权中同时存在。计划变化、撤权或换绑后停止原会话，不能靠保留旧凭据继续取流。

MediaMTX 对应路径的源为 `unix+mpegts:///run/user/实际UID/nfc-lan-rtsp/door.sock` 和 `area.sock`。启用 `sourceOnDemand: true`，启动等待 12 秒、末位读者离开后 4 秒释放源，关闭录像和无用的 HTTP 管理、其他媒体协议及调试出口。现场配置不应从开发环境自动生成真实授权。

验证已授权客户端读取到实际源分辨率、无读者时释放订阅、错误凭据拒绝，以及撤销授权后现有会话终止。
