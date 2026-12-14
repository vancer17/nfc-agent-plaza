/** 门店资料草稿内的地图控件；选点与页面统一保存，取消修改时跟随草稿回滚。 */
"use client";
import { useState } from "react";
import { MapPin } from "lucide-react";
import type { ShopConfig, ShopMapPin } from "@/domain/shops";
import { MapPinPicker } from "./store-pin-picker";
import { StorePinPreview } from "./store-pin-preview";
import styles from "./map-pin.module.css";

export function StoreMapField({
  merchant,
  savedAddress,
  savedPin,
  onChange,
}: {
  merchant: ShopConfig["merchant"];
  savedAddress: string;
  savedPin: ShopConfig["merchant"]["mapPin"];
  onChange: (pin: ShopMapPin | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const pin = merchant.mapPin;
  return (
    <section className={styles.field} aria-label="门店地图位置">
      <div className={styles.row}>
        <div>
          <strong>地图位置</strong>
          <small role="status">{pin ? pin.label : savedPin ? "入口已移除，保存后生效。" : "尚未标注门店入口"}</small>
        </div>
        <div className={styles.actions}>
          {pin && (
            <button type="button" className={styles.remove} onClick={() => onChange(null)}>
              移除标注
            </button>
          )}
          <button
            type="button"
            className="b-button-secondary"
            onClick={() => setOpen(true)}
            aria-haspopup="dialog"
          >
            <MapPin size={15} />
            {pin ? "调整位置" : "在地图上标注"}
          </button>
        </div>
      </div>
      {pin && (
        <div className={styles.preview}>
          <StorePinPreview shopId={merchant.id} name={merchant.name} pin={pin} />
          <button
            type="button"
            aria-label="展开门店地图并调整位置"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
            className={styles.previewOpen}
          />
        </div>
      )}
      {pin && savedAddress.trim() !== merchant.address.trim() && (
        <p className={styles.addressNote}>文字地址已更改，请核对地图入口是否仍然准确。</p>
      )}
      {open && (
        <MapPinPicker
          shopId={merchant.id}
          shopName={merchant.name}
          address={merchant.address}
          value={pin}
          valueLabel={pin === savedPin ? "已保存入口" : "待保存入口"}
          onClose={() => setOpen(false)}
          onSelect={(next) => {
            onChange(next);
            setOpen(false);
          }}
        />
      )}
    </section>
  );
}
