"""P2-R1 双节点隔离验收的临时身份。只在新建的私有目录初始化本地签发端。

使用正式的离线激活流程，两个节点在启动前均无配对记录。脚本不访问真实账户。
"""

import sys
from pathlib import Path

from plaza_mqtt import Account, enroll, generate


def prepare(root: Path) -> None:
    """生成两个 localhost 专用节点和相应的一次性 Mosquitto 口令输入。

    :param root: 由无特权测试入口创建且在退出时完整清理的目录。
    """
    issuer = root / "issuer"
    pool = root / "accounts.csv"
    generate(pool)

    def issue(*args: str | Path) -> None:
        """执行当前阶段的签发操作，失败时禁止进入下一步。

        :param args: 命令名与本机的临时路径。
        """
        if enroll([str(arg) for arg in args]):
            raise RuntimeError("隔离签发失败")

    issue("init", issuer, pool, "localhost")
    pool.unlink()
    with (root / "passwords").open("x", encoding="ascii") as file:
        for side in ("A", "B"):
            node = root / side
            activation = node / "activation.bin"
            issue("request", node, "localhost")
            issue("issue", issuer, node / "request.json", activation)
            issue("activate", node, issuer / "issuer.pub", activation)
            account = Account.read(node / "account.json")
            file.write(f"{account.username}:{account.password}\n")
    issue("status", issuer, root / "status.bin")


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
