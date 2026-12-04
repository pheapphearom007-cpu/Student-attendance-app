// ============================================================
//  MANAGE STUDENTS HELPERS
// ============================================================

function exportStudentsCSV() {
  downloadAuthenticatedFile('/export/students.csv', 'students_list.csv');
}

function openStudentModal(id = null) {
  const classes = DB.get('classes');
  const s = id ? DB.get('students').find((x) => x.id === id) : null;
  document.getElementById('modal-title').textContent = s ? 'Edit Student' : 'Add Student';
  document.getElementById('modal-body').innerHTML = `
    <div id="m-alert" class="hidden alert alert-danger"></div>
    <div class="form-group"><label>Full Name</label><input id="m-name" value="${s ? escapeHtml(s.name) : ''}" placeholder="Full Name"></div>
    <div class="form-group"><label>Email</label><input id="m-email" type="email" value="${s ? escapeHtml(s.email) : ''}" placeholder="Email"></div>
    <div class="form-group"><label>${s ? 'New Password (optional)' : 'Initial Password (min 8 chars: upper, lower, number)'}</label><input id="m-pwd" type="password" value="" placeholder="${s ? 'Leave blank to keep current' : 'Strong initial password'}"></div>
    <div class="form-group"><label>Phone</label><input id="m-phone" value="${s ? escapeHtml(s.phone || '') : ''}" placeholder="Phone Number"></div>
    <div class="form-group"><label>Class</label><select id="m-class">
      <option value="">Select Class</option>
      ${classes.map((c) => `<option value="${Number(c.id)}" ${s && s.class_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
    </select></div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-primary" onclick="saveStudent(${Number(id) || 0})"><i class="ti ti-check"></i> Save</button>
      <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
    </div>`;
  showModal();
}

async function saveStudent(id) {
  const name = document.getElementById('m-name').value.trim();
  const email = document.getElementById('m-email').value.trim();
  const pwd = document.getElementById('m-pwd').value;
  const phone = document.getElementById('m-phone').value.trim();
  const class_id = parseInt(document.getElementById('m-class').value, 10) || null;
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
    const body = { name, email, class_id, phone };
    if (pwd) body.password = pwd;

    const res = await apiFetch(id ? `/students/${id}` : '/students', {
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
    if (typeof renderStudents === 'function') renderStudents(document.getElementById('student-search')?.value || '');
  } catch (error) {
    alertEl.textContent = 'Network error while saving student.';
    alertEl.classList.remove('hidden');
  }
}

async function issueStudentResetToken(id) {
  if (!confirm('Generate a 15-minute single-use password reset token for this student?')) return;
  try {
    const res = await apiFetch(`/admin/users/student/${id}/reset-password`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      alert(data.message || 'Failed to generate reset token.');
      return;
    }
    document.getElementById('modal-title').textContent = 'Student Password Reset Token';
    document.getElementById('modal-body').innerHTML = `
      <p style="font-size:13px;color:var(--gray-600);margin-bottom:10px">Share this one-time token securely with the student (expires in 15 minutes):</p>
      <input type="text" readonly value="${escapeHtml(data.resetToken)}" onclick="this.select()">
      <div style="margin-top:12px"><button class="btn btn-primary" onclick="closeModal()">Done</button></div>
    `;
    showModal();
  } catch (err) {
    alert('Failed to generate reset token.');
  }
}

async function deleteStudent(id) {
  const s = DB.get('students').find((x) => x.id === id);
  const label = s ? `"${s.name}" (${s.email})` : `ID #${id}`;
  if (!confirm(`Are you sure you want to delete student ${label}? Historical attendance records will be preserved.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/students/${id}`, { method: 'DELETE' });
    if (res.ok) {
      await syncWithBackend(false);
      if (typeof renderStudents === 'function') renderStudents(document.getElementById('student-search')?.value || '');
    } else {
      const err = await res.json().catch(() => ({}));
      alert('Failed to delete student: ' + (err.error || err.message || 'Server error ' + res.status));
    }
  } catch (error) {
    console.error('Error deleting student:', error);
    alert('Network error while deleting student.');
  }
}
