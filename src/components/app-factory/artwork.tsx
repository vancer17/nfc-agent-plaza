/** AI 应用工厂首页的静态插画，只表达输入来源，不承载业务状态。 */
import type { ReactElement } from "react";
import type { FactoryKind } from "@/domain/app-factory/model";
import styles from "./workspace.module.css";

/** 首页标题上方的应用图标。 */
export function FactoryIcon(): ReactElement {
  return <svg viewBox="0 0 165 86" className={styles.heroicon} aria-hidden="true">
    <defs>
      <linearGradient id="af-top" x1="0" x2=".8" y1="0" y2=".9">
        <stop stopColor="#83b9ff"/>
        <stop offset=".55" stopColor="#446cff"/>
        <stop offset="1" stopColor="#3d48ef"/>
      </linearGradient>
      <linearGradient id="af-under" x1="0" x2="1" y2=".2">
        <stop stopColor="#9ecfff"/>
        <stop offset=".52" stopColor="#7192ff"/>
        <stop offset="1" stopColor="#b1c8ff"/>
      </linearGradient>
    </defs>
    <g transform="translate(82 0)">
      <ellipse cx="0" cy="69" rx="46" ry="10" fill="#6b95f7" opacity=".17"/>
      <path d="M-39 29 Q-47 34-39 39L-8 54Q0 58 8 54L39 39Q47 34 39 29L8 14Q0 10-8 14Z" fill="url(#af-under)" transform="translate(0,21)" stroke="#9fb9ff"/>
      <path d="M-39 29 Q-47 34-39 39L-8 54Q0 58 8 54L39 39Q47 34 39 29L8 14Q0 10-8 14Z" fill="#acccff" transform="translate(0,12)" stroke="#eef7ff" strokeWidth="1.5"/>
      <path d="M-43 31V38Q-43 42-37 45L-7 59Q0 62 7 59L38 44Q43 42 43 37V30" fill="#314ee4"/>
      <path d="M-39 26 Q-47 31-39 36L-8 51Q0 55 8 51L39 36Q47 31 39 26L8 11Q0 7-8 11Z" fill="url(#af-top)" stroke="#9abeff"/>
      <g fill="#fff">
        <path d="M-3 17Q-1 29 19 31Q-1 33-3 45Q-6 33-24 31Q-6 29-3 17Z"/>
        <path d="M14 16Q15 21 23 22Q15 23 14 28Q12 23 6 22Q12 21 14 16Z"/>
      </g>
      <path d="M-55 16Q-54 24-45 25Q-54 26-55 34Q-56 26-65 25Q-56 24-55 16ZM52 39Q53 45 61 46Q53 47 52 53Q51 47 44 46Q51 45 52 39Z" fill="#6b92ff"/>
      <g fill="#85baff">
        <circle cx="46" cy="14" r="3"/>
        <circle cx="-62" cy="53" r="2"/>
        <circle cx="70" cy="34" r="2"/>
      </g>
    </g>
  </svg>;
}

/** 每种内置场景与其输入来源共用的插画。 */
export function SampleArt({ kind }: { kind: FactoryKind }): ReactElement {
  return <span className={styles.art} data-kind={kind}>
    <svg viewBox="0 0 202 106" aria-hidden="true">
      <circle cx="99" cy="75" r="63" fill="currentColor" opacity=".08" />
      {kind === "laundry" && <>
        <g transform="rotate(10 119 62)">
          <rect x="76" y="25" width="78" height="89" rx="6" fill="#80a7ff"/>
          <rect x="79" y="25" width="75" height="85" rx="6" fill="#b7cfff"/>
        </g>
        <g transform="rotate(-9 93 55)">
          <path d="M53 20q0-5 5-5h72q5 0 5 5v87l-6-3-7 3-7-3-7 3-7-3-7 3-7-3-7 3-7-3-7 3-7-3-6 3Z" fill="white" stroke="#bad0fa"/>
          <path d="M64 30h30" stroke="#477aff" strokeWidth="5" strokeLinecap="round"/>
          <path d="M65 42h58M65 51h44m-44 9h25m9 0h23m-57 10h56m-56 10h54" stroke="#b9ceef" strokeWidth="3.5" strokeLinecap="round"/>
          <path d="M56 89h74" stroke="#bbcff2" strokeDasharray="4 3"/>
        </g>
        <g transform="rotate(8 129 65)">
          <rect x="108" y="43" width="55" height="47" rx="12" fill="#305ff8"/>
          <path d="M123 58h5l3-4h10l3 4h5q3 0 3 4v13q0 3-3 3h-26q-3 0-3-3V62q0-4 3-4Z" fill="none" stroke="white" strokeWidth="2.5"/>
          <circle cx="136" cy="67" r="6" stroke="white" strokeWidth="2.5" fill="none"/>
        </g>
      </>}
      {kind === "pet" && <>
        <g transform="rotate(-8 108 60)">
          <rect x="65" y="19" rx="7" width="96" height="84" fill="#79ceae"/>
          <rect x="61" y="14" rx="7" width="96" height="85" fill="white" stroke="#9bdbc9"/>
          <path d="M62 33h94v60q0 5-5 5H67q-5 0-5-5Z" fill="#f1fff9"/>
          <path d="M72 26h32" stroke="#22a884" strokeWidth="4" strokeLinecap="round"/>
          <path d="M62 35h95M62 50h95M62 65h95M62 80h95M93 35v63M125 35v63" stroke="#b3e7d6" strokeWidth="2"/>
          <path d="M98 55h22v5H98zM130 70h22v5h-22z" fill="#64d6b5"/>
        </g>
        <g transform="rotate(9 64 62)">
          <rect x="40" y="38" width="53" height="50" rx="13" fill="#09a27e"/>
          <g fill="white">
            <ellipse cx="54" cy="61" rx="3" ry="4.5"/>
            <ellipse cx="61" cy="54" rx="3.5" ry="5"/>
            <ellipse cx="71" cy="54" rx="3.5" ry="5"/>
            <ellipse cx="79" cy="61" rx="3" ry="4.5"/>
            <path d="M57 69q9-16 19 0q4 9-6 6q-4-2-8 0q-9 3-5-6"/>
          </g>
        </g>
      </>}
      {kind === "book" && <>
        <g transform="rotate(-7 98 55)">
          <rect x="51" y="23" width="94" height="75" rx="9" fill="#f6bc87"/>
          <rect x="50" y="16" width="94" height="78" rx="9" fill="white"/>
          <path d="M50 36V25q0-9 9-9h76q9 0 9 9v11Z" fill="#ff934c"/>
          <path d="M72 11v12M121 11v12" stroke="#be6226" strokeLinecap="round" strokeWidth="5"/>
          <g fill="#fce2c7">
            <path d="M62 46h13v11H62zM82 46h13v11H82zM102 46h13v11h-13zM122 46h12v11h-12zM62 65h13v11H62zM82 65h13v11H82zM102 65h13v11h-13z"/>
          </g>
          <rect x="81" y="46" width="14" height="12" rx="2" fill="#ff8d4d"/>
        </g>
        <circle cx="142" cy="69" r="23" fill="#ff873d" stroke="#fff4e7" strokeWidth="3"/>
        <path d="M142 56v14l9 5" stroke="white" strokeWidth="3.5" fill="none" strokeLinecap="round"/>
      </>}
    </svg>
  </span>;
}
