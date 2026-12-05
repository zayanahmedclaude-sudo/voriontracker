'use client';

import { apiFetch } from '@/lib/api-client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { LogLevel, Room, RoomEvent, Track, setLogLevel } from 'livekit-client';
import { useAuthStore, canSendAlerts } from '@/store/auth';
import Link from 'next/link';
import { Icon, Chips, Pill, hm, useUI } from '@/components/ui';
import { useTeam, sendMessage } from '@/lib/useTeam';
import { useTeamDialogs } from '@/components/team';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { localDate } from '@/lib/format';

const LIVEKIT_RETRY_COOLDOWN_MS = 10000;
const LIVEKIT_RETRY_COOLDOWN_STORAGE_KEY = 'vorion-livekit-viewer-retry-after';
const LIVE_VIEW_AGENT_WAIT_MS = 70000;
const LIVE_VIEW_AGENT_POLL_MS = 2500;
const LIVE_AGENT_LIST_REFRESH_MS = 60_000;
const LIVE_VIEWER_HEARTBEAT_MS = 60_000;
interface Employee {
  id: string;
  name: string;
  account_status?: string | null;
}

interface AgentCard {
  employeeId: string;
  name: string;
  departmentId?: string | null;
  departmentName?: string | null;
  status: string;
  online: boolean;
  lastUrl?: string;
  activeApp?: string;
  lastSeen?: string | null;
  pendingScreenshots?: number | null;
  agentVersion?: string | null;
  deviceId?: string | null;
  hostname?: string | null;
  osPlatform?: string | null;
  osVersion?: string | null;
  deviceLastSeen?: string | null;
}

type ActivityTone = 'working' | 'idle' | 'offline';

function getActivityTone(status: string, online: boolean): ActivityTone {
  if (!online) return 'offline';
  const normalized = String(status || '').toLowerCase();
  if (['idle', 'on_break', 'break'].includes(normalized)) return 'idle';
  return 'working';
}

// Smaller backlogs are normal between the agent's 60-second upload rounds.
const SYNCING_THRESHOLD = 5;

function getActivityLabel(status: string, online: boolean, pendingScreenshots?: number | null) {
  const tone = getActivityTone(status, online);
  const pending = Number(pendingScreenshots) || 0;
  if (tone === 'offline') return pending > 0 ? `Offline – ${pending} to sync` : 'Offline';
  const label = tone === 'idle' ? 'Idle' : 'Working';
  return pending >= SYNCING_THRESHOLD ? `${label} · Syncing ${pending}` : label;
}

function formatLastSeen(lastSeen: string | null | undefined, online: boolean | undefined, time: (at: string) => string) {
  if (online) return 'Active now';
  if (!lastSeen) return 'No recent heartbeat';
  return `Last seen ${time(lastSeen)}`;
}

