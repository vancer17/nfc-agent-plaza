/** 模拟同商圈分位仅用于演示。样本、算法和样例门店均独立于真实经营数据。 */
import styles from "./dashboard.module.css";

const peerVisits = [68, 75, 81, 90, 98, 104, 112, 128];
const exampleVisits = 94;
const atOrBelow = peerVisits.filter(number => number <= exampleVisits).length;
const percentile = atOrBelow / peerVisits.length * 100;

export function B1PeerExample() {
  return <details className={styles.panel}>
    <summary className={styles.record}>同商圈分位演示 · 固定模拟样本</summary>
    <div className={styles.record}>
      <h2>模拟门店一周的点位访问次数</h2>
      <p>模拟商圈「滨江街区」的餐饮门店，每天营业 10 至 12 小时。观察周期为 2026 年 11 月 23 日至 29 日。</p>
      <p>示例店有 {exampleVisits} 次点位访问，{peerVisits.length} 家参照店中有 {atOrBelow} 家访问量小于或等于它，分位为 {percentile}%。</p>
      <details><summary>核对样本与算法</summary>
        <table className={styles.points}><thead><tr><th>模拟样本</th><th>相同周期点位访问次数</th></tr></thead>
          <tbody>{peerVisits.map((count, index) => <tr key={count}><th scope="row">参照店 {index + 1}</th>
            <td data-label="点位访问次数">{count} 次</td></tr>)}</tbody></table>
        <p>分位 = 小于或等于示例店的参照店数 ÷ 参照店总数。样本版本 2026-12-v1，示例店不计入参照样本。</p>
      </details>
    </div>
  </details>;
}
