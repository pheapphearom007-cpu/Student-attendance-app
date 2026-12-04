// ============================================================
//  SHARED DATA STORE & SECURITY UTILITIES (HTTPONLY SESSION + API)
// ============================================================
const API_URL = (function () {
  if (typeof window !== 'undefined' && window.location && window.location.origin && window.location.origin !== 'null') {
    return window.location.origin + '/api';
  }
  return '/api';
})();

function getLocalDateString() {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function sanitizeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@\t\r]/.test(str.trimStart())) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

const memoryStore = {
  classes: [],
  teachers: [],
  students: [],
  attendance: []
};

const LEGACY_STORAGE_KEYS = [
  'atk_token',
  'atk_currentUser',
  'atk_classes',
  'atk_teachers',
  'atk_students',
  'atk_attendance',
  'atk_admin',
  'atk_initialized'
];

function purgeLegacyBrowserStorage() {
  try {
    LEGACY_STORAGE_KEYS.forEach((k) => {
      localStorage.removeItem(k);
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(k);
      }
    });
  } catch (e) {
    // Ignore storage access restrictions
  }
}

purgeLegacyBrowserStorage();

const DB = {
  get(key) {
    const val = memoryStore[key];
    return Array.isArray(val) ? val.slice() : [];
  },
  set(key, val) {
    memoryStore[key] = Array.isArray(val) ? val : [];
  },
  getObj(key, def = {}) {
    const val = memoryStore[key];
    return val && typeof val === 'object' && !Array.isArray(val) ? val : def;
  },
  setObj(key, val) {
    memoryStore[key] = val && typeof val === 'object' ? val : {};
  }
};

let currentUser = null;
let lastDataEtag = '';
let syncIntervalId = null;
let activeRenderCallback = null;

function clearClientSession() {
  if (syncIntervalId) {
    clearInterval(syncIntervalId);
    syncIntervalId = null;
  }
  lastDataEtag = '';
  currentUser = null;
  memoryStore.classes = [];
  memoryStore.teachers = [];
  memoryStore.students = [];
  memoryStore.attendance = [];
  purgeLegacyBrowserStorage();
  document.cookie = 'atk_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT';
}

function getCurrentUser() {
  return currentUser;
}

function setCurrentUser(user) {
  currentUser = user || null;
}

async function apiFetch(endpoint, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  return fetch(`${API_URL}${endpoint}`, {
    ...options,
    headers,
    credentials: 'same-origin'
  });
}

function triggerActivePageRender() {
  try {
    if (typeof activeRenderCallback === 'function') {
      activeRenderCallback(getCurrentUser());
      return;
    }
    if (typeof renderDashboard === 'function') renderDashboard();
    if (typeof renderStudents === 'function') renderStudents();
    if (typeof renderTeachers === 'function') renderTeachers();
    if (typeof renderClasses === 'function') renderClasses();
    if (typeof renderReports === 'function') renderReports();
  } catch (e) {
    console.warn('Realtime render notice:', e);
  }
}

async function syncWithBackend(triggerRender = false) {
  try {
    const headers = {};
    if (lastDataEtag) {
      headers['If-None-Match'] = lastDataEtag;
    }
    const res = await apiFetch('/db/all', { headers });
    if (res.status === 304) return true;
    if (res.status === 401) {
      clearClientSession();
      window.location.href = 'attendance_system.html';
      return false;
    }
    if (res.ok) {
      const etag = res.headers.get('ETag') || '';
      const data = await res.json();
      const changed = etag !== lastDataEtag || !lastDataEtag;
      lastDataEtag = etag || '1';
      DB.set('classes', data.classes || []);
      DB.set('teachers', data.teachers || []);
      DB.set('students', data.students || []);
      DB.set('attendance', data.attendance || []);
      const syncErrBanner = document.getElementById('sync-error-banner');
      if (syncErrBanner) syncErrBanner.remove();
      if (triggerRender && changed) {
        triggerActivePageRender();
      }
      return true;
    }
  } catch (err) {
    // Network error handled by caller
  }
  return false;
}

function startRealtimeSync() {
  if (syncIntervalId) clearInterval(syncIntervalId);
  syncIntervalId = setInterval(() => {
    if (document.visibilityState === 'visible') {
      syncWithBackend(true);
    }
  }, 15000);
}

async function logout() {
  try {
    await apiFetch('/logout', { method: 'POST' });
  } catch (e) {
    // Proceed with local cleanup even if network fails
  }
  clearClientSession();
  window.location.href = 'attendance_system.html';
}

