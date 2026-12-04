// ============================================================
//  MANAGE TEACHERS HELPERS
// ============================================================

function exportTeachersCSV() {
  downloadAuthenticatedFile('/export/teachers.csv', 'teachers_list.csv');
}

function openTeacherModal(id = null) {
  const t = id ? DB.get('teachers').find((x) => x.id === id) : null;
  document.getElementById('modal-title').textContent = t ? 'Edit Teacher' : 'Add Teacher';
  document.getElementById('modal-body').innerHTML = `
    <div id="m-alert" class="hidden alert alert-danger"></div>
    <div class="form-group"><label>Full Name</label><input id="m-name" value="${t ? escapeHtml(t.name) : ''}" placeholder="Full Name"></div>
    <div class="form-group"><label>Email</label><input id="m-email" type="email" value="${t ? escapeHtml(t.email) : ''}" placeholder="Email"></div>
    <div class="form-group"><label>${t ? 'New Password (optional)' : 'Initial Password (min 8 chars: upper, lower, number)'}</label><input id="m-pwd" type="password" value="" placeholder="${t ? 'Leave blank to keep current' : 'Strong initial password'}"></div>
    <div class="form-group"><label>Subject</label><input id="m-subj" value="${t ? escapeHtml(t.subject || '') : ''}" placeholder="e.g. Mathematics"></div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-primary" onclick="saveTeacher(${Number(id) || 0})"><i class="ti ti-check"></i> Save</button>
      <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
    </div>`;
  showModal();
}

async function saveTeacher(id) {
  const name = document.getElementById('m-name').value.trim();
  const email = document.getElementById('m-email').value.trim();
  const pwd = document.getElementById('m-pwd').value;
  const subject = document.getElementById('m-subj').value.trim();
  const alertEl = document.getElementById('m-alert');

  if (!name || !email) {
    alertEl.textContent = 'Name and email are required.';
    alertEl.classList.remove('hidden');
    return;
  }
  if (!id && !pwd) {
    alertEl.textContent = 'A strong initial password is required.';
    alertEl.classList.remove('hidden');
    return;
  }

  try {
    const body = { name, email, subject };
    if (pwd) body.password = pwd;

    const res = await apiFetch(id ? `/teachers/${id}` : '/teachers', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alertEl.textContent = err.error || err.message || 'Server error ' + res.status;
      alertEl.classList.remove('hidden');
      return;
    }

    closeModal();
    await syncWithBackend(false);
    if (typeof renderTeachers === 'function') renderTeachers();
  } catch (error) {
    alertEl.textContent = 'Network error while saving teacher.';
    alertEl.classList.remove('hidden');
  }
}

async function issueTeacherResetToken(id) {
  if (!confirm('Generate a 15-minute single-use password reset token for this teacher?')) return;
  try {
    const res = await apiFetch(`/admin/users/teacher/${id}/reset-password`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      alert(data.message || 'Failed to generate reset token.');
      return;
    }
    document.getElementById('modal-title').textContent = 'Teacher Password Reset Token';
    document.getElementById('modal-body').innerHTML = `
      <p style="font-size:13px;color:var(--gray-600);margin-bottom:10px">Share this one-time token securely with the teacher (expires in 15 minutes):</p>
      <input type="text" readonly value="${escapeHtml(data.resetToken)}" onclick="this.select()">
      <div style="margin-top:12px"><button class="btn btn-primary" onclick="closeModal()">Done</button></div>
    `;
    showModal();
  } catch (err) {
    alert('Failed to generate reset token.');
  }
}

async function deleteTeacher(id) {
  const t = DB.get('teachers').find((x) => x.id === id);
  const label = t ? `"${t.name}" (${t.email})` : `ID #${id}`;
  if (!confirm(`Are you sure you want to delete teacher ${label}? Any assigned classes will become unassigned.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/teachers/${id}`, { method: 'DELETE' });
    if (res.ok) {
      await syncWithBackend(false);
      if (typeof renderTeachers === 'function') renderTeachers();
    } else {
      const err = await res.json().catch(() => ({}));
      alert('Failed to delete teacher: ' + (err.error || err.message || 'Server error ' + res.status));
    }
  } catch (error) {
    console.error('Error deleting teacher:', error);
    alert('Network error while deleting teacher.');
  }
}
