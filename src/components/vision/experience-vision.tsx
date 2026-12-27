/** 评价编辑框底部的照片入口和字数。选图只在本机预览，生成时才随请求发送。 */
"use client";

import { NOTE_MAX_LENGTH } from "@/domain/a1/draft-text";
import { PhotoInput } from "./photo-input";
import styles from "./vision.module.css";

interface ExperienceProps {
  file?: File;
  count: number;
  disabled?: boolean;
  onChange: (file?: File) => void;
}

export function ExperienceVision({ file, count, disabled, onChange }: ExperienceProps) {
  return <section className={styles.experience} aria-label="评价图片">
    <PhotoInput compact file={file} disabled={disabled} onChange={onChange} />
    <span className={styles.count}>{count}/{NOTE_MAX_LENGTH}</span>
  </section>;
}