async function checkAuth(requiredRole) {
  try {
    const res = await apiFetch('/auth/me');
    if (!res.ok) {
      clearClientSession();
      window.location.href = 'attendance_system.html';
      return null;
    }
    const data = await res.json();
    if (!data.success || !data.user) {
      clearClientSession();
      window.location.href = 'attendance_system.html';
      return null;
    }
    if (requiredRole && data.user.role !== requiredRole) {
      clearClientSession();
      window.location.href = 'attendance_system.html';
      return null;
    }
    setCurrentUser(data.user);
    return data.user;
  } catch (e) {
    clearClientSession();
    window.location.href = 'attendance_system.html';
    return null;
  }
}

async function initProtectedPage(requiredRole, renderCallback) {
  const layout = document.getElementById('app-layout');
  if (layout) layout.classList.add('hidden');

  const user = await checkAuth(requiredRole);
  if (!user) return null;

  activeRenderCallback = typeof renderCallback === 'function' ? renderCallback : null;
  initLayout();
  if (layout) layout.classList.remove('hidden');

  if (user.must_change_password) {
    openChangePasswordModal(true);
    return user;
  }

  const synced = await syncWithBackend(false);
  if (!synced) {
    const mainEl = document.getElementById('main-content');
    if (mainEl && !document.getElementById('sync-error-banner')) {
      const banner = document.createElement('div');
      banner.id = 'sync-error-banner';
      banner.className = 'alert alert-danger';
      banner.textContent = 'Unable to load records from the database. Please check the server connection.';
      mainEl.insertBefore(banner, mainEl.firstChild);
    }
  }
  if (activeRenderCallback) {
    activeRenderCallback(user);
  }
  startRealtimeSync();
  return user;
}

function initLayout() {
  const user = getCurrentUser();
  if (!user) return;

  const avatar = document.getElementById('user-avatar');
  if (avatar) {
    avatar.innerHTML = '<img src="Picture1.png" alt="User Avatar">';
    avatar.className = 'avatar';
    if (user.role === 'teacher') avatar.classList.add('green');
    if (user.role === 'student') avatar.classList.add('amber');
  }

  const nameEl = document.getElementById('user-name-display');
  if (nameEl) nameEl.textContent = user.name || '';

  const emailEl = document.getElementById('user-email-display');
  if (emailEl) emailEl.textContent = user.email || '';

  const badgeEl = document.getElementById('role-badge');
  if (badgeEl && user.role) badgeEl.textContent = user.role.charAt(0).toUpperCase() + user.role.slice(1);

  const navs = {
    admin: [
      { icon: 'ti-layout-dashboard', label: 'Dashboard', page: 'admin-dashboard.html' },
      { icon: 'ti-users', label: 'Students', page: 'admin-students.html' },
      { icon: 'ti-chalkboard', label: 'Teachers', page: 'admin-teachers.html' },
      { icon: 'ti-school', label: 'Classes', page: 'admin-classes.html' },
      { icon: 'ti-report-analytics', label: 'Attendance Reports', page: 'admin-reports.html' }
    ],
    teacher: [
      { icon: 'ti-layout-dashboard', label: 'Dashboard', page: 'teacher-dashboard.html' },
      { icon: 'ti-calendar-plus', label: 'Take Attendance', page: 'teacher-attendance.html' },
      { icon: 'ti-history', label: 'Attendance History', page: 'teacher-history.html' },
      { icon: 'ti-chart-bar', label: 'Reports', page: 'teacher-reports.html' }
    ],
    student: [
      { icon: 'ti-layout-dashboard', label: 'Dashboard', page: 'student-dashboard.html' },
      { icon: 'ti-calendar-stats', label: 'My Attendance', page: 'student-attendance.html' },
      { icon: 'ti-chart-pie', label: 'Statistics', page: 'student-stats.html' }
    ]
  };

  const nav = document.getElementById('sidebar-nav');
  if (nav && user.role) {
    nav.innerHTML = '';
    const items = navs[user.role] || [];
    const currentPage = window.location.pathname.split('/').pop();

    items.forEach((item) => {
      const btn = document.createElement('button');
      btn.className = 'nav-item' + (item.page === currentPage ? ' active' : '');
      btn.innerHTML = `<i class="ti ${escapeHtml(item.icon)}"></i><span>${escapeHtml(item.label)}</span>`;
      btn.onclick = () => {
        window.location.href = item.page;
      };
      nav.appendChild(btn);
    });
  }

  const footer = document.querySelector('.sidebar-footer');
  if (footer && !document.getElementById('change-pwd-nav-btn')) {
    const pwdBtn = document.createElement('button');
    pwdBtn.id = 'change-pwd-nav-btn';
    pwdBtn.className = 'nav-item';
    pwdBtn.innerHTML = '<i class="ti ti-lock"></i><span>Change Password</span>';
    pwdBtn.onclick = () => openChangePasswordModal(false);
    footer.insertBefore(pwdBtn, footer.firstChild);
  }
}

