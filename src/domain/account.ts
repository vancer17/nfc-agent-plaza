/** 工作台本地账号的公开契约。终端编号用于管理，不携带凭据和设备来源。 */
export const permissionLabels = {
  "store.view": "查看门店与经营数据",
  "store.manage": "管理门店",
  "diagnosis.view": "使用经营诊断",
  "reviews.manage": "管理评价回复",
  "content.manage": "管理内容与创作",
  "monitor.view": "查看实时监控",
  "monitor.heatmap": "查看热力图",
  "monitor.analysis.view": "查看行人跟踪框",
  "monitor.device.edit": "修改设备名称和分组",
  "monitor.device.operate": "接入、启停与重连设备",
  "monitor.device.remove": "移除设备",
  "monitor.analysis.manage": "启停客流分析",
  "system.user.manage": "管理用户和权限",
  "system.terminal.manage": "管理登录终端",
  /** 管理本机互联服务、方向授权和只读协作目录。 */
  "system.federation.manage": "管理门店互联",
  "system.audit.view": "查看操作日志",
} as const;

/** 功能点与门店、摄像头授权范围相互独立。 */
export type Permission = keyof typeof permissionLabels;
/** 仅使用定义表里的业务权限。 */
export const permissions = Object.keys(permissionLabels) as Permission[];
/** 返回成员列表时排除全部口令和内部控制字段。 */
export interface AccountUser {
  id: string;
  username: string;
  role: "admin" | "staff";
  enabled: boolean;
  /** 仅列表投影初始管理员标识，不接受浏览器提交。 */
  founder?: boolean;
  permissions: Permission[];
  shopIds: string[];
  /** 历史单路限制只作提示，前端无权覆盖。 */
  limitedCameras?: boolean;
}
/** 一次受信登录。owner 是经营主体的历史归属键，管理员的全店范围以 null 表示。 */
export interface AccountIdentity extends Pick<AccountUser, "username" | "role" | "permissions"> {
  /** 每家获准门店的历史限制。null 代表继承该店准入范围，空数组代表无权查看。 */
  cameraScopes: Record<string, string[] | null>;
  userId: string;
  owner: string;
  contentOwner: string;
  shopIds: string[] | null;
  sessionId: string;
  expiresAt: number;
}
/** 浏览器只需要本人导航、授权范围提示和终端信息。 */
export type AccountProfile = Pick<AccountIdentity,
  "userId" | "username" | "role" | "permissions" | "shopIds" | "sessionId" | "expiresAt">;

/** 管理员或本人可见的终端摘要。 */
export interface AccountTerminal {
  id: string;
  userId: string;
  username: string;
  device: string;
  createdAt: number;
  lastSeen: number;
  expiresAt: number;
  trusted: boolean;
}
/** 操作人和目标均为非秘密的展示值。 */
export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  kind: string;
  target: string;
}
/** 管理页按权限投影用户、授权资源及最近事件。 */
export interface AccountDashboard {
  account: AccountProfile;
  users: AccountUser[];
  shops: { id: string; name: string }[];
  sessions: AccountTerminal[];
  audit: AuditEntry[];
}

/** 判断功能及显式门店范围。服务端另行校验经营主体和具体资源归属。 */
export function can(
  identity: Pick<AccountIdentity, "role" | "permissions"> & Partial<Pick<AccountIdentity, "shopIds">>,
  permission: Permission, shop?: string,
): boolean {
  if (identity.role === "admin") return true;
  if (permission.startsWith("system.") || !identity.permissions.includes(permission)) return false;
  return shop === undefined || identity.shopIds?.includes(shop) === true;
}

/** 监控列表和媒体接口使用一致的门店约束。未分配的门店、缺失的映射一律拒绝。 */
export function cameraAccess(account: AccountIdentity, shop: string): string[] | null {
  if (!can(account, "monitor.view", shop)) return [];
  if (account.role === "admin") return null;
  return Object.hasOwn(account.cameraScopes, shop) ? account.cameraScopes[shop] : [];
}
