'use client';

import { apiFetch } from '@/lib/api-client';

import { useEffect, useMemo, useState } from 'react';
import { getRoleLabel, useAuthStore } from '@/store/auth';
import { Icon, useUI } from '@/components/ui';
import { useAccess } from '@/lib/useAccess';
import { useTimeDisplay } from '@/lib/useTimeDisplay';
import { zoneCity, zoneShort } from '@/lib/format';
import { allZones } from '@/lib/working-hours';
import {
  accountStatusLabel,
  canManageUsers,
  canViewUserManagement,
  employmentTypeLabel,
  isHrRestrictedRole,
  isInactiveAccountStatus,
  normalizeRole,
  normalizeShiftType,
  isAgentTrackedRole,
  canManageSecurity,
} from '@/lib/roles';
import { getClientShiftLabel } from '@/lib/shifts';


const ROLES = ['superadmin', 'admin', 'hr', 'executive', 'client', 'qa_manager', 'qa_lead', 'qa', 'employee'];
const EMPLOYMENT_TYPES = [
  { value: '', label: 'Employment type' },
  { value: 'probation', label: 'Probation' },
  { value: 'permanent', label: 'Permanent' },
  { value: 'internship', label: 'Internship' },
];
const ACCOUNT_STATUSES = [
  { value: '', label: 'Account status' },
  { value: 'active', label: 'Active' },
  { value: 'left', label: 'Left' },
  { value: 'terminated', label: 'Terminated' },
];



interface DepartmentItem {
  id: string;
  name: string;
  description: string | null;
}

function getViewerTimeZone() {
  if (typeof window === 'undefined') return 'UTC';
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function getShiftLabel(shiftType: string, timeZone = getViewerTimeZone()) {
  const normalized = normalizeShiftType(shiftType);
  return getClientShiftLabel(normalized, timeZone);
}

const DISMISS_KEY = 'hourkeepr-zone-keep';
const DAY_MS = 86_400_000;

/** The zone a person's times follow: confirmed, else detected, else team, else workspace. */
function personZone(entry: any, workspaceZone: string): { zone: string; source: 'confirmed' | 'detected' | 'team' | 'workspace' } {
  if (entry.time_zone) return { zone: entry.time_zone, source: 'confirmed' };
  if (entry.detected_time_zone) return { zone: entry.detected_time_zone, source: 'detected' };
  if (entry.team_time_zone) return { zone: entry.team_time_zone, source: 'team' };
  return { zone: workspaceZone || 'UTC', source: 'workspace' };
}

/** True when the desktop app has reported a different zone for more than a day. */
function zoneChanged(entry: any) {
  if (!entry.detected_time_zone || !entry.time_zone || entry.detected_time_zone === entry.time_zone) return false;
  const since = entry.detected_time_zone_since ? Date.parse(entry.detected_time_zone_since) : NaN;
  return Number.isFinite(since) && Date.now() - since > DAY_MS;
}

function shiftsConflict(existingShift: string, nextShift: string) {
  const existing = normalizeShiftType(existingShift);
  const next = normalizeShiftType(nextShift);
  if (existing === 'full_time' || next === 'full_time') return true;
  return existing === next;
}

function responseErrorMessage(data: unknown, fallback: string) {
  if (typeof data === 'string' && data.trim()) return data;
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    for (const key of ['error', 'message']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
      if (value && typeof value === 'object') {
        const nested = value as Record<string, unknown>;
        if (typeof nested.message === 'string' && nested.message.trim()) return nested.message;
      }
    }
  }
  return fallback;
}

