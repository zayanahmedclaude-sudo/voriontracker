// Typed bridge to the Rust agent. Every call maps 1:1 to a `#[tauri::command]`
// in src-tauri/src/commands.rs, and every event name matches what the Electron
// preload exposed, so behaviour is unchanged.
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type AgentStatus = 'active' | 'break' | 'idle' | 'offline';

export type ActionResult = { ok: boolean; error?: string; user?: { name?: string; email?: string } };

export type StatusPayload = {
  status?: AgentStatus;
  userName?: string;
  userEmail?: string;
  employeeId?: string;
  sessionId?: string;
  workSessionActive?: boolean;
  monitoringActive?: boolean;
  startedAt?: number | null;
  /** Completed break time (ms) in the current work session; null when none. */
  breakMs?: number | null;
  /** Epoch ms when the current break started; null when not on a break. */
  breakStartedAt?: number | null;
  activeApp?: string;
  activityPct?: number;
  heartbeat?: string;
  loggedOut?: boolean;
  error?: string;
  idleSec?: number;
  idleAfterSec?: number;
  captureIntervalSec?: number;
  /** Epoch ms of the last screenshot, null before the first one. */
  lastCaptureAt?: number | null;
  /** Screenshots paused because the screen is locked. */
  capturePaused?: boolean;
  /** An admin is watching this screen right now. */
  liveView?: boolean;
  /** Heartbeats are failing: data is being kept on this computer. */
  offline?: boolean;
  /** Screenshots + timeline events waiting on this computer (only while offline). */
  pendingEvents?: number | null;
  hostname?: string;
  serverUrl?: string;
  appVersion?: string;
  /** The company this computer belongs to (from the server), null until known. */
  companyName?: string | null;
  /** HourKeepr maintenance mode: the app keeps recording and syncs afterwards. */
  maintenance?: { on: boolean; message: string };
  /** The signed-in account belongs to another company than this computer. */
  workspaceMismatch?: string | null;
  /** Phase 7.3: the company is suspended; capture is paused. */
  workspaceSuspended?: string | null;
};

/** Web pages the agent may open in the browser (see commands::open_portal). */
export type PortalPage = 'me/shots' | 'me/privacy' | 'me/time' | 'me/inbox';

export type AlertRecord = {
  id: string;
  title: string;
  description: string;
  severity: string;
  sentAt: string;
  isRead: boolean;
  /** Server metadata; `from_id` is set on messages sent after replies were added. */
  metadata?: { from_id?: string | null } | null;
};

/** Only messages that record their sender can be answered (see POST /api/me/messages). */
export const canReply = (a: AlertRecord) => Boolean(a.metadata?.from_id);

export type UpdaterStatus = {
  currentVersion: string;
  checking: boolean;
  downloaded: boolean;
  downloadedVersion?: string;
  version?: string;
  percent?: number;
  message?: string;
};

export const agent = {
  login: (email: string, password: string) => invoke<ActionResult>('login', { email, password }),
  logout: () => invoke<ActionResult>('logout'),
  getStatus: () => invoke<StatusPayload>('get_status'),
  getAlerts: () => invoke<AlertRecord[]>('get_alerts'),
  syncAlerts: () => invoke<AlertRecord[]>('sync_alerts'),
  markAlertRead: (id: string) => invoke<AlertRecord | null>('mark_alert_read', { id }),
  replyMessage: (id: string, body: string) => invoke<ActionResult>('reply_message', { id, body }),
  openPortal: (page: PortalPage) => invoke<ActionResult>('open_portal', { page }),
  startWork: () => invoke<ActionResult>('start_work'),
  startBreak: () => invoke<ActionResult>('start_break'),
  endBreak: () => invoke<ActionResult>('end_break'),
  checkout: () => invoke<ActionResult>('checkout'),
  monitoringNotice: () => invoke<string>('monitoring_notice'),
  requestAdminStop: () => invoke<ActionResult>('request_admin_stop'),
  updater: {
    getStatus: () => invoke<UpdaterStatus>('updater_status'),
    check: () => invoke<ActionResult>('updater_check'),
    install: () => invoke<ActionResult>('updater_install'),
  },
};

export function on<T>(event: string, handler: (payload: T) => void): () => void {
  let unlisten: UnlistenFn | null = null;
  let disposed = false;
  void listen<T>(event, (e) => handler(e.payload)).then((fn) => {
    if (disposed) fn();
    else unlisten = fn;
  });
  return () => {
    disposed = true;
    unlisten?.();
  };
}
