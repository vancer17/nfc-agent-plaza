/** B1 文本与 CSV 共用严格解码。仅当 UTF-8 无效且没有 BOM 时尝试中文编码，绝不吞掉损坏字节。 */
export function decodeMaterial(bytes: Buffer): string {
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : null;
  const encoding = bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch (error) {
    if (encoding !== "utf-8" || bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191]))) throw error;
    text = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  }
  if (text.includes("\x00")) throw new Error("文本中存在二进制内容");
  return text;
}