export default function LiveMonitorPage() {
  const td = useTimeDisplay();
  const { token, user } = useAuthStore();
  const [agents, setAgents] = useState<AgentCard[]>([]);
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);
  const [isConnectingStream, setIsConnectingStream] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamState, setStreamState] = useState('Idle');
  const [streamError, setStreamError] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [searchFilter, setSearchFilter] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const roomRef = useRef<Room | null>(null);
  const pendingRoomRef = useRef<Room | null>(null);
  const connectionAttemptRef = useRef(0);
  const connectionInFlightRef = useRef(false);
  const retryAfterRef = useRef(0);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<BlobPart[]>([]);
  const recordingStartRef = useRef<number | null>(null);
  const selectedEmployeeRef = useRef<Employee | null>(null);
  const liveRequestIdRef = useRef<string | null>(null);

  function getLiveKitRetryAfter(employeeId: string) {
    if (typeof window === 'undefined') return retryAfterRef.current;
    const stored = Number(window.sessionStorage.getItem(`${LIVEKIT_RETRY_COOLDOWN_STORAGE_KEY}:${employeeId}`) || 0);
    return Math.max(retryAfterRef.current, Number.isFinite(stored) ? stored : 0);
  }

  function setLiveKitRetryAfter(employeeId: string, retryAfter: number) {
    retryAfterRef.current = retryAfter;
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(`${LIVEKIT_RETRY_COOLDOWN_STORAGE_KEY}:${employeeId}`, String(retryAfter));
    }
  }

  useEffect(() => {
    selectedEmployeeRef.current = selectedEmployee;
  }, [selectedEmployee]);

  useEffect(() => {
    setLogLevel(LogLevel.error);
  }, []);

  useEffect(() => {
    if (!token) return;

    let cancelled = false;
    const loadAgents = async () => {
      try {
        const response = await apiFetch<Response>('/api/live/agents', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        if (!response.ok) return;
        const payload = await response.json();
        if (!cancelled) {
          setAgents(payload);
        }
      } catch (error) {
        console.error('Failed to load live agents', error);
      }
    };

    void loadAgents();
    const timer = setInterval(() => {
      void loadAgents();
    }, LIVE_AGENT_LIST_REFRESH_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [token]);

  useEffect(() => {
    return () => {
      void stopLiveViewRequest();
      disconnectRoom();
      stopRecording();
    };
  }, []);

  useEffect(() => {
    if (!token || !selectedEmployee) return;
    const timer = setInterval(() => {
      const requestId = liveRequestIdRef.current;
      if (!requestId) return;
      void apiFetch<Response>('/api/live/request', {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId, action: 'viewer_heartbeat' }),
      }).catch(() => undefined);
    }, LIVE_VIEWER_HEARTBEAT_MS);

    return () => clearInterval(timer);
  }, [selectedEmployee, token]);

  function attachRemoteTrack(track: any) {
    const stream = new MediaStream([track.mediaStreamTrack]);
    remoteStreamRef.current = stream;
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => undefined);
    }
    setIsStreaming(true);
    setIsConnectingStream(false);
    setStreamState('Connected');
    setStreamError(null);
  }

  function disconnectRoom(cancelPending = true) {
    if (cancelPending) {
      connectionAttemptRef.current += 1;
      connectionInFlightRef.current = false;
    }
    pendingRoomRef.current?.disconnect();
    pendingRoomRef.current = null;
    roomRef.current?.disconnect();
    roomRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    remoteStreamRef.current = null;
    setIsStreaming(false);
    setIsConnectingStream(false);
  }

  async function stopLiveViewRequest() {
    const requestId = liveRequestIdRef.current;
    liveRequestIdRef.current = null;
    if (!requestId || !token) return;
    await apiFetch<Response>('/api/live/request', {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requestId, action: 'stop' }),
    }).catch(() => undefined);
  }

  async function waitForLiveViewAgent(requestId: string, attemptId: number) {
    const deadline = Date.now() + LIVE_VIEW_AGENT_WAIT_MS;
    while (Date.now() < deadline) {
      if (attemptId !== connectionAttemptRef.current) return false;
      const response = await apiFetch<Response>(`/api/live/request?requestId=${encodeURIComponent(requestId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error || 'Unable to check live view request');
      }
      const status = String(payload?.request?.status || '');
      if (status === 'active') return true;
      if (status === 'stopped') {
        throw new Error('Live view request was stopped before the agent started streaming');
      }
      setStreamState('Waiting for employee agent');
      await new Promise((resolve) => setTimeout(resolve, LIVE_VIEW_AGENT_POLL_MS));
    }
    return false;
  }

  async function connectToEmployee(employee: Employee) {
    if (!token) return;
    if (connectionInFlightRef.current) return;
    const cooldownRemainingMs = getLiveKitRetryAfter(employee.id) - Date.now();
    if (cooldownRemainingMs > 0) {
      setSelectedEmployee(employee);
      setIsConnectingStream(false);
      setIsStreaming(false);
      setStreamState('Rate limited');
      setStreamError(`LiveKit is cooling down. Try again in ${Math.ceil(cooldownRemainingMs / 1000)}s.`);
      return;
    }

    connectionInFlightRef.current = true;
    const attemptId = connectionAttemptRef.current + 1;
    connectionAttemptRef.current = attemptId;
    disconnectRoom(false);
    setSelectedEmployee(employee);
    setIsConnectingStream(true);
    setStreamState('Connecting');
    setStreamError(null);

    try {
      const requestResponse = await apiFetch<Response>('/api/live/request', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ employeeId: employee.id }),
      });
      const requestPayload = await requestResponse.json().catch(() => ({}));
      if (attemptId !== connectionAttemptRef.current) return;
      if (!requestResponse.ok) {
        setIsConnectingStream(false);
        setIsStreaming(false);
        setStreamState('Unavailable');
        setStreamError(requestPayload?.error || 'Unable to request live view');
        return;
      }
      liveRequestIdRef.current = requestPayload.requestId || null;
      if (liveRequestIdRef.current) {
        void apiFetch<Response>('/api/live/request', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ requestId: liveRequestIdRef.current, action: 'viewer_heartbeat' }),
        }).catch(() => undefined);
      }
      setStreamState('Waiting for employee agent');
      if (liveRequestIdRef.current) {
        const agentAccepted = await waitForLiveViewAgent(liveRequestIdRef.current, attemptId);
        if (attemptId !== connectionAttemptRef.current) return;
        if (!agentAccepted) {
          setIsConnectingStream(false);
          setIsStreaming(false);
          setStreamState('Agent not streaming');
          setStreamError('The employee agent did not start live streaming. Make sure the employee app is updated and running.');
          return;
        }
      }

      const response = await apiFetch<Response>('/api/live/viewer-token', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ employeeId: employee.id, requestId: liveRequestIdRef.current }),
      });

      const payload = await response.json().catch(() => ({}));
      if (attemptId !== connectionAttemptRef.current) return;
      if (!response.ok) {
        if (response.status === 429) {
          const retryAfterMs = Number(payload?.retryAfterMs || LIVEKIT_RETRY_COOLDOWN_MS);
          const retryAfter = Date.now() + Math.max(1000, retryAfterMs);
          setLiveKitRetryAfter(employee.id, retryAfter);
          setIsConnectingStream(false);
          setIsStreaming(false);
          setStreamState('Rate limited');
          setStreamError(`LiveKit is cooling down. Try again in ${Math.ceil((retryAfter - Date.now()) / 1000)}s.`);
          return;
        }
        setIsConnectingStream(false);
        setIsStreaming(false);
        setStreamState('Unavailable');
        setStreamError(payload?.error || 'Employee is not currently streaming');
        return;
      }

      const room = new Room();
      pendingRoomRef.current = room;
      room.on(RoomEvent.ConnectionStateChanged, (state) => {
        if (roomRef.current !== room && pendingRoomRef.current !== room) return;
        setStreamState(String(state));
      });
      room.on(RoomEvent.TrackSubscribed, (track) => {
        if (roomRef.current !== room && pendingRoomRef.current !== room) return;
        if (track.kind === Track.Kind.Video) {
          attachRemoteTrack(track);
        }
      });
      room.on(RoomEvent.Disconnected, () => {
        if (roomRef.current !== room) return;
        setIsStreaming(false);
        setIsConnectingStream(false);
        if (!streamError) {
          setStreamState('Disconnected');
        }
      });

      await room.connect(payload.livekitUrl, payload.token, {
        maxRetries: 0,
        websocketTimeout: 10000,
      });
      if (attemptId !== connectionAttemptRef.current) {
        room.disconnect();
        return;
      }
      pendingRoomRef.current = null;
      roomRef.current = room;

      const existingVideoPublication = Array.from(room.remoteParticipants.values())
        .flatMap((participant) => Array.from(participant.trackPublications.values()))
        .find((publication: any) => publication.kind === Track.Kind.Video && publication.track);

      if (existingVideoPublication?.track) {
        attachRemoteTrack(existingVideoPublication.track);
      } else {
        setStreamState('Waiting for screen share');
        setIsConnectingStream(false);
        setIsStreaming(false);
      }
    } catch (error: any) {
      if (attemptId !== connectionAttemptRef.current) return;
      setIsConnectingStream(false);
      setIsStreaming(false);
      setStreamState('Error');
      const message = String(error?.message || '');
      const isLiveKitConnectionFailure = /429|too many requests|rate|signal connection|websocket error|connection establishment/i.test(message);
      if (isLiveKitConnectionFailure) {
        setLiveKitRetryAfter(employee.id, Date.now() + LIVEKIT_RETRY_COOLDOWN_MS);
        setStreamError('LiveKit is rate limiting or refusing websocket joins. Wait 10s, then try again.');
      } else {
        setStreamError(message || 'Unable to start the live stream');
      }
    } finally {
      if (attemptId === connectionAttemptRef.current) {
        connectionInFlightRef.current = false;
      }
    }
  }

  async function startRecording() {
    if (!remoteStreamRef.current || !selectedEmployeeRef.current) return;
    try {
      recordedChunksRef.current = [];
      recordingStartRef.current = Date.now();
      setRecordingError(null);
      const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : MediaRecorder.isTypeSupported('video/webm')
          ? 'video/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(remoteStreamRef.current, { mimeType })
        : new MediaRecorder(remoteStreamRef.current);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordedChunksRef.current.push(event.data);
      };
      recorder.onerror = (event) => {
        setRecordingError(event.error?.message || 'Recording failed');
      };
      recorder.onstop = async () => {
        const blob = new Blob(recordedChunksRef.current, { type: recorder.mimeType || 'video/webm' });
        const durationMs = Date.now() - (recordingStartRef.current || Date.now());
        const employeeId = selectedEmployeeRef.current?.id || '';
        const startTime = new Date(recordingStartRef.current || Date.now()).toISOString();
        const endTime = new Date().toISOString();
        const duration = Math.max(1, Math.round(durationMs / 1000));
        try {
          const key = `live-recordings/${employeeId}/live-${recordingStartRef.current || Date.now()}-${duration}.webm`;
          const targetResponse = await apiFetch<Response>('/api/r2/client-upload', {
            method: 'POST',
            headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind: 'live-recording', employeeId, key, contentType: 'video/webm' }),
          });
          if (!targetResponse.ok) throw new Error('Could not authorize R2 upload');
          const uploaded = await targetResponse.json();
          const putResponse = await fetch(uploaded.uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/webm' }, body: blob });
          if (!putResponse.ok) throw new Error('R2 upload failed');
          const response = await apiFetch<Response>('/api/live-recordings', {
            method: 'POST',
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              employeeId,
              adminId: user?.id || '',
              startTime,
              endTime,
              duration,
              fileUrl: uploaded.url,
            }),
          });
          const data = await response.json();
          if (!response.ok) {
            throw new Error(data?.error || 'Recording upload failed');
          }
          toast('Recording saved. Find it under Live recordings.');
        } catch (error: any) {
          setRecordingError(error?.message || 'Recording upload failed');
        }
      };
      recorder.start();
      setIsRecording(true);
    } catch (error: any) {
      setRecordingError(error?.message || 'Failed to start recording');
    }
  }

  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    setIsRecording(false);
  }

  const role = user?.role as any;
  const canAlert = canSendAlerts(role);
  const { modal, toast } = useUI();
  const { message } = useTeamDialogs();
  const { rows } = useTeam();
  const teamById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const [chip, setChip] = useState<'All' | 'Working' | 'Idle' | 'Offline'>('All');

  const toneOf = (a: AgentCard) => getActivityTone(a.status, a.online);
  const counts = {
    Working: agents.filter((a) => toneOf(a) === 'working').length,
    Idle: agents.filter((a) => toneOf(a) === 'idle').length,
    Offline: agents.filter((a) => toneOf(a) === 'offline').length,
  };
  const streaming = counts.Working + counts.Idle;

  const list = useMemo(() => {
    const q = searchFilter.trim().toLowerCase();
    return agents.filter((a) => {
      const t = getActivityTone(a.status, a.online);
      if (chip === 'Working' && t !== 'working') return false;
      if (chip === 'Idle' && t !== 'idle') return false;
      if (chip === 'Offline' && t !== 'offline') return false;
      if (!q) return true;
      return [a.name, a.departmentName || 'Unassigned', a.activeApp || '', a.hostname || '', a.agentVersion || '']
        .join(' ').toLowerCase().includes(q);
    });
  }, [agents, chip, searchFilter]);

  const selAgent = selectedEmployee ? agents.find((a) => a.employeeId === selectedEmployee.id) : undefined;
  const selTeam = selectedEmployee ? teamById.get(selectedEmployee.id) : undefined;

  const closeTheater = () => {
    void stopLiveViewRequest();
    disconnectRoom();
    stopRecording();
    setSelectedEmployee(null);
  };

  const fullscreen = () => {
    const v = videoRef.current;
    if (v && document.fullscreenEnabled) void v.requestFullscreen().catch(() => undefined);
  };

  const broadcast = () => {
    const depts = Array.from(new Set(agents.filter((a) => a.online).map((a) => a.departmentName || 'Unassigned'))).sort();
    modal({
      title: 'Broadcast message',
      body: (
        <>
          <div className="fld">
            <label htmlFor="bc-to">Send to</label>
            <select id="bc-to" className="in" name="to" defaultValue="__all__">
              <option value="__all__">Everyone online ({streaming})</option>
              {depts.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
          <div className="fld">
            <label htmlFor="bc-msg">Message</label>
            <textarea id="bc-msg" className="in" name="msg" rows={3} placeholder="e.g. Team stand-up in 5 minutes" />
          </div>
        </>
      ),
      ok: 'Send broadcast',
      onOk: async (v) => {
        const msg = String(v.msg || '');
        if (!msg) { toast('Write a message first', 'warn'); return false; }
        if (!token) return false;
        const to = String(v.to);
        const targets = agents.filter((a) => a.online && (to === '__all__' || (a.departmentName || 'Unassigned') === to));
        if (!targets.length) { toast('Nobody online in that group', 'warn'); return false; }
        const results = await Promise.allSettled(targets.map((a) => sendMessage(token, a.employeeId, 'Broadcast', msg, 'live_alert')));
        const failed = results.filter((r) => r.status === 'rejected').length;
        toast(failed ? `Sent to ${targets.length - failed} of ${targets.length} people` : `Broadcast sent to ${targets.length} ${targets.length === 1 ? 'person' : 'people'}`, failed ? 'warn' : undefined);
      },
    });
  };

  const tagFor = (a: AgentCard): [string, 'l' | 'a' | 'n' | 'b'] => {
    const t = getActivityTone(a.status, a.online);
    if (t === 'offline') return ['Offline', 'n'];
    if (t === 'idle') return ['Away', 'a'];
    return /zoom|teams|meet/i.test(a.activeApp || '') ? ['Meeting', 'b'] : ['Working', 'l'];
  };

  const stateText = streamError || recordingError
    || (isConnectingStream ? 'Asking the agent to start sharing…' : isStreaming ? null : streamState === 'Waiting for screen share' ? 'Waiting for the screen share to start…' : streamState);

  return (
    <>
      <div className="ph">
        <div>
          <div className="sub"><span className="live"><span className="dot pulse" style={{ background: 'var(--green)' }} />{streaming} sessions online</span></div>
          <h1>Live</h1>
        </div>
        <div className="row">
          <label htmlFor="livesearch" className="sr">Search live sessions</label>
          <input id="livesearch" className="in" value={searchFilter} onChange={(e) => setSearchFilter(e.target.value)}
            placeholder="Search people, apps, devices" style={{ width: 220 }} />
          {canAlert && (
            <button type="button" className="btn p" onClick={broadcast}><Icon name="send" size={14} color="#0C0F14" />Broadcast</button>
          )}
        </div>
      </div>

      <div className="row">
        <Chips value={chip} onChange={setChip} options={[['All', agents.length], ['Working', counts.Working], ['Idle', counts.Idle], ['Offline', counts.Offline]] as const} />
      </div>

      {selectedEmployee && (
        <section className="card" style={{ overflow: 'hidden', display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,300px),1fr))' }}>
          <div className="span2" style={{ position: 'relative', aspectRatio: '16/9', background: '#07080B' }}>
            <video ref={videoRef} autoPlay playsInline muted
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', display: isStreaming ? 'block' : 'none' }} />
            {!isStreaming && (
              <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', padding: 24, textAlign: 'center' }}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
                  {isConnectingStream && <span className="spin" aria-hidden="true" />}
                  <span className="sub" style={{ color: streamError || recordingError ? 'var(--danger)' : undefined }}>{stateText}</span>
                  {!isConnectingStream && (
                    <button type="button" className="btn sm" onClick={() => void connectToEmployee(selectedEmployee)}>
                      <Icon name="refresh" size={14} />Try again
                    </button>
                  )}
                </div>
              </div>
            )}
            {isStreaming && (
              <span className="pill" style={{ position: 'absolute', top: 14, right: 14, background: '#FF5C5C', color: '#0C0F14', fontWeight: 600 }}>● LIVE</span>
            )}
            {isRecording && (
              <span className="pill r" style={{ position: 'absolute', top: 14, left: 14 }}>● Recording</span>
            )}
          </div>
          <div className="pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
              <div>
                <div className="disp" style={{ fontSize: 18, fontWeight: 600 }}>{selectedEmployee.name}</div>
                <div className="note">{[selAgent?.departmentName || 'Unassigned', selAgent?.hostname].filter(Boolean).join(' · ')}</div>
              </div>
              <button type="button" className="btn sm gh" onClick={closeTheater} aria-label="Close viewer"><Icon name="x" /></button>
            </div>
            <div className="kpis">
              <div className="kpi">
                <div className="l">Activity</div>
                <div className="v" style={{ color: 'var(--lime)', fontSize: 22 }}>
                  {selTeam?.avg_activity_pct == null ? '—' : `${Math.round(selTeam.avg_activity_pct)}%`}
                </div>
              </div>
              <div className="kpi"><div className="l">Today</div><div className="v" style={{ fontSize: 22 }}>{selTeam ? hm(selTeam.total_seconds / 60) : '—'}</div></div>
            </div>
            <div>
              <div className="note">Now</div>
              <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--ink2)' }}>
                {selAgent?.activeApp ? `Working in ${selAgent.activeApp}.` : 'No active app reported.'}
              </p>
            </div>
            <div className="row" style={{ marginTop: 'auto' }}>
              {canAlert && (
                <button type="button" className="btn sm" onClick={() => message({ id: selectedEmployee.id, name: selectedEmployee.name })}>
                  <Icon name="msg" size={13} />Message
                </button>
              )}
              <button type="button" className="btn sm" disabled={!isStreaming} onClick={isRecording ? stopRecording : () => void startRecording()}>
                {isRecording ? 'Stop recording' : 'Record clip'}
              </button>
              <button type="button" className="btn sm" disabled={!isStreaming} onClick={fullscreen}>Full screen</button>
              <Link className="btn sm gh" href={`/recordings?userId=${encodeURIComponent(selectedEmployee.id)}`}>Recordings</Link>
            </div>
          </div>
        </section>
      )}

      {agents.length === 0 ? (
        <div className="empty card">No agents connected yet. Cards appear here once an employee’s agent comes online.</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(230px,1fr))', gap: 12 }}>
          {list.length ? list.map((a) => {
            const [tag, tone] = tagFor(a);
            const off = !a.online;
            const on = selectedEmployee?.id === a.employeeId;
            const team = teamById.get(a.employeeId);
            const act = team?.avg_activity_pct;
            const label = getActivityLabel(a.status, a.online, a.pendingScreenshots);
            return (
              <article key={a.employeeId} className="card" style={{ overflow: 'hidden', ...(on ? { borderColor: 'var(--lime)' } : {}) }}>
                <div className="scr" style={{ aspectRatio: '16/9', padding: 0, ...(off ? { background: 'var(--s1)' } : {}) }}>
                  {a.lastUrl ? (
                    <img src={a.lastUrl} alt={`Latest screen from ${a.name}`} style={{ width: '100%', height: '100%', objectFit: 'cover', opacity: off ? 0.45 : 1 }} />
                  ) : (
                    <div style={{ flex: 1, display: 'grid', placeItems: 'center' }} className="note">No preview yet</div>
                  )}
                  <span className={`tag ${tone}`} style={{ left: 9, bottom: 9 }}>{tag}</span>
                </div>
                <div style={{ padding: '12px 13px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13.5 }}>{a.name}</div>
                      <div className="note" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={a.activeApp || label}>
                        {off ? formatLastSeen(a.lastSeen, false, (at) => (localDate(at, td.zone) === localDate(new Date(), td.zone) ? td.time(at) : td.dateTime(at))) : a.activeApp || label}
                      </div>
                    </div>
                    <span className="mono" style={{ fontSize: 12, color: off || act == null ? 'var(--mute)' : act > 75 ? 'var(--lime)' : 'var(--amber)' }}>
                      {off || act == null ? '—' : `act ${Math.round(act)}%`}
                    </span>
                  </div>
                  {(Number(a.pendingScreenshots) || 0) >= 5 && <Pill tone="a">{label}</Pill>}
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <button type="button" className={`btn sm ${on ? 'p' : ''}`} style={{ flex: 1 }} disabled={off}
                      onClick={() => { if (!on) void connectToEmployee({ id: a.employeeId, name: a.name }); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                      {off ? 'Offline' : on ? 'Watching' : 'Watch live'}
                    </button>
                    {canAlert && (
                      <button type="button" className="btn sm" onClick={() => message({ id: a.employeeId, name: a.name })} aria-label={`Message ${a.name}`}>
                        <Icon name="msg" size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          }) : <div className="empty card">Nobody matches. Clear the search or pick another filter.</div>}
        </div>
      )}
    </>
  );
}
