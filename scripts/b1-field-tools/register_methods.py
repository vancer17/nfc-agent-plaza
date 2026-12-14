"""Install the two scoped B1 analysis methods into the existing QwenPaw agent."""
import argparse
import io
import json
import os
import uuid
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener
from zipfile import ZipFile, ZIP_DEFLATED


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", default="default")
    args = parser.parse_args()
    root = Path(__file__).parent / "methods"
    base = os.environ.get("B1_HOST_URL", "http://127.0.0.1:8766").rstrip("/") + "/api/skills/agents/" + args.agent
    client = build_opener(ProxyHandler({}))
    token = os.environ["QWENPAW_DATA_API_TOKEN"]

    def request(path="", method="GET", body=None, media="application/json"):
        req = Request(base + path, data=body, method=method, headers={
            "Authorization": "Bearer " + token, "Content-Type": media})
        with client.open(req, timeout=40) as response:
            return json.load(response)

    installed = {s["name"] for s in request()["skills"]}
    for name in ("b1-review-reputation", "b1-growth-pulse"):
        file = root / name / "SKILL.md"
        content = file.read_text(encoding="utf-8")
        path = "/" + name
        if name not in installed:
            stream = io.BytesIO()
            with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
                archive.write(file, name + "/SKILL.md")
                archive.write(root / "upstream" / "LICENSE", name + "/LICENSE")
            boundary = uuid.uuid4().hex
            prefix = ('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="methods.zip"\r\n'
                      'Content-Type: application/zip\r\n\r\n').encode()
            request("/import", "POST", prefix + stream.getvalue() + ("\r\n--" + boundary + "--\r\n").encode(),
                    "multipart/form-data; boundary=" + boundary)
        old = request(path)
        if old["content"] != content:
            request(path, "PUT", json.dumps({"name": name, "content": content, "base_content": old["content"]}).encode())
        if not old["enabled"]:
            request(path + "/enable", "POST", b"{}")
        verified = request(path)
        if not verified["enabled"] or verified["content"] != content:
            raise RuntimeError("Method could not be verified: " + name)
        print(name, "enabled; exact content verified")


if __name__ == "__main__":
    main()