function openChangePasswordModal(forced = false) {
  const titleEl = document.getElementById('modal-title');
  const bodyEl = document.getElementById('modal-body');
  if (!titleEl || !bodyEl) return;

  titleEl.textContent = forced ? 'Password Update Required' : 'Change Password';
  bodyEl.innerHTML = `
    <div id="cp-alert" class="hidden alert"></div>
    ${forced ? '<p style="font-size:13px;color:var(--gray-600);margin-bottom:12px">Your account requires a new personal password before continuing.</p>' : ''}
    <div class="form-group"><label>Current Password</label><input id="cp-current" type="password" placeholder="Current password" autocomplete="current-password"></div>
    <div class="form-group"><label>New Password</label><input id="cp-new" type="password" placeholder="Min 8 chars (upper, lower, number)" autocomplete="new-password"></div>
    <div class="form-group"><label>Confirm New Password</label><input id="cp-confirm" type="password" placeholder="Confirm new password" autocomplete="new-password"></div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-primary" onclick="submitChangePassword(${Boolean(forced)})"><i class="ti ti-check"></i> Update Password</button>
      ${forced ? '<button class="btn btn-secondary" onclick="logout()">Sign out</button>' : '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>'}
    </div>
  `;
  const overlay = document.getElementById('modal-overlay');
  if (overlay) {
    overlay.dataset.forced = forced ? '1' : '0';
    overlay.classList.remove('hidden');
  }
}

async function submitChangePassword(forced = false) {
  const currentPassword = document.getElementById('cp-current').value;
  const newPassword = document.getElementById('cp-new').value;
  const confirmPassword = document.getElementById('cp-confirm').value;
  const alertEl = document.getElementById('cp-alert');

  if (!currentPassword || !newPassword || !confirmPassword) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'All password fields are required.';
    return;
  }
  if (newPassword !== confirmPassword) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'New passwords do not match.';
    return;
  }

  try {
    const res = await apiFetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      alertEl.className = 'alert alert-danger';
      alertEl.textContent = data.message || 'Failed to change password.';
      return;
    }

    const user = getCurrentUser();
    if (user) {
      setCurrentUser({ ...user, must_change_password: false });
    }
    const overlay = document.getElementById('modal-overlay');
    if (overlay) overlay.dataset.forced = '0';
    closeModal();
    if (forced) {
      await syncWithBackend(false);
      if (typeof activeRenderCallback === 'function') {
        activeRenderCallback(getCurrentUser());
      }
      startRealtimeSync();
    }
  } catch (err) {
    alertEl.className = 'alert alert-danger';
    alertEl.textContent = 'Server error while changing password.';
  }
}

function recentAttTable(att) {
  const students = DB.get('students');
  const classes = DB.get('classes');
  if (!att.length) {
    return '<div class="empty-state"><i class="ti ti-calendar-off"></i><p>No attendance records recorded yet. Waiting for teacher submissions.</p></div>';
  }
  return `<table><thead><tr><th>Student</th><th>Class</th><th>Date</th><th>Status</th><th>Remark</th></tr></thead><tbody>
    ${att
      .map((a) => {
        const s = students.find((x) => x.id === a.student_id) || { name: 'Unknown' };
        const c = classes.find((x) => x.id === a.class_id) || { name: 'Unknown' };
        return `<tr><td>${escapeHtml(s.name)}</td><td>${escapeHtml(c.name)}</td><td>${escapeHtml(a.date)}</td><td><span class="badge badge-${escapeHtml(a.status)}">${escapeHtml(a.status)}</span></td><td style="color:var(--gray-600);font-size:13px">${escapeHtml(a.remark || '—')}</td></tr>`;
      })
      .join('')}
  </tbody></table>`;
}

function showModal() {
  document.getElementById('modal-overlay').classList.remove('hidden');
}

function closeModal(e) {
  const overlay = document.getElementById('modal-overlay');
  if (overlay && overlay.dataset.forced === '1') return;
  if (e && e.target !== overlay) return;
  if (overlay) overlay.classList.add('hidden');
}

async function downloadAuthenticatedFile(endpoint, fallbackFilename) {
  try {
    const res = await apiFetch(endpoint);
    if (res.status === 401) {
      clearClientSession();
      window.location.href = 'attendance_system.html';
      return;
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(err.message || err.error || `Export failed (HTTP ${res.status})`);
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackFilename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    alert('Failed to download export file.');
  }
}
