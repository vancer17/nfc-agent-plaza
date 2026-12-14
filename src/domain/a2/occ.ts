import { z } from "zod";

const id = z.string().min(1).max(160);
const frame = z.number().int().min(0).max(1800);
const duration = z.number().int().min(1).max(1800);
const text = z.string().trim().min(1).max(250);
const fit = z.enum(["cover", "contain"]);
const focus = z.number().min(0).max(100);
const position = z.enum(["top", "center", "bottom"]);
const size = z.enum(["small", "medium", "large"]);
const color = z.enum(["white", "yellow", "black"]);
const background = z.enum(["original", "blur"]);
const style = { position: position.optional(), size: size.optional(), color: color.optional() };

export const occOperationSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("clip.add"), assetId: id, durationFrames: duration.optional() }),
  z.strictObject({ type: z.literal("clip.replace"), id, assetId: id, resetSource: z.boolean().optional() }),
  z.strictObject({ type: z.literal("clip.trim"), id, sourceStartFrame: z.number().int().min(0).max(216000), durationFrames: duration }),
  z.strictObject({ type: z.literal("clip.split"), id, atFrame: frame }),
  z.strictObject({ type: z.literal("clip.move"), id, toIndex: z.number().int().min(0).max(39) }),
  z.strictObject({ type: z.literal("clip.remove"), id }),
  z.strictObject({ type: z.literal("clip.volume"), id, volume: z.number().min(0).max(1) }),
  z.strictObject({ type: z.literal("clip.background"), id, background }),
  z.strictObject({ type: z.literal("clip.fit"), id, fit, focusX: focus.optional(), focusY: focus.optional() }),
  z.strictObject({ type: z.literal("caption.add"), text, startFrame: frame, durationFrames: duration, ...style }),
  z.strictObject({ type: z.literal("caption.update"), id, text: text.optional(), startFrame: frame.optional(), durationFrames: duration.optional(), ...style }),
  z.strictObject({ type: z.literal("caption.remove"), id }),
  z.strictObject({ type: z.literal("transition.set"), incomingId: id, kind: z.enum(["cut", "dissolve", "wipe"]), durationFrames: z.number().int().min(2).max(90).optional() }),
]);

export type OccOperation = z.infer<typeof occOperationSchema>;
export interface OccClip {
  id: string; assetId: string; name: string; kind: "image" | "video";
  startFrame: number; durationFrames: number; sourceStartFrame: number; sourceFrames: number | null;
  volume: number; background: z.infer<typeof background>; fit: z.infer<typeof fit>; focusX: number; focusY: number;
}
export interface OccCaption {
  id: string; text: string; startFrame: number; durationFrames: number;
  position: z.infer<typeof position>; size: z.infer<typeof size>; color: z.infer<typeof color>;
}
export interface OccView {
  version: number; canUndo: boolean; canRedo: boolean; totalFrames: number; fps: 30;
  clips: OccClip[]; captions: OccCaption[];
  transitions: { id: string; incomingId: string; kind: "dissolve" | "wipe"; durationFrames: number }[];
}
