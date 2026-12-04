const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { chromium } = require('playwright-core');

const BRAVE_PATH = fs.existsSync('/snap/bin/brave')
  ? '/snap/bin/brave'
  : fs.existsSync('/snap/brave/current/opt/brave.com/brave/brave')
    ? '/snap/brave/current/opt/brave.com/brave/brave'
    : null;

const TEST_DB_PATH = path.join(os.tmpdir(), `attendtrack_e2e_${Date.now()}_${process.pid}.db`);
const TEST_DOWNLOAD_DIR = path.join(__dirname, `tmp_e2e_dl_${process.pid}`);
const TEST_JWT_SECRET = crypto.randomBytes(48).toString('hex');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = TEST_DB_PATH;
process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.AUTH_RATE_LIMIT_MAX = '100';
process.env.API_RATE_LIMIT_MAX = '5000';
process.env.INITIAL_ADMIN_EMAIL = '';
process.env.INITIAL_ADMIN_PASSWORD = '';

const app = require('../server');
const db = require('../db');

const describeIfBrowser = BRAVE_PATH ? describe : describe.skip;

describeIfBrowser('AttendTrack Live Browser E2E & UX Verification', () => {
  let server;
  let baseUrl;
  let browser;
  const unexpectedErrors = [];

  beforeAll(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    fs.mkdirSync(TEST_DOWNLOAD_DIR, { recursive: true });
    browser = await chromium.launch({
      executablePath: BRAVE_PATH,
      headless: true,
      downloadsPath: TEST_DOWNLOAD_DIR,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
  }, 30000);

  afterAll(async () => {
    if (browser) await browser.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      db.close();
    } catch (e) {}
    [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`].forEach((p) => {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    fs.rmSync(TEST_DOWNLOAD_DIR, { recursive: true, force: true });
  });

  function attachDiagnostics(page) {
    page.on('pageerror', (err) => unexpectedErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore deliberate negative test HTTP 4xx fetches when tested explicitly, record everything else
        if (!text.includes('401') && !text.includes('400') && !text.includes('403')) {
          unexpectedErrors.push(`console.error: ${text}`);
        }
      }
    });
  }

  async function readDownloadText(download) {
    const stream = await download.createReadStream();
    if (stream) {
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      return Buffer.concat(chunks).toString('utf8');
    }
    return fs.readFileSync(await download.path(), 'utf8');
  }

  test('Full E2E: Landing, Setup, Admin CRUD + XSS + CSV, Teacher Attendance + Sync, Student Scoping, Mobile Layout', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const page = await context.newPage();
    attachDiagnostics(page);

    let lastDialogMessage = null;
    page.on('dialog', async (dialog) => {
      lastDialogMessage = dialog.message();
      await dialog.accept();
    });

    // 1. Landing page -> Portfolio -> Login page
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    expect(await page.textContent('h1')).toContain('Welcome!');
    await page.click('a.btn-enter');
    await page.waitForURL('**/attendance_system.html');

    await page.click('a.portfolio-link');
    await page.waitForURL('**/my-portfolio.html');
    expect(await page.textContent('h1.hero-title')).toContain('PHEAP PHIROM');
    await page.click('a.top-link');
    await page.waitForURL('**/attendance_system.html');

    // 2. Initial Admin Setup (shown automatically on empty DB)
    await page.waitForSelector('#setup-form:not(.hidden)');
    await page.fill('#setup-name', 'Principal Vance');
    await page.fill('#setup-email', 'principal@school.edu');
    await page.fill('#setup-password', 'weak');
    await page.fill('#setup-confirm', 'weak');
    await page.click('#setup-form button[type="submit"]');
    await page.waitForSelector('#recovery-alert.alert-danger:not(.hidden)');

    await page.fill('#setup-password', 'PrincipalStrong99!');
    await page.fill('#setup-confirm', 'PrincipalStrong99!');
    await page.click('#setup-form button[type="submit"]');
    await page.waitForURL('**/admin-dashboard.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    // Verify HttpOnly cookie and that NO data is stored in localStorage/sessionStorage
    const clientSecurity = await page.evaluate(() => ({
      lsToken: localStorage.getItem('atk_token'),
      lsStudents: localStorage.getItem('atk_students'),
      lsTeachers: localStorage.getItem('atk_teachers'),
      lsClasses: localStorage.getItem('atk_classes'),
      lsAttendance: localStorage.getItem('atk_attendance'),
      lsCurrentUser: localStorage.getItem('atk_currentUser'),
      ssLength: sessionStorage.length,
      docCookie: document.cookie
    }));
    expect(clientSecurity.lsToken).toBeNull();
    expect(clientSecurity.lsStudents).toBeNull();
    expect(clientSecurity.lsTeachers).toBeNull();
    expect(clientSecurity.lsClasses).toBeNull();
    expect(clientSecurity.lsAttendance).toBeNull();
    expect(clientSecurity.lsCurrentUser).toBeNull();
    expect(clientSecurity.ssLength).toBe(0);
    expect(clientSecurity.docCookie).not.toContain('atk_token');

    // Reload attendance_system.html -> setup form should no longer appear
    await page.goto(`${baseUrl}/attendance_system.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#login-form:not(.hidden)');
    expect(await page.isHidden('#setup-form')).toBe(true);

    // Log back in as Admin (also verify password visibility toggle & forgot-password UI)
    await page.click('.password-toggle[data-target="login-password"]');
    expect(await page.getAttribute('#login-password', 'type')).toBe('text');
    await page.click('.password-toggle[data-target="login-password"]');
    expect(await page.getAttribute('#login-password', 'type')).toBe('password');

    await page.click('button:has-text("Forgot password?")');
    await page.waitForSelector('#recovery-form:not(.hidden)');
    await page.fill('#recovery-email', 'principal@school.edu');
    await page.click('#recovery-form button[type="submit"]');
    await page.waitForSelector('#recovery-alert.alert-success:not(.hidden)');
    await page.click('#recovery-form button:has-text("Back to sign in")');
    await page.waitForSelector('#login-form:not(.hidden)');

    await page.fill('#login-email', 'principal@school.edu');
    await page.fill('#login-password', 'PrincipalStrong99!');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/admin-dashboard.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    // 3. Admin creates Teachers (with XSS payload)
    await page.click('button.nav-item:has-text("Teachers")');
    await page.waitForURL('**/admin-teachers.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    await page.click('button:has-text("Add Teacher")');
    await page.fill('#m-name', 'Prof <img src=x onerror=window.__xss=1> Ada');
    await page.fill('#m-email', 'ada@school.edu');
    await page.fill('#m-pwd', 'TempTeacher99!');
    await page.fill('#m-subj', 'Math <script>window.__xss=2</script>');
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#teachers-table').textContent.includes('Ada'));
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();

    // Edit Teacher leaving password blank (keeps existing password)
    await page.click('#teachers-table button:has-text("Edit")');
    await page.waitForSelector('#modal-overlay:not(.hidden)');
    await page.fill('#m-subj', 'CS & Math <script>window.__xss=2</script>');
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#teachers-table').textContent.includes('CS & Math'));

    // Generate password reset token for Teacher Ada
    await page.click('#teachers-table button[title="Generate reset token"]');
    await page.waitForSelector('#modal-overlay:not(.hidden)');
    const teacherResetToken = await page.inputValue('#modal-body input[readonly]');
    expect(teacherResetToken.length).toBeGreaterThan(20);
    await page.click('#modal-body button:has-text("Done")');

    // 4. Admin creates Class assigned to Ada
    await page.click('button.nav-item:has-text("Classes")');
    await page.waitForURL('**/admin-classes.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    await page.click('button:has-text("Create Class")');
    await page.fill('#m-cname', 'Grade 10-A <b>CS</b>');
    const teacherOptVal = await page.locator('#m-tid option').nth(1).getAttribute('value');
    await page.selectOption('#m-tid', teacherOptVal);
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#classes-table').textContent.includes('Grade 10-A'));

    // Edit Class
    await page.click('#classes-table button:has-text("Edit")');
    await page.waitForSelector('#modal-overlay:not(.hidden)');
    await page.fill('#m-cname', 'Grade 10-A <b>CS</b> Honors');
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#classes-table').textContent.includes('Honors'));

    // 5. Admin creates Students (XSS + formula injection + soft-delete reuse + search + CSV download)
    await page.click('button.nav-item:has-text("Students")');
    await page.waitForURL('**/admin-students.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    await page.click('button:has-text("Add Student")');
    await page.fill('#m-name', '=Alice <img src=x onerror=window.__xss=3>');
    await page.fill('#m-email', 'alice@school.edu');
    await page.fill('#m-pwd', 'TempStudent99!');
    await page.fill('#m-phone', '555-0199');
    const classOptVal = await page.locator('#m-class option').nth(1).getAttribute('value');
    await page.selectOption('#m-class', classOptVal);
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#students-table').textContent.includes('Alice'));
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();

    // Add temporary student, search, delete, and re-add same email
    await page.click('button:has-text("Add Student")');
    await page.fill('#m-name', 'Reusable Bob');
    await page.fill('#m-email', 'bob@school.edu');
    await page.fill('#m-pwd', 'TempStudent99!');
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });

    await page.fill('#student-search', 'bob@school.edu');
    expect(await page.locator('#students-table tr').count()).toBe(1);

    await page.click('#students-table tr button.btn-danger');
    await page.waitForFunction(() => document.querySelector('#students-table').textContent.includes('No students found'));

    await page.fill('#student-search', '');
    await page.click('button:has-text("Add Student")');
    await page.fill('#m-name', 'Bob Reenrolled');
    await page.fill('#m-email', 'bob@school.edu');
    await page.fill('#m-pwd', 'TempStudent99!');
    await page.selectOption('#m-class', classOptVal);
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#students-table').textContent.includes('Bob Reenrolled'));

    // Edit Student leaving password blank
    await page.click('#students-table tr:first-child button:has-text("Edit")');
    await page.waitForSelector('#modal-overlay:not(.hidden)');
    await page.fill('#m-phone', '555-0200');
    await page.click('#modal-body button:has-text("Save")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#students-table').textContent.includes('555-0200'));

    // Download students CSV and verify formula escaping
    const [stuDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('button:has-text("Export CSV")')
    ]);
    const stuCsv = await readDownloadText(stuDownload);
    expect(stuCsv).toContain("'=Alice");

    // Admin signs out
    await page.click('.sidebar-footer button:has-text("Sign out")');
    await page.waitForURL('**/attendance_system.html');

    // Verify unauthenticated direct navigation fails closed
    await page.goto(`${baseUrl}/admin-students.html`, { waitUntil: 'networkidle' });
    await page.waitForURL('**/attendance_system.html');

    // 6. Teacher uses reset token URL to set personal password and logs in
    await page.goto(`${baseUrl}/attendance_system.html?resetToken=${encodeURIComponent(teacherResetToken)}`, {
      waitUntil: 'networkidle'
    });
    await page.waitForSelector('#reset-token-form:not(.hidden)');
    await page.fill('#reset-password', 'AdaPersonal99!');
    await page.fill('#reset-confirm', 'AdaPersonal99!');
    await page.click('#reset-token-form button[type="submit"]');
    await page.waitForSelector('#login-form:not(.hidden)');

    await page.click('.login-tab:has-text("Teacher")');
    await page.fill('#login-email', 'ada@school.edu');
    await page.fill('#login-password', 'AdaPersonal99!');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/teacher-dashboard.html');
    await page.waitForSelector('#app-layout:not(.hidden)');
    expect(await page.textContent('#my-classes')).toContain('Grade 10-A');

    // 7. Teacher takes attendance (verify dirty state & persistence)
    await page.click('button.nav-item:has-text("Take Attendance")');
    await page.waitForURL('**/teacher-attendance.html');
    await page.waitForSelector('#app-layout:not(.hidden)');

    const tClassVal = await page.locator('#att-class option').nth(1).getAttribute('value');
    await page.selectOption('#att-class', tClassVal);
    await page.waitForSelector('#att-grid .att-row');

    const firstRow = page.locator('#att-grid .att-row').first();
    await firstRow.locator('button[data-status="present"]').click();
    await firstRow.locator('input[type="text"]').fill('+1+1 <script>window.__xss=4</script>');

    // Simulate background render call and confirm unsaved edits are NOT wiped
    await page.evaluate(() => renderTeacherAttendance());
    expect(await firstRow.locator('button[data-status="present"]').getAttribute('class')).toContain('selected-present');
    expect(await firstRow.locator('input[type="text"]').inputValue()).toContain('+1+1');

    // Mark second student absent and save
    const secondRow = page.locator('#att-grid .att-row').nth(1);
    await secondRow.locator('button[data-status="absent"]').click();
    await page.click('button:has-text("Save Attendance")');
    await page.waitForSelector('#att-alert.alert-success:not(.hidden)');

    // Reload and verify saved state
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('#app-layout:not(.hidden)');
    await page.selectOption('#att-class', tClassVal);
    await page.waitForSelector('#att-grid .att-row');
    expect(
      await page.locator('#att-grid .att-row').first().locator('button[data-status="present"]').getAttribute('class')
    ).toContain('selected-present');
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();

    // Teacher History & Reports
    await page.click('button.nav-item:has-text("Attendance History")');
    await page.waitForURL('**/teacher-history.html');
    await page.waitForSelector('#history-table table');

    await page.click('button.nav-item:has-text("Reports")');
    await page.waitForURL('**/teacher-reports.html');
    await page.waitForSelector('#reports-area table');
    expect(await page.textContent('#reports-area')).toContain('100%');

    // Teacher signs out
    await page.click('.sidebar-footer button:has-text("Sign out")');
    await page.waitForURL('**/attendance_system.html');

    // 8. Student first login triggers forced Change Password modal
    await page.click('.login-tab:has-text("Student")');
    await page.fill('#login-email', 'alice@school.edu');
    await page.fill('#login-password', 'TempStudent99!');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/student-dashboard.html');
    await page.waitForSelector('#modal-overlay:not(.hidden)');
    expect(await page.getAttribute('#modal-overlay', 'data-forced')).toBe('1');

    // Clicking overlay backdrop must NOT dismiss forced modal
    await page.click('#modal-overlay', { position: { x: 5, y: 5 } });
    expect(await page.isHidden('#modal-overlay')).toBe(false);

    await page.fill('#cp-current', 'TempStudent99!');
    await page.fill('#cp-new', 'AlicePersonal99!');
    await page.fill('#cp-confirm', 'AlicePersonal99!');
    await page.click('#modal-body button:has-text("Update Password")');
    await page.waitForSelector('#modal-overlay', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('#class-info').textContent.includes('Grade 10-A'));

    // Ensure admin email is never leaked in DOM or localStorage
    const studentLeakCheck = await page.evaluate(() => ({
      bodyText: document.body.innerText,
      adminStorage: localStorage.getItem('atk_admin')
    }));
    expect(studentLeakCheck.bodyText).not.toContain('principal@school.edu');
    expect(studentLeakCheck.adminStorage).toBeNull();

    // Student Attendance & Stats pages
    await page.click('button.nav-item:has-text("My Attendance")');
    await page.waitForURL('**/student-attendance.html');
    await page.waitForSelector('#s-att-table table');

    await page.click('button.nav-item:has-text("Statistics")');
    await page.waitForURL('**/student-stats.html');
    await page.waitForSelector('#monthly-table table');
    expect(await page.textContent('#stat-cards')).toContain('100%');

    // 9. Cross-role URL protection (Student visiting Admin page fails closed)
    await page.goto(`${baseUrl}/admin-dashboard.html`, { waitUntil: 'networkidle' });
    await page.waitForURL('**/attendance_system.html');
    expect(await page.evaluate(() => localStorage.getItem('atk_currentUser'))).toBeNull();

    // 10. Mobile viewport (375x812) responsive check across login & dashboards
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(`${baseUrl}/attendance_system.html`, { waitUntil: 'networkidle' });
    await page.click('.login-tab:has-text("Admin")');
    await page.fill('#login-email', 'principal@school.edu');
    await page.fill('#login-password', 'PrincipalStrong99!');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/admin-dashboard.html');
    await page.waitForSelector('#classes-overview');

    const mobileMetrics = await page.evaluate(() => ({
      docOverflow: document.documentElement.scrollWidth > window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    expect(mobileMetrics.docOverflow).toBe(false);

    // Check admin-reports.html CSV download & layout on mobile
    await page.goto(`${baseUrl}/admin-reports.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#summary-table table');
    const [attDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.click('button:has-text("Export CSV")')
    ]);
    const attCsv = await readDownloadText(attDownload);
    expect(attCsv).toContain("'+1+1");

    // 11. Cancel delete confirmation keeps student; browser refresh keeps persisted DB records
    const confirmPage = await context.newPage();
    attachDiagnostics(confirmPage);
    await confirmPage.goto(`${baseUrl}/admin-students.html`, { waitUntil: 'networkidle' });
    await confirmPage.waitForFunction(() => document.querySelector('#students-table').textContent.includes('Bob Reenrolled'));
    confirmPage.once('dialog', async (dialog) => {
      expect(dialog.message()).toContain('Are you sure you want to delete student');
      await dialog.dismiss();
    });
    await confirmPage.click('#students-table tr:nth-child(2) button.btn-danger');
    await confirmPage.reload({ waitUntil: 'networkidle' });
    await confirmPage.waitForFunction(() => document.querySelector('#students-table').textContent.includes('Bob Reenrolled'));
    await confirmPage.close();

    // 12. Server restart persistence check (close HTTP server & SQLite DB, reboot on same DB_PATH)
    await new Promise((resolve) => server.close(resolve));
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
      db.close();
    } catch (e) {}

    jest.resetModules();
    process.env.NODE_ENV = 'test';
    process.env.DB_PATH = TEST_DB_PATH;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    process.env.AUTH_RATE_LIMIT_MAX = '100';
    process.env.API_RATE_LIMIT_MAX = '5000';
    const restartedApp = require('../server');
    const restartedDb = require('../db');
    await new Promise((resolve) => {
      server = restartedApp.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    // Sign in again on restarted server and confirm all records survived without demo data
    await page.goto(`${baseUrl}/attendance_system.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#login-form:not(.hidden)');
    expect(await page.isHidden('#setup-form')).toBe(true);
    await page.fill('#login-email', 'principal@school.edu');
    await page.fill('#login-password', 'PrincipalStrong99!');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/admin-dashboard.html');
    await page.waitForSelector('#classes-overview');
    expect(await page.textContent('#classes-overview')).toContain('Grade 10-A');
    expect(await page.textContent('#recent-att-table')).toContain('=Alice');

    await page.goto(`${baseUrl}/admin-students.html`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => document.querySelector('#students-table').textContent.includes('Bob Reenrolled'));
    const studentsBody = await page.textContent('#students-table');
    expect(studentsBody).not.toContain('Bob Lee');
    expect(studentsBody).not.toContain('Carol White');
    expect(studentsBody).not.toContain('David Brown');
    expect(studentsBody).not.toContain('Eva Green');
    expect(studentsBody).not.toContain('Frank Kim');

    // Cleanly close restarted db reference in afterAll via active handle
    try {
      restartedDb.close();
    } catch (e) {}

    await context.close();
    expect(unexpectedErrors).toEqual([]);
  }, 60000);
});
