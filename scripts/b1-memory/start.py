"""在本地启动一个仅服务当前试点门店的 ReMe，密钥通过进程环境传入。"""
import hashlib
import os
from pathlib import Path
import secrets
import sys
from dotenv import dotenv_values

root = Path(__file__).resolve().parents[2]
config = {**dotenv_values(root / ".env.local"), **os.environ}
shop = config.get("B1_REME_SHOP_ID")
if not shop:
    raise SystemExit("请显式配置 B1_REME_SHOP_ID 所属门店")
data = Path(config.get("SHOP_DATA_DIR") or root / ".shop-data").resolve()
workspace = data / "reme" / hashlib.sha256(shop.encode()).hexdigest()
workspace.mkdir(parents=True, exist_ok=True, mode=0o700)
os.umask(0o077)
token = workspace / ".access"
if not token.exists():
    with token.open("x") as stream:
        stream.write(secrets.token_hex(32))
os.environ.update({
    "LLM_BACKEND": "openai",
    "LLM_API_KEY": config.get("B1_REME_LLM_KEY") or config["ALIBABA_API_KEY"],
    "LLM_MODEL_NAME": config.get("B1_REME_LLM_MODEL") or config.get("B1_LLM_MODEL") or config["A1_LLM_MODEL"],
    "LLM_BASE_URL": config.get("B1_REME_LLM_URL") or config["A1_LLM_BASE_URL"],
    "REME_API_TOKEN": token.read_text().strip(),
    "TZ": "Asia/Shanghai",
})
port = int(config.get("B1_REME_PORT", "2379"))
bin_path = str(Path(sys.executable).with_name("reme"))
os.chdir(workspace)
os.execv(bin_path, [bin_path, "start", f"workspace_dir={workspace}", "service.host=127.0.0.1", f"service.port={port}",
                    'jobs.auto_memory.steps=[{"backend":"auto_memory_step"}]', "service.mcp_enabled=false", "jobs.dream_cron.enabled=false", "jobs.resource_watch_loop.enabled=false",
                    "components.as_llm.default.parameters.max_tokens=3072", "components.agent_wrapper.default.react_config.max_iters=8"])
