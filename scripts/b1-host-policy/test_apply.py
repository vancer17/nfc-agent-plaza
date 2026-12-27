"""从固定补丁的上下文构造最小文件，验收安装、旧策略升级和回滚。仅操作临时目录。"""
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import unittest

from apply import POLICY, UPGRADE, TARGETS, patch, plan


def upstream(root: Path):
    """用补丁涉及的原文片段代替完整的上游安装。"""
    for part in POLICY.read_text().split("--- a/")[1:]:
        target = root / part.splitlines()[0]
        lines = []
        for line in part.splitlines(keepends=True)[2:]:
            if line.startswith("@@ "):
                start = int(re.match(r"@@ -(\d+)", line)[1])
                lines.extend(["unchanged\n"] * (start - len(lines) - 1))
            elif line[0] in " -":
                lines.append(line[1:])
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("".join(lines))


class PolicyTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        upstream(self.root)
        self.prompt, self.tool = [self.root / path for path in TARGETS]
        self.original = self.contents()

    def contents(self):
        return self.prompt.read_bytes(), self.tool.read_bytes()

    def run_plan(self, restore=False):
        before = self.contents()
        steps = plan(self.root, restore)
        self.assertEqual(before, self.contents())
        for diff, reverse in steps:
            patch(self.root, diff, reverse, dry_run=False)
        self.assertFalse(plan(self.root, restore))

    def test_install_and_restore(self):
        self.run_plan()
        prompt = self.prompt.read_text()
        self.assertIn("完整回答最初的经营问题", prompt)
        self.assertIn("本轮不再追问", prompt)
        self.assertIn("不得展示内部文件名", prompt)
        self.assertIn("b1_store", prompt)
        self.assertIn("没有固定的领域工作流", prompt)
        self.assertNotIn("第一个 skill 动作必须是", prompt)
        self.assertNotIn("数据任务必须由 SKILL 驱动", prompt)
        self.assertNotRegex(prompt, "二至三句话|现在就结束本轮|仅剩的有限判断直接用几句")
        self.run_plan(restore=True)
        self.assertEqual(self.contents(), self.original)

    def test_upgrade_old_policy(self):
        self.run_plan()
        text = self.prompt.read_text().replace(
            "只有用户明确要求换用其他语言时才切换。",
            "只有用户明确要求换用其他语言时才切换。\n保留补丁范围外的本地设置。",
        )
        self.prompt.write_text(text)
        expected = self.contents()
        patch(self.root, UPGRADE, reverse=True, dry_run=False)
        self.assertIn("工具调用前的分析草稿也不进入进度说明", self.prompt.read_text())
        self.assertEqual(plan(self.root, False), [(UPGRADE, False)])
        self.run_plan()
        self.assertEqual(self.contents(), expected)

    def test_restore_old_policy(self):
        self.run_plan()
        patch(self.root, UPGRADE, reverse=True, dry_run=False)
        self.run_plan(restore=True)
        self.assertEqual(self.contents(), self.original)

    def test_reject_local_changes_before_upgrade(self):
        self.run_plan()
        patch(self.root, UPGRADE, reverse=True, dry_run=False)
        self.tool.write_text(self.tool.read_text().replace("Ask the merchant", "Custom instruction"))
        before = self.contents()
        with self.assertRaises(SystemExit):
            plan(self.root, False)
        self.assertEqual(before, self.contents())


if __name__ == "__main__":
    unittest.main()
