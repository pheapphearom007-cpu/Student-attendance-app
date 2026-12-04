// ============================================================
//  MANAGE CLASSES HELPERS
// ============================================================

function openClassModal(id = null) {
  const teachers = DB.get('teachers');
  const c = id ? DB.get('classes').find((x) => x.id === id) : null;
  document.getElementById('modal-title').textContent = c ? 'Edit Class' : 'Create Class';
  document.getElementById('modal-body').innerHTML = `
    <div id="m-alert" class="hidden alert alert-danger"></div>
    <div class="form-group"><label>Class Name</label><input id="m-cname" value="${c ? escapeHtml(c.name) : ''}" placeholder="e.g. Grade 10-A"></div>
    <div class="form-group"><label>Assign Teacher</label><select id="m-tid">
      <option value="">No Teacher</option>
      ${teachers.map((t) => `<option value="${Number(t.id)}" ${c && c.teacher_id === t.id ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
    </select></div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-primary" onclick="saveClass(${Number(id) || 0})"><i class="ti ti-check"></i> Save</button>
      <button class="btn btn-secondary" onclick="closeModal()">Cancel</button>
    </div>`;
  showModal();
}

async function saveClass(id) {
  const name = document.getElementById('m-cname').value.trim();
  const teacher_id = parseInt(document.getElementById('m-tid').value, 10) || null;
  const alertEl = document.getElementById('m-alert');

  if (!name) {
    alertEl.textContent = 'Class name is required.';
    alertEl.classList.remove('hidden');
    return;
  }

  try {
    const res = await apiFetch(id ? `/classes/${id}` : '/classes', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify({ name, teacher_id })
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alertEl.textContent = err.error || err.message || 'Server error ' + res.status;
      alertEl.classList.remove('hidden');
      return;
    }

    closeModal();
    await syncWithBackend(false);
    if (typeof renderClasses === 'function') renderClasses();
  } catch (error) {
    alertEl.textContent = 'Network error while saving class.';
    alertEl.classList.remove('hidden');
  }
}

async function deleteClass(id) {
  const c = DB.get('classes').find((x) => x.id === id);
  const label = c ? `"${c.name}"` : `ID #${id}`;
  if (!confirm(`Are you sure you want to delete class ${label}? Enrolled students will be unassigned.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/classes/${id}`, { method: 'DELETE' });
    if (res.ok) {
      await syncWithBackend(false);
      if (typeof renderClasses === 'function') renderClasses();
    } else {
      const err = await res.json().catch(() => ({}));
      alert('Failed to delete class: ' + (err.error || err.message || 'Server error ' + res.status));
    }
  } catch (error) {
    console.error('Error deleting class:', error);
    alert('Network error while deleting class.');
  }
}
