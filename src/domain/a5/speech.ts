/** 小禾通话的分句规则。播放端与服务端按同一顺序推进字幕，不拆数字和计价单位。 */
export function speechParts(reply: string): string[] {
  const parts: string[] = [];
  let carry = "";
  for (const segment of reply.trim().split(/(?<=[。？！!?；\n])/u)) {
    carry += segment;
    if (carry.trim().length >= 6) {
      parts.push(carry.trim());
      carry = "";
    }
  }
  if (carry.trim()) {
    if (parts.length) parts[parts.length - 1] += carry.trim();
    else parts.push(carry.trim());
  }
  // 约束每轮的语音请求数，余下内容整段播完。
  return parts.length <= 4 ? parts : [...parts.slice(0, 3), parts.slice(3).join("")];
}
