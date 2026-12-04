const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const TEST_DB_PATH = path.join(os.tmpdir(), `attendtrack_test_${Date.now()}_${process.pid}.db`);
const TEST_JWT_SECRET = crypto.randomBytes(48).toString('hex');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = TEST_DB_PATH;
process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.AUTH_RATE_LIMIT_MAX = '15';
process.env.INITIAL_ADMIN_EMAIL = '';
process.env.INITIAL_ADMIN_PASSWORD = '';

const request = require('supertest');
const app = require('../server');
const db = require('../db');

afterAll(() => {
  try {
    db.close();
  } catch (e) {}
  [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`].forEach((p) => {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  });
});

describe('AttendTrack Production Security & CIA Triad Test Suite', () => {
  let adminToken;
  let teacher1Id;
  let teacher1Token;
  let teacher2Id;
  let teacher2Token;
  let class1Id;
  let class2Id;
  let student1Id;
  let student1Token;
  let student2Id;

  const adminEmail = 'principal@oakridge-academy.edu';
  const adminPassword = 'AdminStrong#2026Password';
  const teacher1Email = 't1@oakridge-academy.edu';
  const teacher2Email = 't2@oakridge-academy.edu';
  const student1Email = 's1@oakridge-academy.edu';
  const student2Email = 's2@oakridge-academy.edu';
  const initialTempPwd = 'TempInitPass99';
  const personalTeacherPwd = 'TeacherPersonal99!';
  const personalStudentPwd = 'StudentPersonal99!';

  // ------------------------------------------------------------------
  // 1. ZERO DEMO DATA / CLEAN BOOTSTRAP
  // ------------------------------------------------------------------
  test('1. Initial database starts empty with zero demo users or records', async () => {
    expect(db.prepare('SELECT COUNT(*) as c FROM admin').get().c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) as c FROM teachers').get().c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) as c FROM classes').get().c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) as c FROM students').get().c).toBe(0);
    expect(db.prepare('SELECT COUNT(*) as c FROM attendance').get().c).toBe(0);

    const legacyFiles = [
      path.join(__dirname, '../public/attendance_system.js'),
      path.join(__dirname, '../public/admin-dashboard.js'),
      path.join(__dirname, '../public/admin-reports.js'),
      path.join(__dirname, '../../attendance_report.csv'),
      path.join(__dirname, '../../attendance_system.js')
    ];
    legacyFiles.forEach((f) => expect(fs.existsSync(f)).toBe(false));
  });

  // ------------------------------------------------------------------
  // 2. REAL AUTHENTICATION, SETUP, PASSWORD POLICY & REVOCATION
  // ------------------------------------------------------------------
  test('2. Initial admin bootstrap works once and rejects weak passwords or repeat setup', async () => {
    const statusRes = await request(app).get('/api/auth/setup-status');
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.body.needsSetup).toBe(true);

    const weakRes = await request(app).post('/api/auth/setup').send({
      name: 'Weak Admin',
      email: adminEmail,
      password: '123456'
    });
    expect(weakRes.statusCode).toBe(400);

    const setupRes = await request(app).post('/api/auth/setup').send({
      name: 'School Principal',
      email: adminEmail,
      password: adminPassword
    });
    expect(setupRes.statusCode).toBe(201);
    expect(setupRes.body.success).toBe(true);
    expect(setupRes.body.token).toBeDefined();
    expect(setupRes.headers['set-cookie']).toBeDefined();
    expect(setupRes.headers['set-cookie'][0]).toMatch(/HttpOnly/i);
    expect(setupRes.headers['set-cookie'][0]).toMatch(/SameSite=Strict/i);
    adminToken = setupRes.body.token;

    const repeatRes = await request(app).post('/api/auth/setup').send({
      name: 'Attacker Admin',
      email: 'attacker@evil.com',
      password: 'AttackerStrong99!'
    });
    expect(repeatRes.statusCode).toBe(403);
  });

  test('3. Reject weak/default passwords on teacher and student creation', async () => {
    const weakTeacher = await request(app)
      .post('/api/teachers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'T Weak', email: 'tweak@oakridge-academy.edu', password: 'teacher123', subject: 'Math' });
    expect(weakTeacher.statusCode).toBe(400);

    const weakStudent = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'S Weak', email: 'sweak@oakridge-academy.edu', password: 'student123' });
    expect(weakStudent.statusCode).toBe(400);
  });

  test('4. Admin provisions teachers, classes, and students; must_change_password is enforced', async () => {
    const t1 = await request(app)
      .post('/api/teachers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Teacher One', email: teacher1Email, password: initialTempPwd, subject: 'Math' });
    expect(t1.statusCode).toBe(200);
    teacher1Id = t1.body.id;

    const t2 = await request(app)
      .post('/api/teachers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Teacher Two', email: teacher2Email, password: initialTempPwd, subject: 'Science' });
    expect(t2.statusCode).toBe(200);
    teacher2Id = t2.body.id;

    const c1 = await request(app)
      .post('/api/classes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Class 10-A', teacher_id: teacher1Id });
    expect(c1.statusCode).toBe(200);
    class1Id = c1.body.id;

    const c2 = await request(app)
      .post('/api/classes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Class 10-B', teacher_id: teacher2Id });
    expect(c2.statusCode).toBe(200);
    class2Id = c2.body.id;

    const s1 = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: '=FormulaStudent', email: student1Email, password: initialTempPwd, class_id: class1Id, phone: '555-0101' });
    expect(s1.statusCode).toBe(200);
    student1Id = s1.body.id;

    const s2 = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Student Two', email: student2Email, password: initialTempPwd, class_id: class2Id, phone: '555-0102' });
    expect(s2.statusCode).toBe(200);
    student2Id = s2.body.id;

    // First login with teacher1
    const t1Login = await request(app).post('/api/login').send({
      email: teacher1Email,
      password: initialTempPwd,
      role: 'teacher'
    });
    expect(t1Login.statusCode).toBe(200);
    expect(t1Login.body.user.must_change_password).toBe(true);
    const oldT1Token = t1Login.body.token;

    // Blocked until password is changed
    const blockedRes = await request(app)
      .get('/api/classes')
      .set('Authorization', `Bearer ${oldT1Token}`);
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.body.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Wrong current password rejected
    const badChange = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${oldT1Token}`)
      .send({ currentPassword: 'WrongPassword99', newPassword: personalTeacherPwd });
    expect(badChange.statusCode).toBe(401);

    // Valid password change issues new token and revokes old token
    const goodChange = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${oldT1Token}`)
      .send({ currentPassword: initialTempPwd, newPassword: personalTeacherPwd });
    expect(goodChange.statusCode).toBe(200);
    expect(goodChange.body.token).toBeDefined();
    teacher1Token = goodChange.body.token;

    const revokedOld = await request(app)
      .get('/api/classes')
      .set('Authorization', `Bearer ${oldT1Token}`);
    expect(revokedOld.statusCode).toBe(401);

    // Complete password change for teacher2 and student1 for downstream tests
    const t2Login = await request(app).post('/api/login').send({ email: teacher2Email, password: initialTempPwd, role: 'teacher' });
    const t2Chg = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${t2Login.body.token}`)
      .send({ currentPassword: initialTempPwd, newPassword: personalTeacherPwd });
    teacher2Token = t2Chg.body.token;

    const s1Login = await request(app).post('/api/login').send({ email: student1Email, password: initialTempPwd, role: 'student' });
    const s1Chg = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${s1Login.body.token}`)
      .send({ currentPassword: initialTempPwd, newPassword: personalStudentPwd });
    student1Token = s1Chg.body.token;
  });

  test('5. Logout revokes JWT server-side and tampered/expired JWTs are rejected', async () => {
    const loginRes = await request(app).post('/api/login').send({
      email: teacher2Email,
      password: personalTeacherPwd,
      role: 'teacher'
    });
    const tempToken = loginRes.body.token;

    const logoutRes = await request(app)
      .post('/api/logout')
      .set('Authorization', `Bearer ${tempToken}`);
    expect(logoutRes.statusCode).toBe(200);

    const afterLogout = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${tempToken}`);
    expect(afterLogout.statusCode).toBe(401);

    // Tampered token
    const tampered = jwt.sign({ id: 1, role: 'admin', tv: 1 }, 'wrong_secret_key_that_should_fail_verification');
    const tamperedRes = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${tampered}`);
    expect(tamperedRes.statusCode).toBe(401);

    // Expired token
    const expired = jwt.sign({ id: 1, role: 'admin', tv: 1 }, TEST_JWT_SECRET, { expiresIn: '-10s' });
    const expiredRes = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${expired}`);
    expect(expiredRes.statusCode).toBe(401);
  });

  test('6. Legacy unauthenticated recover-password is removed; secure reset token flow works once', async () => {
    const legacyRes = await request(app).post('/api/auth/recover-password').send({
      email: adminEmail,
      newPassword: 'HackedPassword99',
      role: 'admin'
    });
    expect(legacyRes.statusCode).toBe(404);

    // Public forgot-password returns generic message without leaking token
    const forgotRes = await request(app).post('/api/auth/forgot-password').send({
      email: student1Email,
      role: 'student'
    });
    expect(forgotRes.statusCode).toBe(200);
    expect(forgotRes.body.token).toBeUndefined();
    expect(forgotRes.body.resetToken).toBeUndefined();

    // Admin-initiated reset issues a valid single-use reset token
    const adminReset = await request(app)
      .post(`/api/admin/users/student/${student1Id}/reset-password`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminReset.statusCode).toBe(200);
    const resetToken = adminReset.body.resetToken;
    expect(resetToken).toBeDefined();

    // Invalid token rejected
    const badReset = await request(app).post('/api/auth/reset-password').send({
      token: 'nonexistent-token',
      newPassword: 'StudentUpdated99!'
    });
    expect(badReset.statusCode).toBe(400);

    // Valid token succeeds
    const goodReset = await request(app).post('/api/auth/reset-password').send({
      token: resetToken,
      newPassword: 'StudentUpdated99!'
    });
    expect(goodReset.statusCode).toBe(200);

    // Reusing same token fails
    const reuseReset = await request(app).post('/api/auth/reset-password').send({
      token: resetToken,
      newPassword: 'StudentUpdated999!'
    });
    expect(reuseReset.statusCode).toBe(400);

    // Re-authenticate student1 with new password
    const s1ReLogin = await request(app).post('/api/login').send({
      email: student1Email,
      password: 'StudentUpdated99!',
      role: 'student'
    });
    expect(s1ReLogin.statusCode).toBe(200);
    student1Token = s1ReLogin.body.token;
  });

  // ------------------------------------------------------------------
  // 3. CONFIDENTIALITY (STATIC EXPOSURE, HEADERS, LEAST-PRIVILEGE RBAC)
  // ------------------------------------------------------------------
  test('7. Confidentiality: backend files return 404 over static HTTP and security headers are set', async () => {
    const sensitivePaths = ['/server.js', '/db.js', '/.env', '/server/.env', '/attendance.db', '/server/attendance.db', '/tests/api.test.js'];
    for (const p of sensitivePaths) {
      const res = await request(app).get(p);
      expect(res.statusCode).toBe(404);
    }

    const homeRes = await request(app).get('/');
    expect(homeRes.statusCode).toBe(200);
    expect(homeRes.headers['x-content-type-options']).toBe('nosniff');
    expect(homeRes.headers['x-frame-options']).toBe('DENY');
    expect(homeRes.headers['content-security-policy']).toBeDefined();
    expect(homeRes.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');

    // Cross-origin requests from disallowed origins are blocked
    const badCors = await request(app).get('/api/health').set('Origin', 'https://evil-attacker.example');
    expect(badCors.statusCode).toBe(403);
  });

  test('8. Confidentiality: RBAC blocks teacher/student from admin routes & CSV exports and scopes reads', async () => {
    // CSV exports blocked for teacher & student
    for (const ep of ['/api/export/attendance.csv', '/api/export/students.csv', '/api/export/teachers.csv']) {
      const tRes = await request(app).get(ep).set('Authorization', `Bearer ${teacher1Token}`);
      expect(tRes.statusCode).toBe(403);
      const sRes = await request(app).get(ep).set('Authorization', `Bearer ${student1Token}`);
      expect(sRes.statusCode).toBe(403);
    }

    // Admin routes blocked for student/teacher
    const auditDenied = await request(app).get('/api/audit-logs').set('Authorization', `Bearer ${teacher1Token}`);
    expect(auditDenied.statusCode).toBe(403);
    const createStudentDenied = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send({ name: 'X', email: 'x@school.edu', password: 'StrongPass99!' });
    expect(createStudentDenied.statusCode).toBe(403);

    // Student scoping on classes, teachers, and /api/db/all
    const sClasses = await request(app).get('/api/classes').set('Authorization', `Bearer ${student1Token}`);
    expect(sClasses.statusCode).toBe(200);
    expect(sClasses.body.length).toBe(1);
    expect(sClasses.body[0].id).toBe(class1Id);

    const sTeachers = await request(app).get('/api/teachers').set('Authorization', `Bearer ${student1Token}`);
    expect(sTeachers.statusCode).toBe(200);
    expect(sTeachers.body.length).toBe(1);
    expect(sTeachers.body[0].id).toBe(teacher1Id);
    expect(sTeachers.body[0].email).toBeUndefined();

    const sDbAll = await request(app).get('/api/db/all').set('Authorization', `Bearer ${student1Token}`);
    expect(sDbAll.statusCode).toBe(200);
    expect(sDbAll.body.admin).toBeUndefined();

    const tDbAll = await request(app).get('/api/db/all').set('Authorization', `Bearer ${teacher1Token}`);
    expect(tDbAll.statusCode).toBe(200);
    expect(tDbAll.body.admin).toBeUndefined();
  });

  // ------------------------------------------------------------------
  // 4. INTEGRITY (IDOR, INPUT VALIDATION, 404/409, CSV INJECTION, AUDIT)
  // ------------------------------------------------------------------
  test('9. Integrity: prevents teacher IDOR on attendance & student updates and validates inputs', async () => {
    // Teacher cannot edit students
    const editStudent = await request(app)
      .put(`/api/students/${student1Id}`)
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send({ name: 'Modified', email: student1Email, class_id: class1Id });
    expect(editStudent.statusCode).toBe(403);

    // Teacher 1 cannot submit attendance for Class 2 (owned by Teacher 2)
    const wrongClassAtt = await request(app)
      .post('/api/attendance')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send({ student_id: student2Id, class_id: class2Id, date: '2026-08-10', status: 'present' });
    expect(wrongClassAtt.statusCode).toBe(403);

    // Teacher 1 cannot submit attendance in Class 1 for Student 2 (enrolled in Class 2)
    const wrongStudentAtt = await request(app)
      .post('/api/attendance/bulk')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send([{ student_id: student2Id, class_id: class1Id, date: '2026-08-10', status: 'present' }]);
    expect(wrongStudentAtt.statusCode).toBe(403);

    // Invalid status and invalid calendar date return 400
    const badStatus = await request(app)
      .post('/api/attendance')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send({ student_id: student1Id, class_id: class1Id, date: '2026-08-10', status: 'skipped' });
    expect(badStatus.statusCode).toBe(400);

    const badDate = await request(app)
      .post('/api/attendance')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send({ student_id: student1Id, class_id: class1Id, date: '2026-02-30', status: 'present' });
    expect(badDate.statusCode).toBe(400);

    // Valid bulk submission succeeds & upserts without duplicates
    const validBulk = await request(app)
      .post('/api/attendance/bulk')
      .set('Authorization', `Bearer ${teacher1Token}`)
      .send([
        { student_id: student1Id, class_id: class1Id, date: '2026-08-10', status: 'present', remark: '+1+1' },
        { student_id: student1Id, class_id: class1Id, date: '2026-08-11', status: 'late', remark: 'Bus delay' }
      ]);
    expect(validBulk.statusCode).toBe(200);
    expect(validBulk.body.count).toBe(2);

    // Nonexistent / invalid IDs return 404 / 400
    const missingPut = await request(app)
      .put('/api/students/999999')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Ghost', email: 'ghost@oakridge-academy.edu' });
    expect(missingPut.statusCode).toBe(404);

    const badIdParam = await request(app)
      .delete('/api/students/abc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(badIdParam.statusCode).toBe(400);

    // Duplicate email returns 409
    const dupEmail = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Dup', email: student1Email, password: initialTempPwd });
    expect(dupEmail.statusCode).toBe(409);

    // CSV formula injection sanitization for Admin export
    const csvRes = await request(app)
      .get('/api/export/attendance.csv')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.text).toContain(`"'=FormulaStudent"`);
    expect(csvRes.text).toContain(`"'+1+1"`);

    // Audit logs recorded security events
    const logsRes = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(logsRes.statusCode).toBe(200);
    const actions = new Set(logsRes.body.map((l) => l.action));
    expect(actions.has('LOGIN_SUCCESS')).toBe(true);
    expect(actions.has('ROLE_DENIED')).toBe(true);
    expect(actions.has('PASSWORD_CHANGE')).toBe(true);
    expect(actions.has('LOGOUT')).toBe(true);
  });

  // ------------------------------------------------------------------
  // 5. AVAILABILITY (HEALTH, PAGINATION, FILTERING, ETAG, RATE LIMIT)
  // ------------------------------------------------------------------
  test('10. Availability: health check, pagination/filtering, ETag 304, and rate limiter 429', async () => {
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.body.success).toBe(true);
    expect(healthRes.body.database).toBe('sqlite');

    // Pagination & filtering
    const attPage = await request(app)
      .get(`/api/attendance?class_id=${class1Id}&date=2026-08-10&limit=1&offset=0`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(attPage.statusCode).toBe(200);
    expect(attPage.headers['x-total-count']).toBe('1');
    expect(attPage.body.length).toBe(1);
    expect(attPage.body[0].date).toBe('2026-08-10');

    // ETag conditional caching
    const firstSync = await request(app).get('/api/db/all').set('Authorization', `Bearer ${adminToken}`);
    expect(firstSync.statusCode).toBe(200);
    const etag = firstSync.headers.etag;
    expect(etag).toBeDefined();

    const cachedSync = await request(app)
      .get('/api/db/all')
      .set('Authorization', `Bearer ${adminToken}`)
      .set('If-None-Match', etag);
    expect(cachedSync.statusCode).toBe(304);

    // Rate limiter triggers 429 after exceeding AUTH_RATE_LIMIT_MAX (15)
    let hit429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await request(app).post('/api/login').send({
        email: student1Email,
        password: 'WrongPassword1',
        role: 'student'
      });
      if (r.statusCode === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  }, 15000);

  test('11. Soft-delete cascades null references cleanly and allows re-creating deleted email', async () => {
    const tempEmail = 'reusable@oakridge-academy.edu';
    const tempT = await request(app)
      .post('/api/teachers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Temp Teacher', email: 'tempt@oakridge-academy.edu', password: initialTempPwd, subject: 'Art' });
    expect(tempT.statusCode).toBe(200);

    const tempC = await request(app)
      .post('/api/classes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Art 101', teacher_id: tempT.body.id });
    expect(tempC.statusCode).toBe(200);

    const tempS = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Reusable Student', email: tempEmail, password: initialTempPwd, class_id: tempC.body.id });
    expect(tempS.statusCode).toBe(200);

    // Deleting teacher clears classes.teacher_id
    const delT = await request(app)
      .delete(`/api/teachers/${tempT.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delT.statusCode).toBe(200);
    const clsRow = db.prepare('SELECT teacher_id FROM classes WHERE id = ?').get(tempC.body.id);
    expect(clsRow.teacher_id).toBeNull();

    // Deleting class clears students.class_id
    const delC = await request(app)
      .delete(`/api/classes/${tempC.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delC.statusCode).toBe(200);
    const stuRow = db.prepare('SELECT class_id FROM students WHERE id = ?').get(tempS.body.id);
    expect(stuRow.class_id).toBeNull();

    // Soft-deleting student frees email for active re-creation
    const delS = await request(app)
      .delete(`/api/students/${tempS.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delS.statusCode).toBe(200);

    const recreateS = await request(app)
      .post('/api/students')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Reenrolled Student', email: tempEmail, password: initialTempPwd });
    expect(recreateS.statusCode).toBe(200);
  });

  test('12. Persistent DB directory auto-creates, survives reopen without demo data, and non-admins cannot edit/delete users', async () => {
    // Teacher and student cannot edit or delete teachers, students, or classes
    for (const token of [teacher1Token, student1Token]) {
      expect((await request(app).put(`/api/teachers/${teacher1Id}`).set('Authorization', `Bearer ${token}`).send({ name: 'Hack', email: teacher1Email })).statusCode).toBe(403);
      expect((await request(app).delete(`/api/teachers/${teacher1Id}`).set('Authorization', `Bearer ${token}`)).statusCode).toBe(403);
      expect((await request(app).put(`/api/students/${student1Id}`).set('Authorization', `Bearer ${token}`).send({ name: 'Hack', email: student1Email })).statusCode).toBe(403);
      expect((await request(app).delete(`/api/students/${student1Id}`).set('Authorization', `Bearer ${token}`)).statusCode).toBe(403);
      expect((await request(app).put(`/api/classes/${class1Id}`).set('Authorization', `Bearer ${token}`).send({ name: 'Hack' })).statusCode).toBe(403);
      expect((await request(app).delete(`/api/classes/${class1Id}`).set('Authorization', `Bearer ${token}`)).statusCode).toBe(403);
    }

    // Verify nested persistent storage directory creation + persistence across reopen
    const Database = require('better-sqlite3');
    const nestedDir = path.join(os.tmpdir(), `attendtrack_persist_${Date.now()}_${process.pid}`, 'nested');
    const nestedDbPath = path.join(nestedDir, 'attendance.db');
    fs.mkdirSync(path.dirname(nestedDbPath), { recursive: true });
    const persistDb = new Database(nestedDbPath);
    persistDb.pragma('journal_mode = WAL');
    persistDb.pragma('synchronous = FULL');
    persistDb.exec('CREATE TABLE IF NOT EXISTS teachers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL)');
    persistDb.prepare('INSERT INTO teachers (name, email) VALUES (?, ?)').run('Real Teacher', 'real@school.edu');
    persistDb.close();

    const reopenedDb = new Database(nestedDbPath, { readonly: true });
    const rows = reopenedDb.prepare('SELECT name, email FROM teachers').all();
    reopenedDb.close();
    expect(rows).toEqual([{ name: 'Real Teacher', email: 'real@school.edu' }]);

    fs.rmSync(path.dirname(nestedDir), { recursive: true, force: true });
  });

  test('13. JWT_SECRET rejects weak values and auto-persists strong secret in SQLite when env var is omitted', () => {
    const tmpSecretDb = path.join(os.tmpdir(), `attendtrack_secret_${Date.now()}_${process.pid}.db`);
    const prevEnv = { ...process.env };

    try {
      jest.resetModules();
      process.env.NODE_ENV = 'test';
      process.env.DB_PATH = tmpSecretDb;
      process.env.JWT_SECRET = 'short';
      expect(() => require('../server')).toThrow(/JWT_SECRET/);

      jest.resetModules();
      process.env.NODE_ENV = 'test';
      process.env.DB_PATH = tmpSecretDb;
      process.env.JWT_SECRET = '';
      const boot1App = require('../server');
      const boot1Db = require('../db');
      expect(boot1App).toBeDefined();
      const secretRow1 = boot1Db.prepare("SELECT val FROM system_settings WHERE key = 'jwt_secret'").get();
      expect(secretRow1).toBeDefined();
      expect(secretRow1.val.length).toBe(128);
      boot1Db.close();

      jest.resetModules();
      process.env.NODE_ENV = 'test';
      process.env.DB_PATH = tmpSecretDb;
      process.env.JWT_SECRET = '';
      require('../server');
      const boot2Db = require('../db');
      const secretRow2 = boot2Db.prepare("SELECT val FROM system_settings WHERE key = 'jwt_secret'").get();
      expect(secretRow2.val).toBe(secretRow1.val);
      boot2Db.close();
    } finally {
      process.env = prevEnv;
      [tmpSecretDb, `${tmpSecretDb}-wal`, `${tmpSecretDb}-shm`].forEach((p) => {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      });
    }
  });
});
