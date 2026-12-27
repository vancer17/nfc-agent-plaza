"""离线核对虚拟摄像头的 ONVIF Media1/Media2 只读查询和取流边界，不接触真实视频。"""

import unittest
from dataclasses import replace
from ipaddress import IPv4Network
from xml.etree import ElementTree as ET

from scripts.monitor.onvif.media import MEDIA1, MEDIA2, respond
from scripts.monitor.onvif.model import Device

_TT = "http://www.onvif.org/ver10/schema"
_NS = {"trt": MEDIA1, "tr2": MEDIA2, "tt": _TT}


def query(device: Device, ns: str, operation: str, **params: str) -> ET.Element:
    """组装已经过 SOAP 层解包的媒体请求，解析实际序列化后返回的 XML。"""
    request = ET.Element(f"{{{ns}}}{operation}")
    for name, value in params.items():
        ET.SubElement(request, f"{{{ns}}}{name}").text = value
    return ET.fromstring(ET.tostring(respond(device, request)))


class MediaTests(unittest.TestCase):
    """两台独立机位用同一台主机的不同路径，均不暴露内部别名。"""

    def setUp(self) -> None:
        """准备合法的模拟设备及非默认媒体端口，以覆盖地址硬编码错误。"""
        self.door = Device(
            "door",
            "入口 & <通道>",
            "192.168.30.9",
            18081,
            "12345678-e89b-12d3-a456-426614174000",
            (IPv4Network("192.168.30.0/24"),),
            rtsp_port=9554,
        )
        self.area = replace(
            self.door,
            camera="area",
            name="室内",
            port=18082,
            uuid="12345678-e89b-12d3-a456-426614174001",
        )

    def test_media1_uses_single_source_and_h264(self) -> None:
        """旧式配置使用 tt: 元素，GetProfile 与 GetProfiles 给出相同的视频来源。"""
        (profile,) = query(self.door, MEDIA1, "GetProfiles").findall(
            "trt:Profiles", _NS
        )
        self.assertEqual(
            profile.findtext("tt:Name", namespaces=_NS), "入口 & <通道> H264"
        )
        token = profile.attrib["token"]
        details = query(self.door, MEDIA1, "GetProfile", ProfileToken=token)
        self.assertEqual(details[0].attrib, profile.attrib)
        sources = query(self.door, MEDIA1, "GetVideoSources")
        self.assertEqual(
            profile.findtext(
                "tt:VideoSourceConfiguration/tt:SourceToken", namespaces=_NS
            ),
            sources[0].attrib["token"],
        )
        self.assertEqual(
            sources.findtext("trt:VideoSources/tt:Framerate", namespaces=_NS), "20"
        )
        self.assertEqual(
            profile.findtext(
                "tt:VideoEncoderConfiguration/tt:Encoding", namespaces=_NS
            ),
            "H264",
        )
        request = ET.fromstring(f"""<trt:GetStreamUri xmlns:trt="{MEDIA1}" xmlns:tt="{_TT}">
            <trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream>
            <tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>
            <trt:ProfileToken>{token}</trt:ProfileToken></trt:GetStreamUri>""")
        answer = respond(self.door, request)
        self.assertEqual(
            answer.findtext("trt:MediaUri/tt:Uri", namespaces=_NS),
            "rtsp://192.168.30.9:9554/door/h264",
        )
        request.find(".//tt:Stream", _NS).text = "RTP-Multicast"
        with self.assertRaises(ValueError):
            respond(self.door, request)

    def test_media2_profile_selection_and_streams(self) -> None:
        """Media2 无 Type 时只列名称和令牌，按需取回指定配置，两个编码共用同一来源。"""
        brief = query(self.area, MEDIA2, "GetProfiles")
        self.assertEqual(len(brief), 2)
        self.assertIsNone(brief.find("tr2:Profiles/tr2:Configurations", _NS))
        profiles = query(self.area, MEDIA2, "GetProfiles", Type="All")
        sources = profiles.findall(".//tr2:VideoSource/tt:SourceToken", _NS)
        self.assertEqual([s.text for s in sources], ["area", "area"])
        for profile, codec in zip(profiles, ("h264", "h265"), strict=True):
            token = profile.attrib["token"]
            one = query(
                self.area, MEDIA2, "GetProfiles", Token=token, Type="VideoEncoder"
            )
            self.assertEqual(len(one), 1)
            self.assertIsNone(one.find(".//tr2:VideoSource", _NS))
            enc = one.find(".//tr2:VideoEncoder", _NS)
            self.assertEqual(enc.findtext("tt:Encoding", namespaces=_NS), codec.upper())
            self.assertEqual(
                enc.findtext("tt:Resolution/tt:Width", namespaces=_NS), "1920"
            )
            configs = query(
                self.area, MEDIA2, "GetVideoEncoderConfigurations", ProfileToken=token
            )
            self.assertEqual(
                [c.attrib["token"] for c in configs], [enc.attrib["token"]]
            )
            uri = query(
                self.area, MEDIA2, "GetStreamUri", ProfileToken=token, Protocol="RTSP"
            )
            self.assertEqual(
                uri.findtext("tr2:Uri", namespaces=_NS),
                f"rtsp://192.168.30.9:9554/area/{codec}",
            )

    def test_rejects_invalid_tokens_and_transports(self) -> None:
        """拒绝跨设备、重复、任意路径令牌、旧版的 H.265 请求和未提供的传输协议。"""
        for ns, token, protocol in (
            (MEDIA1, "door-h265", "RTSP"),
            (MEDIA2, "area-h264", "RTSP"),
            (MEDIA2, "../door/h264", "RTSP"),
            (MEDIA2, "door-h264", "RtspMulticast"),
            (MEDIA2, "door-h264", "RtspsUnicast"),
            (MEDIA2, "", "RTSP"),
        ):
            with (
                self.subTest(ns=ns, token=token, protocol=protocol),
                self.assertRaises(ValueError),
            ):
                query(
                    self.door, ns, "GetStreamUri", ProfileToken=token, Protocol=protocol
                )
        duplicate = ET.Element(f"{{{MEDIA1}}}GetStreamUri")
        for _ in range(2):
            ET.SubElement(duplicate, f"{{{MEDIA1}}}ProfileToken").text = "door-h264"
        with self.assertRaises(ValueError):
            respond(self.door, duplicate)
        with self.assertRaises(ValueError):
            query(
                self.door,
                MEDIA2,
                "GetVideoEncoderConfigurations",
                ConfigurationToken="area-encoder-h265",
            )

    def test_capabilities_are_read_only(self) -> None:
        """能力和源列表不宣告快照、组播、音频等未接入功能，写入操作不分发。"""
        for ns in (MEDIA1, MEDIA2):
            cap = query(self.area, ns, "GetServiceCapabilities")[0]
            self.assertEqual(cap.attrib["SnapshotUri"], "false")
            self.assertEqual(
                cap.find(f"{{{ns}}}StreamingCapabilities").attrib["RTPMulticast"],
                "false",
            )
            self.assertEqual(
                len(query(self.area, ns, "GetAudioSourceConfigurations")), 0
            )
            for method in (
                "SetVideoEncoderConfiguration",
                "GetSnapshotUri",
                "CreateProfile",
            ):
                with self.assertRaises(NotImplementedError):
                    query(self.area, ns, method)
