/** 顾客真正打开页面后才记录点位访问。 */
"use client";
import {useEffect} from "react";
import type {NfcCard} from "@/domain/a1/schema";
import {recordTapOnce} from "@/lib/store-visit";
export function TapRecorder({card}:{card:NfcCard}) {
  useEffect(()=>{void recordTapOnce(card.cardId).catch(()=>{});},[card.cardId]);
  return null;
}
