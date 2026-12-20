"""仅供签发端在完成同主体核实后执行。输入设备导出的公开证书摘要及归属摘要。"""

import argparse
from pathlib import Path

from plaza_mqtt import Identity, Route

from .config import digest
from .issuer import issue, publish


def main() -> None:
    """设备上导出公开绑定摘要，发放端另行核验双方后签名。"""
    cli = argparse.ArgumentParser()
    cmds = cli.add_subparsers(dest="action", required=True)
    public = cmds.add_parser("export")
    public.add_argument("device", type=Path)
    public.add_argument("pin", type=Path)
    public.add_argument("owner")
    public.add_argument("--local", action="store_true")
    sign = cmds.add_parser("issue")
    sign.add_argument("key", type=Path)
    sign.add_argument("first")
    sign.add_argument("second")
    sign.add_argument("output", type=Path)
    refresh = cmds.add_parser("publish")
    refresh.add_argument("issuer", type=Path)
    refresh.add_argument("output", type=Path)
    args = cli.parse_args()
    if args.action == "export":
        identity = Identity.load(
            args.device, args.pin, Route(args.pin, local=args.local).host
        )
        print(digest(identity.peer.certificate) + "/" + digest(args.owner))
    elif args.action == "publish":
        publish(args.issuer, args.output)
    else:
        issue(args.key, args.first, args.second, args.output)


if __name__ == "__main__":
    main()