export default function UsersClient({ initialUsers }: { initialUsers: any[] }) {
  const { token, user } = useAuthStore();
  const [users, setUsers] = useState(initialUsers || []);
  const [departments, setDepartments] = useState<DepartmentItem[]>([]);
  const [editing, setEditing] = useState<any | null>(null);
  const [deleting, setDeleting] = useState<any | null>(null);
  const [show, setShow] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [viewerTimeZone, setViewerTimeZone] = useState('UTC');
  const [filters, setFilters] = useState({
    search: '',
    role: '',
    departmentId: '',
    employmentType: '',
    accountStatus: 'active',
  });
  const [form, setForm] = useState({
    name: '',
    email: '',
    role: 'employee',
    departmentId: '',
    password: '',
    confirmPassword: '',
    employmentType: '',
    accountStatus: '',
    assignedEmployeeId: '',
    assignmentShiftType: 'full_time',
  });

  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const actorRole = normalizeRole(user?.role);
  const canManage = canManageUsers(actorRole);
  const canView = canViewUserManagement(actorRole);
  const canDelete = actorRole === 'superadmin';
  const canSetZone = canManageSecurity(actorRole);
  const { access } = useAccess();
  const display = useTimeDisplay();
  const { modal, toast } = useUI();
  const workspaceZone = access?.settings.timezone || display.workspaceZone || 'UTC';
  // "Keep" on a travel note only hides it in this browser (person id + detected zone).
  const [kept, setKept] = useState<string[]>([]);
  useEffect(() => {
    try { const v = JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]'); if (Array.isArray(v)) setKept(v); } catch { /* storage blocked */ }
  }, []);
  const keepZone = (entry: any) => {
    const next = [...kept, `${entry.id}|${entry.detected_time_zone}`];
    setKept(next);
    try { localStorage.setItem(DISMISS_KEY, JSON.stringify(next)); } catch { /* storage blocked */ }
  };
  // Confirm or override a person's zone. Schedules are never changed here.
  const savePersonZone = async (entry: any, timeZone: string | null) => {
    try {
      const res = await apiFetch<Response>('/api/working-hours', {
        method: 'PUT',
        headers: { ...(headers || {}), 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'person-zone', employeeId: entry.id, timeZone }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast(responseErrorMessage(data, 'Couldn’t save the time zone'), 'warn');
        return false;
      }
      setUsers((list: any[]) => list.map((u) => (u.id === entry.id ? { ...u, time_zone: timeZone } : u)));
      toast(timeZone ? `${entry.name}: ${zoneCity(timeZone)} (${zoneShort(timeZone)})` : `${entry.name} follows the team or workspace zone`);
      return true;
    } catch (e: any) {
      toast(e?.message || 'Couldn’t save the time zone', 'warn');
      return false;
    }
  };
  const editZone = (entry: any) => modal({
    title: `Time zone · ${entry.name}`,
    body: (
      <>
        <div className="fld">
          <label htmlFor="pz-z">Time zone</label>
          <select id="pz-z" className="in" name="zone" defaultValue={entry.time_zone || ''}>
            <option value="">Not set (use {entry.detected_time_zone ? 'detected' : entry.team_time_zone ? 'team' : 'workspace'} zone)</option>
            {allZones().map((z) => <option key={z} value={z}>{zoneCity(z)} · {zoneShort(z)} ({z})</option>)}
          </select>
        </div>
        {entry.detected_time_zone && <div className="note">The desktop app detected {zoneCity(entry.detected_time_zone)} ({entry.detected_time_zone}).</div>}
        <div className="note">Changing the zone doesn’t change their schedule.</div>
      </>
    ),
    ok: 'Save',
    onOk: async (v) => ((await savePersonZone(entry, String(v.zone || '') || null)) ? undefined : false),
  });
  useEffect(() => {
    setViewerTimeZone(getViewerTimeZone());
  }, []);
  // Teams page links here with ?department=<id>.
  useEffect(() => {
    const dept = new URLSearchParams(window.location.search).get('department');
    if (dept) setFilters((f) => ({ ...f, departmentId: dept }));
  }, []);
  const selectableRoles = useMemo(
    () => actorRole === 'hr' ? ROLES.filter((role) => !isHrRestrictedRole(normalizeRole(role))) : ROLES,
    [actorRole],
  );
  const clients = useMemo(() => users.filter((entry) => normalizeRole(entry.role) === 'client'), [users]);
  const employees = useMemo(() => users.filter((entry) => normalizeRole(entry.role) === 'employee'), [users]);
  const filteredUsers = useMemo(() => {
    const query = filters.search.trim().toLowerCase();

    return users.filter((entry) => {
      const entryRole = normalizeRole(entry.role);
      const departmentName = departments.find((department) => department.id === entry.department_id)?.name || entry.department_name || '';
      const matchesSearch =
        !query ||
        String(entry.name || '').toLowerCase().includes(query) ||
        String(entry.email || '').toLowerCase().includes(query) ||
        String(entry.assigned_employee_name || '').toLowerCase().includes(query) ||
        String(departmentName).toLowerCase().includes(query);

      const matchesRole = !filters.role || entryRole === filters.role;
      const matchesDepartment = !filters.departmentId || entry.department_id === filters.departmentId;
      const matchesEmploymentType = !filters.employmentType || (entry.employment_type || '') === filters.employmentType;
      const matchesAccountStatus = !filters.accountStatus || (entry.account_status || 'active') === filters.accountStatus;

      return matchesSearch && matchesRole && matchesDepartment && matchesEmploymentType && matchesAccountStatus;
    });
  }, [departments, filters.accountStatus, filters.departmentId, filters.employmentType, filters.role, filters.search, users]);
  const employeeAssignments = useMemo(() => {
    const map = new Map<string, Array<{ clientId: string; clientName: string; shiftType: string }>>();
    for (const client of clients) {
      if (!client.assigned_employee_id) continue;
      const next = map.get(client.assigned_employee_id) || [];
      next.push({
        clientId: client.id,
        clientName: client.name,
        shiftType: client.assignment_shift_type || 'full_time',
      });
      map.set(client.assigned_employee_id, next);
    }
    return map;
  }, [clients]);

  const loadUsers = async () => {
    if (!headers) return;
    const res = await apiFetch<Response>('/api/users', { headers });
    const data = await res.json();
    setUsers(Array.isArray(data) ? data : []);
  };

  const loadDepartments = async () => {
    if (!headers) return;
    const res = await apiFetch<Response>('/api/departments', { headers });
    const data = await res.json();
    setDepartments(Array.isArray(data) ? data : []);
  };

  useEffect(() => {
    if (token) {
      void loadUsers();
      void loadDepartments();
    }
  }, [token]);

  const setField = (key: string, value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const setFilter = (key: string, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const resetForm = () => {
    setEditing(null);
    setForm({
      name: '',
      email: '',
      role: 'employee',
      departmentId: '',
      password: '',
      confirmPassword: '',
      employmentType: '',
      accountStatus: '',
      assignedEmployeeId: '',
      assignmentShiftType: 'full_time',
    });
  };

  const currentEmployeeAssignments = useMemo(() => {
    if (form.role !== 'client' || !form.assignedEmployeeId) return [];
    return (employeeAssignments.get(form.assignedEmployeeId) || []).filter((assignment) => assignment.clientId !== editing?.id);
  }, [editing?.id, employeeAssignments, form.assignedEmployeeId, form.role]);

  const availableShiftOptions = useMemo(() => {
    if (form.role !== 'client' || !form.assignedEmployeeId) {
      return [
        { value: 'full_time', label: getShiftLabel('full_time', viewerTimeZone), disabled: false },
        { value: 'first_half', label: getShiftLabel('first_half', viewerTimeZone), disabled: false },
        { value: 'second_half', label: getShiftLabel('second_half', viewerTimeZone), disabled: false },
      ];
    }

    return ['full_time', 'first_half', 'second_half'].map((value) => ({
      value,
      label: getShiftLabel(value, viewerTimeZone),
      disabled: currentEmployeeAssignments.some((assignment) => shiftsConflict(assignment.shiftType, value)),
    }));
  }, [currentEmployeeAssignments, form.assignedEmployeeId, form.role, viewerTimeZone]);

  useEffect(() => {
    if (form.role !== 'client') return;
    const currentOption = availableShiftOptions.find((option) => option.value === form.assignmentShiftType);
    if (currentOption && !currentOption.disabled) return;
    const firstAvailable = availableShiftOptions.find((option) => !option.disabled);
    setForm((prev) => ({
      ...prev,
      assignmentShiftType: firstAvailable?.value || '',
    }));
  }, [availableShiftOptions, form.assignmentShiftType, form.role]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!canManage) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      if (!form.name.trim()) return setError('Full name is required');
      if (form.role === 'employee' && !form.departmentId) return setError('Department is required for employee accounts');
      if (form.role === 'employee' && !departments.length) return setError('Create a department first, then assign the employee to it');
      if (form.role === 'client' && form.assignedEmployeeId && !form.assignmentShiftType) return setError('Select an assignment time for the client');
      if (form.role === 'client' && form.assignedEmployeeId && availableShiftOptions.every((option) => option.disabled)) {
        return setError('This employee has no available client time slots.');
      }
      if (!editing && (!form.password || !form.confirmPassword)) return setError('Password and confirm password are required');
      if ((form.password || form.confirmPassword) && form.password !== form.confirmPassword) return setError('Passwords do not match');

      const body: any = {
        ...(editing ? { id: editing.id } : {}),
        name: form.name,
        email: form.email,
        role: form.role,
        departmentId: form.departmentId,
        employmentType: form.employmentType,
        accountStatus: form.accountStatus,
        assignedEmployeeId: form.role === 'client' ? form.assignedEmployeeId : '',
        assignmentShiftType: form.role === 'client' ? form.assignmentShiftType : 'full_time',
      };
      if (form.password) body.password = form.password;

      const res = await apiFetch<Response>('/api/users', {
        method: editing ? 'PATCH' : 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setError(responseErrorMessage(data, 'Failed to save user'));

      if (!editing) {
        if (data?.emailSent === false) {
          const mailError = typeof data?.emailError === 'string' && data.emailError.trim()
            ? ` ${data.emailError.trim()}`
            : '';
          setNotice(`Account created, but the credentials email was not sent.${mailError}`);
        } else {
          setNotice('Account created and credentials email sent.');
        }
      } else {
        setNotice('User updated.');
      }

      setShow(false);
      resetForm();
      await loadUsers();
    } finally {
      setSaving(false);
    }
  }

  async function removeUser() {
    if (!canDelete) return;
    if (!deleting) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch<Response>('/api/users', {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: deleting.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setError(responseErrorMessage(data, 'Failed to delete user'));
      setDeleting(null);
      setNotice('User deleted.');
      await loadUsers();
    } finally {
      setSaving(false);
    }
  }

  function startEdit(entry: any) {
    if (!canManage) return;
    setEditing(entry);
    setForm({
      name: entry.name || '',
      email: entry.email || '',
      role: normalizeRole(entry.role),
      departmentId: entry.department_id || '',
      password: '',
      confirmPassword: '',
      employmentType: entry.employment_type || '',
      accountStatus: entry.account_status || '',
      assignedEmployeeId: entry.assigned_employee_id || '',
      assignmentShiftType: entry.assignment_shift_type || 'full_time',
    });
    setShow(true);
  }

  if (!canView) {
    return (
      <div className="card empty">Only Super Admin, Admin and HR can see people.</div>
    );
  }

  const ROLE_TONE: Record<string, string> = { superadmin: 'l', admin: 'b', hr: 'a', executive: 'b', client: 'a', qa_manager: 'vv', qa_lead: 'vv', qa: 'vv', employee: 'n' };
  const acct = (v?: string | null) => (v || 'active');
  const ACCT_TONE: Record<string, string> = { active: 'g', left: 'n', terminated: 'r' };
  const tab = filters.accountStatus === 'left' ? 'Left' : filters.accountStatus === 'terminated' ? 'Terminated' : filters.accountStatus === 'active' ? 'Active' : 'All';
  const countBy = (s: string) => users.filter((u) => acct(u.account_status) === s).length;
  const closeForm = () => { if (saving) return; setShow(false); resetForm(); };
  const filtersOn = !!(filters.search || filters.role || filters.departmentId || filters.employmentType);
  const exportPeople = () => {
    const rows = [['Name', 'Email', 'Role', 'Department', 'Employment', 'Account', 'Assigned employee', 'Time zone', 'Time zone source'], ...filteredUsers.map((e) => [
      e.name, e.email, getRoleLabel(normalizeRole(e.role)),
      departments.find((d) => d.id === e.department_id)?.name || e.department_name || '',
      employmentTypeLabel(e.employment_type), accountStatusLabel(e.account_status), e.assigned_employee_name || '',
      ...(isAgentTrackedRole(normalizeRole(e.role)) ? (() => { const z = personZone(e, workspaceZone); return [z.zone, z.source]; })() : ['', '']),
    ])];
    const text = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = 'people.csv'; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <>
      <div className="ph">
        <div><div className="sub">{countBy('active')} active · {users.length} total{canManage ? '' : ' · view only'}</div><h1>People</h1></div>
        <div className="row">
          <button type="button" className="btn" disabled={!filteredUsers.length} onClick={exportPeople}><Icon name="download" size={14} />Export</button>
          {canManage && (
            <button type="button" className="btn p" onClick={() => { resetForm(); setError(''); setNotice(''); setShow(true); }}>
              <Icon name="plus" size={14} color="#0C0F14" />Add user
            </button>
          )}
        </div>
      </div>

      {notice && <div className="card pad row" style={{ gap: 10, color: 'var(--green)' }}><Icon name="check" size={16} />{notice}</div>}
      {error && !show && !deleting && <div className="card pad" style={{ color: 'var(--danger)' }}>{error}</div>}

      <section className="card">
        <div className="hd">
          <div className="row" style={{ gap: 6 }}>
            {([['Active', 'active', countBy('active')], ['Left', 'left', countBy('left')], ['Terminated', 'terminated', countBy('terminated')], ['All', '', users.length]] as const).map(([l, v, n]) => (
              <button key={l} type="button" className={`chip ${tab === l ? 'on' : ''}`} aria-pressed={tab === l} onClick={() => setFilter('accountStatus', v)}>
                {l}<span className="mono" style={{ fontSize: 11, color: 'var(--mute)' }}>{n}</span>
              </button>
            ))}
          </div>
          <div className="row">
            <label htmlFor="pq" className="sr">Search people</label>
            <input id="pq" className="in" value={filters.search} onChange={(e) => setFilter('search', e.target.value)} placeholder="Search name, email, department" style={{ width: 230, height: 34 }} />
            <label htmlFor="prole" className="sr">Role</label>
            <select id="prole" className="in" style={{ height: 34 }} value={filters.role} onChange={(e) => setFilter('role', e.target.value)}>
              <option value="">All roles</option>
              {ROLES.map((r) => <option key={r} value={r}>{getRoleLabel(r as any)}</option>)}
            </select>
            <label htmlFor="pdept" className="sr">Department</label>
            <select id="pdept" className="in" style={{ height: 34 }} value={filters.departmentId} onChange={(e) => setFilter('departmentId', e.target.value)}>
              <option value="">All departments</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <label htmlFor="pemp" className="sr">Employment</label>
            <select id="pemp" className="in" style={{ height: 34 }} value={filters.employmentType} onChange={(e) => setFilter('employmentType', e.target.value)}>
              <option value="">All employment</option>
              {EMPLOYMENT_TYPES.filter((o) => o.value).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        </div>
        <div className="scroll">
          <table className="stack">
            <thead><tr><th>Name</th><th>Role</th><th>Department</th><th>Time zone</th><th>Employment</th><th>Account</th><th>Assignment</th><th><span className="sr">Actions</span></th></tr></thead>
            <tbody>
              {filteredUsers.length ? filteredUsers.map((entry) => {
                const entryRole = normalizeRole(entry.role);
                const canEditEntry = canManage && !(actorRole === 'hr' && isHrRestrictedRole(entryRole));
                const departmentName = departments.find((d) => d.id === entry.department_id)?.name || entry.department_name || '—';
                const a = acct(entry.account_status);
                return (
                  <tr key={entry.id} style={a !== 'active' ? { opacity: 0.7 } : undefined}>
                    <td data-l="Name">
                      <span className="who">
                        <span className="av">{String(entry.name || '?').trim().split(/\s+/).map((w: string) => w[0] || '').join('').slice(0, 2).toUpperCase()}</span>
                        <span><b>{entry.name}</b><small>{entry.email}</small></span>
                      </span>
                    </td>
                    <td data-l="Role"><span className={`pill ${ROLE_TONE[entryRole] || 'n'}`}>{getRoleLabel(entryRole)}</span></td>
                    <td data-l="Department" className="sub">{departmentName}</td>
                    <td data-l="Time zone" className="sub">
                      {isAgentTrackedRole(entryRole) ? (() => {
                        const z = personZone(entry, workspaceZone);
                        const travel = zoneChanged(entry) && !kept.includes(`${entry.id}|${entry.detected_time_zone}`);
                        return (
                          <>
                            <span title={z.zone}>{zoneCity(z.zone)} <span className="mono note">{zoneShort(z.zone)}</span></span>
                            {z.source !== 'confirmed' && <div className="note">{z.source}</div>}
                            {canSetZone && <div><button type="button" className="btn sm gh" onClick={() => editZone(entry)}>Change</button></div>}
                            {travel && (
                              <div className="note" style={{ color: 'var(--amber)' }}>
                                Time zone changed: travelling? Now in {zoneCity(entry.detected_time_zone)} ({zoneShort(entry.detected_time_zone)}).
                                {canSetZone && (
                                  <div className="row" style={{ gap: 6, marginTop: 4 }}>
                                    <button type="button" className="btn sm" onClick={() => void savePersonZone(entry, entry.detected_time_zone)}>Confirm new zone</button>
                                    <button type="button" className="btn sm gh" onClick={() => keepZone(entry)}>Keep</button>
                                  </div>
                                )}
                              </div>
                            )}
                          </>
                        );
                      })() : '—'}
                    </td>
                    <td data-l="Employment" className="sub">{employmentTypeLabel(entry.employment_type)}</td>
                    <td data-l="Account"><span className={`pill ${ACCT_TONE[a] || 'n'}`}>{accountStatusLabel(entry.account_status) || 'Active'}</span>{entry.status && entry.status !== 'Active' && <div className="note">{entry.status}</div>}</td>
                    <td data-l="Assignment" className="sub">
                      {entryRole === 'client'
                        ? `${entry.assigned_employee_name || 'No one'}${entry.assignment_shift_type ? ` · ${getShiftLabel(entry.assignment_shift_type, viewerTimeZone)}` : ''}`
                        : '—'}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {canEditEntry && <button type="button" className="btn sm" onClick={() => { setError(''); startEdit(entry); }}>Manage</button>}
                      {canDelete && <button type="button" className="btn sm d" aria-label={`Delete ${entry.name}`} onClick={() => { setError(''); setDeleting(entry); }}><Icon name="trash" size={14} /></button>}
                    </td>
                  </tr>
                );
              }) : <tr><td colSpan={8} className="empty">Nobody matches these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="hd" style={{ borderTop: '1px solid var(--line-soft)', borderBottom: 0 }}>
          <span className="note">Showing {filteredUsers.length}</span>
          {filtersOn && (
            <button type="button" className="btn sm gh" onClick={() => { setFilter('search', ''); setFilter('role', ''); setFilter('departmentId', ''); setFilter('employmentType', ''); }}>Clear filters</button>
          )}
        </div>
      </section>

      {show && canManage && (
        <div className="ov" onMouseDown={(e) => { if (e.target === e.currentTarget) closeForm(); }}>
          <div className="dlg" role="dialog" aria-modal="true" aria-labelledby="user-form-title" style={{ width: 'min(620px,100%)' }}>
            <div className="hd">
              <h2 id="user-form-title">{editing ? `Manage ${editing.name}` : 'Add a user'}</h2>
              <button type="button" className="btn gh sm" aria-label="Close" onClick={closeForm}><Icon name="x" /></button>
            </div>
            <form className="bdy" id="user-form" onSubmit={save}>
              <div className="fld"><label htmlFor="u-n">Full name</label><input id="u-n" className="in" value={form.name} onChange={(e) => setField('name', e.target.value)} autoFocus /></div>
              <div className="fld"><label htmlFor="u-e">Work email</label><input id="u-e" className="in" type="email" value={form.email} onChange={(e) => setField('email', e.target.value)} placeholder="name@company.com" /></div>
              <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="fld"><label htmlFor="u-r">Role</label>
                  <select id="u-r" className="in" value={form.role} onChange={(e) => setField('role', e.target.value)}>
                    {selectableRoles.map((r) => <option key={r} value={r}>{getRoleLabel(r as any)}</option>)}
                  </select>
                </div>
                <div className="fld"><label htmlFor="u-d">Department</label>
                  <select id="u-d" className="in" value={form.departmentId} onChange={(e) => setField('departmentId', e.target.value)}>
                    <option value="">{form.role === 'employee' ? 'Choose a department' : 'No department'}</option>
                    {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </div>
                {form.role === 'client' && (
                  <>
                    <div className="fld"><label htmlFor="u-ae">Assigned employee</label>
                      <select id="u-ae" className="in" value={form.assignedEmployeeId} onChange={(e) => setField('assignedEmployeeId', e.target.value)}>
                        <option value="">No assigned employee</option>
                        {employees.map((emp) => <option key={emp.id} value={emp.id}>{emp.name}</option>)}
                      </select>
                    </div>
                    <div className="fld"><label htmlFor="u-sh">Assignment time</label>
                      <select id="u-sh" className="in" value={form.assignmentShiftType} disabled={!form.assignedEmployeeId} onChange={(e) => setField('assignmentShiftType', e.target.value)}>
                        {availableShiftOptions.map((o) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>)}
                      </select>
                    </div>
                  </>
                )}
                <div className="fld"><label htmlFor="u-m">Employment</label>
                  <select id="u-m" className="in" value={form.employmentType} onChange={(e) => setField('employmentType', e.target.value)}>
                    {EMPLOYMENT_TYPES.map((o) => <option key={o.value || 'blank'} value={o.value}>{o.value ? o.label : 'Not set'}</option>)}
                  </select>
                </div>
                <div className="fld"><label htmlFor="u-a">Account</label>
                  <select id="u-a" className="in" value={form.accountStatus} onChange={(e) => setField('accountStatus', e.target.value)}>
                    {ACCOUNT_STATUSES.map((o) => {
                      const blocked = (o.value === '' || o.value === 'active') && actorRole !== 'superadmin' && isInactiveAccountStatus(editing?.account_status);
                      return <option key={o.value || 'blank'} value={o.value} disabled={blocked}>{o.value ? o.label : 'Not set'}</option>;
                    })}
                  </select>
                </div>
                <div className="fld"><label htmlFor="u-p">{editing ? 'New password (optional)' : 'Password'}</label><input id="u-p" className="in" type="password" value={form.password} onChange={(e) => setField('password', e.target.value)} /></div>
                <div className="fld"><label htmlFor="u-p2">Confirm password</label><input id="u-p2" className="in" type="password" value={form.confirmPassword} onChange={(e) => setField('confirmPassword', e.target.value)} /></div>
              </div>
              {form.role === 'client' && form.assignedEmployeeId && currentEmployeeAssignments.length > 0 && (
                <div className="note">Already assigned: {currentEmployeeAssignments.map((x) => `${x.clientName} (${getShiftLabel(x.shiftType, viewerTimeZone)})`).join(', ')}</div>
              )}
              <div className="note">Changing the account to Left or Terminated stops tracking right away. Past data is kept.</div>
              {error && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{error}</div>}
            </form>
            <div className="ft">
              <button type="button" className="btn" onClick={closeForm}>Cancel</button>
              <button type="submit" form="user-form" className="btn p" disabled={saving}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Create user'}</button>
            </div>
          </div>
        </div>
      )}

      {deleting && (
        <div className="ov" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) setDeleting(null); }}>
          <div className="dlg" role="dialog" aria-modal="true" aria-labelledby="delete-user-title">
            <div className="hd"><h2 id="delete-user-title">Delete {deleting.name}?</h2><button type="button" className="btn gh sm" aria-label="Close" onClick={() => setDeleting(null)}><Icon name="x" /></button></div>
            <div className="bdy">
              <p className="sub" style={{ margin: 0 }}>This permanently deletes {deleting.name} ({deleting.email}). It can’t be undone. To stop tracking but keep the record, set the account to Left instead.</p>
              {error && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{error}</div>}
            </div>
            <div className="ft">
              <button type="button" className="btn" disabled={saving} onClick={() => { setDeleting(null); setError(''); }}>Cancel</button>
              <button type="button" className="btn d" disabled={saving} onClick={() => void removeUser()}>{saving ? 'Deleting…' : 'Delete user'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
