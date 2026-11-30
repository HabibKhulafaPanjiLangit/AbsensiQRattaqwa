const authView = document.querySelector('#auth-view');
const dashboardView = document.querySelector('#dashboard-view');
const authMessage = document.querySelector('#auth-message');
const dashboardContent = document.querySelector('#dashboard-content');
let statusState;
let cameraStream;
let scanFrame;
let scanning = false;
let qrPoll;
let lastQrToken;
let qrLoading = false;
let dashboardRefreshPending = false;
let pendingParticipants = [];

const kaabaCursor = document.querySelector('#kaaba-cursor');
if (kaabaCursor && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
  document.documentElement.classList.add('custom-cursor-enabled');
  let cursorX = 0;
  let cursorY = 0;
  let cursorFrame = 0;
  const hideKaabaCursor = () => {
    if (cursorFrame) cancelAnimationFrame(cursorFrame);
    cursorFrame = 0;
    kaabaCursor.classList.remove('is-visible', 'is-pressed');
  };
  document.addEventListener('pointermove', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    kaabaCursor.classList.toggle('is-over-text', Boolean(target && target.closest('input, textarea, [contenteditable="true"]')));
    kaabaCursor.classList.add('is-visible');
    cursorX = event.clientX + 7;
    cursorY = event.clientY + 6;
    if (!cursorFrame) {
      cursorFrame = requestAnimationFrame(() => {
        kaabaCursor.style.transform = `translate3d(${cursorX}px, ${cursorY}px, 0)`;
        cursorFrame = 0;
      });
    }
  }, { passive: true });
  document.addEventListener('pointerdown', () => kaabaCursor.classList.add('is-pressed'));
  document.addEventListener('pointerup', () => kaabaCursor.classList.remove('is-pressed'));
  document.addEventListener('pointercancel', () => kaabaCursor.classList.remove('is-pressed'));
  document.documentElement.addEventListener('pointerleave', hideKaabaCursor);
  window.addEventListener('blur', hideKaabaCursor);
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[character]));

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Permintaan gagal.');
  return result;
}

function showAuthMessage(text, success = false) {
  authMessage.textContent = text;
  authMessage.classList.toggle('success', success);
}

function setTab(tabName) {
  document.querySelectorAll('.tab').forEach((tab) => tab.classList.toggle('active', tab.dataset.tab === tabName));
  document.querySelectorAll('.auth-form').forEach((form) => form.classList.add('hidden'));
  document.querySelector(`#${tabName}`).classList.remove('hidden');
  showAuthMessage('');
}

function closeCamera() {
  scanning = false;
  if (scanFrame) cancelAnimationFrame(scanFrame);
  if (cameraStream) cameraStream.getTracks().forEach((track) => track.stop());
  cameraStream = null;
}

async function refresh() {
  closeCamera();
  statusState = await api('/api/status');
  if (statusState.role) {
    authView.classList.add('hidden');
    dashboardView.classList.remove('hidden');
    if (statusState.role === 'admin') await renderAdmin();
    else await renderParticipant();
    return;
  }
  dashboardView.classList.add('hidden');
  authView.classList.remove('hidden');
  document.querySelector('#admin-setup').classList.toggle('hidden', statusState.adminExists);
  document.querySelector('.tabs').classList.toggle('hidden', !statusState.adminExists);
  if (!statusState.adminExists) {
    document.querySelectorAll('.auth-form').forEach((form) => form.classList.add('hidden'));
    document.querySelector('#admin-setup').classList.remove('hidden');
  } else {
    setTab('participant-login');
  }
}

document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => setTab(tab.dataset.tab)));

document.querySelector('#participant-login').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    await api('/api/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) });
    await refresh();
  } catch (error) {
    showAuthMessage(error.message);
  }
});

document.querySelector('#admin-login').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    await api('/api/login/admin', { method: 'POST', body: JSON.stringify(Object.fromEntries(form)) });
    await refresh();
  } catch (error) {
    showAuthMessage(error.message);
  }
});

document.querySelector('#admin-setup').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const pin = form.get('pin');
  if (pin !== form.get('confirmPin')) return showAuthMessage('Konfirmasi PIN tidak sama.');
  try {
    await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ pin }) });
    await refresh();
  } catch (error) {
    showAuthMessage(error.message);
  }
});

document.querySelector('#logout-button').addEventListener('click', async () => {
  closeCamera();
  await api('/api/logout', { method: 'POST' });
  await refresh();
});

async function renderAdmin() {
  closeCamera();
  if (qrPoll) clearInterval(qrPoll);
  lastQrToken = null;
  dashboardRefreshPending = false;
  document.querySelector('#dashboard-title').textContent = 'Dashboard admin';
  document.querySelector('#dashboard-subtitle').textContent = 'Kelola panitia, QR aktif, dan rekap kehadiran.';
  dashboardContent.innerHTML = `
    <div class="stats" id="admin-stats"></div>
    <div class="admin-grid">
      <div class="admin-column">
        <section class="panel">
          <h2>QR absensi aktif</h2>
          <p>QR hanya dapat digunakan sekali. QR terbaru akan muncul otomatis setelah panitia berhasil absen.</p>
          <div class="qr-area" id="qr-area"><span class="qr-wait">Memuat QR absensi…</span></div>
          <p id="qr-update-status" class="muted" aria-live="polite">Memeriksa QR terbaru otomatis…</p>
        </section>
        <section class="panel">
          <h2>Rekap absensi</h2><p>Ringkasan kehadiran harian, mingguan, atau bulanan.</p>
          <div class="toolbar record-toolbar">
            <select id="record-period" aria-label="Periode rekap"><option value="day">Hari ini</option><option value="week">Minggu ini</option><option value="month">Bulan ini</option></select>
            <span class="summary-line" id="record-summary"></span>
            <div class="record-export-actions">
              <button id="export-record-pdf" class="button outline small" type="button" disabled>Unduh PDF</button>
              <button id="export-record-xlsx" class="button outline small" type="button" disabled>Unduh Excel</button>
            </div>
          </div>
          <p class="record-export-hint">Ekspor tersedia untuk rekap mingguan dan bulanan.</p>
          <div class="message record-export-message" id="record-export-message" role="status" aria-live="polite"></div>
          <div class="table-wrap" id="record-table"></div>
        </section>
      </div>
      <div class="admin-column">
        <section class="panel">
          <div class="toolbar"><div><h2>Daftar panitia</h2><p>Data panitia dan total absensi.</p></div><div class="panel-actions"><a class="button outline small" href="/api/admin/participants/credentials.pdf" download>Unduh kredensial PDF</a><button id="delete-all" class="button danger small">Hapus semua data</button></div></div>
          <div class="table-wrap" id="participant-table"></div>
          <p>PDF memuat username dan password awal <strong>attaqwajateng</strong> untuk akun yang belum menggantinya. Password wajib diganti setelah login pertama; password yang sudah diganti tidak dapat dipulihkan.</p>
        </section>
        <section class="panel participant-panel">
          <h2>Tambah data panitia</h2>
          <p>Isi nama dan divisi pada kotak terpisah. Tambahkan panitia ke daftar, lalu simpan semuanya sekaligus.</p>
          <form id="participant-entry-form" class="participant-entry">
            <label>Nama panitia<input name="name" maxlength="100" required></label>
            <label>Divisi<input name="division" maxlength="80" required placeholder="Contoh: Konsumsi"></label>
            <button class="button outline" type="submit">Tambah ke daftar</button>
          </form>
          <div class="pending-heading"><strong>Daftar yang akan disimpan</strong><span id="pending-count">0 panitia</span></div>
          <div id="pending-participants" class="pending-list"></div>
          <button id="save-participants" class="button primary full" type="button" disabled>Simpan semua panitia</button>
          <p>Password awal semua akun: <strong>attaqwajateng</strong>. Panitia wajib menggantinya saat login pertama.</p>
          <div class="message" id="participant-message" role="status"></div>
        </section>
      </div>
    </div>
    `;
  document.querySelector('#participant-entry-form').addEventListener('submit', addPendingParticipant);
  document.querySelector('#save-participants').addEventListener('click', savePendingParticipants);
  document.querySelector('#delete-all').addEventListener('click', deleteAllData);
  document.querySelector('#record-period').addEventListener('change', loadRecords);
  document.querySelector('#export-record-pdf').addEventListener('click', () => exportRecords('pdf'));
  document.querySelector('#export-record-xlsx').addEventListener('click', () => exportRecords('xlsx'));
  updateRecordExportButtons();
  renderPendingParticipants();
  await Promise.all([loadAdminSummary(), loadQr(), loadParticipants(), loadRecords()]);
  qrPoll = setInterval(() => loadQr().catch((error) => {
    console.error(error);
    const status = document.querySelector('#qr-update-status');
    if (status) status.textContent = 'Koneksi terputus. QR akan diperiksa kembali otomatis.';
  }), 1000);
}

async function loadAdminSummary() {
  const summary = await api('/api/admin/summary');
  document.querySelector('#admin-stats').innerHTML = `
    <div class="stat-card"><span>Panitia terdaftar</span><strong>${summary.total}</strong></div>
    <div class="stat-card"><span>Hadir hari ini</span><small>${escapeHtml(summary.date)}</small><strong>${summary.present}</strong></div>
    <div class="stat-card"><span>Persentase kehadiran hari ini</span><strong>${summary.percentage}%</strong></div>`;
}

async function loadQr() {
  if (qrLoading) return;
  qrLoading = true;
  try {
    const query = lastQrToken ? `?since=${encodeURIComponent(lastQrToken)}` : '';
    const result = await api(`/api/admin/qr${query}`);
    if (result.changed) {
      const previousToken = lastQrToken;
      lastQrToken = result.token;
      const target = document.querySelector('#qr-area');
      if (target) {
        target.innerHTML = `<img src="${result.image}" alt="QR absensi aktif"><span class="qr-wait">Aktif sejak ${new Date(result.generatedAt).toLocaleTimeString('id-ID')}</span>`;
      }
      if (previousToken) dashboardRefreshPending = true;
    }
    if (dashboardRefreshPending) {
      await Promise.all([loadAdminSummary(), loadParticipants(), loadRecords()]);
      dashboardRefreshPending = false;
      const status = document.querySelector('#qr-update-status');
      if (status) status.textContent = 'QR aktif · rekap kehadiran terbaru sudah diperbarui.';
    } else if (result.changed) {
      const status = document.querySelector('#qr-update-status');
      if (status) status.textContent = 'QR aktif · pembaruan otomatis saat absensi berhasil.';
    }
  } finally {
    qrLoading = false;
  }
}

async function loadParticipants() {
  const participants = await api('/api/admin/participants');
  const target = document.querySelector('#participant-table');
  if (!participants.length) {
    target.innerHTML = '<div class="empty">Belum ada data panitia.</div>';
    return;
  }
  target.innerHTML = `<table><thead><tr><th>Nama / username</th><th>Divisi</th><th>Hadir</th><th>Aksi</th></tr></thead><tbody>${participants.map((person) => `
    <tr><td data-label="Nama / username"><span class="person-cell"><span class="person-name">${escapeHtml(person.name)}</span><span class="person-sub">@${escapeHtml(person.username)}</span></span></td>
    <td data-label="Divisi">${escapeHtml(person.division)}</td><td data-label="Hadir">${person.attendance_count}</td>
    <td data-label="Aksi"><button class="button danger small" data-delete-participant="${person.id}">Hapus</button></td></tr>`).join('')}</tbody></table>`;
  target.querySelectorAll('[data-delete-participant]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Hapus panitia ini beserta seluruh rekap absensinya?')) return;
    await api(`/api/admin/participants/${button.dataset.deleteParticipant}`, { method: 'DELETE' });
    await Promise.all([loadParticipants(), loadRecords(), loadAdminSummary()]);
  }));
}

async function loadRecords() {
  const period = document.querySelector('#record-period').value;
  updateRecordExportButtons();
  const result = await api(`/api/admin/records?period=${period}`);
  document.querySelector('#record-summary').textContent = `${result.start} – ${result.end} · ${result.percentage}%`;
  const target = document.querySelector('#record-table');
  const periodLabel = period === 'week' ? 'Minggu ini' : period === 'month' ? 'Bulan ini' : 'Hari ini';
  const totalsTable = result.participantTotals.length ? `<table><thead><tr><th>Nama panitia</th><th>Divisi</th><th>Jumlah hadir</th></tr></thead><tbody>${result.participantTotals.map((person) => `
    <tr><td data-label="Nama panitia"><span class="person-cell"><span class="person-name">${escapeHtml(person.name)}</span><span class="person-sub">@${escapeHtml(person.username)}</span></span></td>
    <td data-label="Divisi">${escapeHtml(person.division)}</td><td data-label="Jumlah hadir"><span class="attendance-count">${person.attendance_count} kali</span></td></tr>`).join('')}</tbody></table>` : '<div class="empty">Belum ada data panitia.</div>';
  const detailTable = result.rows.length ? `<table><thead><tr><th>Nama</th><th>Divisi</th><th>Tanggal</th><th>Waktu</th><th>Aksi</th></tr></thead><tbody>${result.rows.map((row) => `
    <tr><td data-label="Nama"><span class="person-cell"><span class="person-name">${escapeHtml(row.name)}</span><span class="person-sub">@${escapeHtml(row.username)}</span></span></td>
    <td data-label="Divisi">${escapeHtml(row.division)}</td><td data-label="Tanggal">${escapeHtml(row.attendance_date)}</td>
    <td data-label="Waktu">${new Date(row.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</td>
    <td data-label="Aksi"><button class="button danger small" data-delete-record="${row.id}">Hapus</button></td></tr>`).join('')}</tbody></table>` : '<div class="empty">Belum ada absensi pada periode ini.</div>';
  target.innerHTML = `
    <section class="attendance-summary">
      <h3>Jumlah hadir per panitia <span>· ${periodLabel}</span></h3>
      ${totalsTable}
    </section>
    <section class="attendance-details">
      <h3>Detail absensi</h3>
      ${detailTable}
    </section>`;
  target.querySelectorAll('[data-delete-record]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Hapus catatan absensi ini?')) return;
    await api(`/api/admin/records/${button.dataset.deleteRecord}`, { method: 'DELETE' });
    await Promise.all([loadRecords(), loadAdminSummary(), loadParticipants()]);
  }));
}

function updateRecordExportButtons(isExporting = false) {
  const canExport = ['week', 'month'].includes(document.querySelector('#record-period').value);
  document.querySelector('#export-record-pdf').disabled = !canExport || isExporting;
  document.querySelector('#export-record-xlsx').disabled = !canExport || isExporting;
}

async function exportRecords(format) {
  const period = document.querySelector('#record-period').value;
  if (!['week', 'month'].includes(period)) return;

  const status = document.querySelector('#record-export-message');
  status.textContent = '';
  status.classList.remove('success');
  updateRecordExportButtons(true);

  try {
    const response = await fetch(`/api/admin/records/export.${format}?period=${encodeURIComponent(period)}`);
    if (!response.ok) {
      let result = {};
      try {
        result = await response.json();
      } catch {
        throw new Error('Gagal mengunduh file rekap.');
      }
      throw new Error(result.error || 'Gagal mengunduh file rekap.');
    }

    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const filenameMatch = /filename="([^"]+)"/i.exec(disposition);
    const filename = filenameMatch
      ? filenameMatch[1]
      : `rekap-absensi-${period}.${format}`;
    const downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    status.textContent = 'File rekap berhasil diunduh.';
    status.classList.add('success');
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Gagal mengunduh file rekap.';
  } finally {
    updateRecordExportButtons();
  }
}

function addPendingParticipant(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  const name = String(values.get('name') || '').trim();
  const division = String(values.get('division') || '').trim();
  const message = document.querySelector('#participant-message');
  if (!name || !division) {
    message.textContent = 'Nama panitia dan divisi wajib diisi.';
    message.classList.remove('success');
    return;
  }
  pendingParticipants.push({ name, division });
  form.reset();
  form.querySelector('[name="name"]').focus();
  message.textContent = '';
  message.classList.remove('success');
  renderPendingParticipants();
}

function renderPendingParticipants() {
  const target = document.querySelector('#pending-participants');
  if (!target) return;
  document.querySelector('#pending-count').textContent = `${pendingParticipants.length} panitia`;
  document.querySelector('#save-participants').disabled = pendingParticipants.length === 0;
  if (!pendingParticipants.length) {
    target.innerHTML = '<div class="empty">Belum ada panitia di daftar sementara.</div>';
    return;
  }
  target.innerHTML = `<div class="pending-table">${pendingParticipants.map((person, index) => `
    <div class="pending-row">
      <span>${escapeHtml(person.name)}</span><span>${escapeHtml(person.division)}</span>
      <button class="button danger small" type="button" data-remove-pending="${index}" aria-label="Hapus ${escapeHtml(person.name)}">Hapus</button>
    </div>`).join('')}</div>`;
  target.querySelectorAll('[data-remove-pending]').forEach((button) => button.addEventListener('click', () => {
    pendingParticipants.splice(Number(button.dataset.removePending), 1);
    renderPendingParticipants();
  }));
}

async function savePendingParticipants() {
  if (!pendingParticipants.length) return;
  const message = document.querySelector('#participant-message');
  try {
    const result = await api('/api/admin/participants/bulk', {
      method: 'POST',
      body: JSON.stringify({
        roster: pendingParticipants.map(({ name, division }) => `${name} | ${division}`).join('\n')
      })
    });
    message.textContent = `${result.created.length} akun berhasil dibuat. Username otomatis mengikuti nama; password awal semua akun: ${result.initialPassword}.`;
    message.classList.add('success');
    pendingParticipants = [];
    renderPendingParticipants();
    await Promise.all([loadParticipants(), loadAdminSummary()]);
  } catch (error) {
    message.textContent = error.message;
    message.classList.remove('success');
  }
}

async function deleteAllData() {
  if (!confirm('Hapus SEMUA akun panitia dan seluruh rekap absensi? Data ini tidak dapat dipulihkan. PIN admin tidak akan dihapus.')) return;
  if (!confirm('Konfirmasi sekali lagi: seluruh data panitia dan absensi akan dihapus permanen.')) return;
  await api('/api/admin/data', { method: 'DELETE' });
  await Promise.all([loadParticipants(), loadRecords(), loadAdminSummary()]);
}

async function renderParticipant() {
  document.querySelector('#dashboard-title').textContent = `Assalamu'alaikum, ${statusState.participant.name}`;
  document.querySelector('#dashboard-subtitle').textContent = `${statusState.participant.division} · Catat kehadiran hari ini.`;
  if (statusState.participant.mustChangePassword) {
    renderPasswordChange(true);
    return;
  }
  dashboardContent.innerHTML = '<div class="empty">Memuat ringkasan absensi…</div>';
  const summary = await api('/api/me/summary');
  dashboardContent.innerHTML = `
    <div class="stats">
      <div class="stat-card"><span>Total hari hadir</span><strong>${summary.attendedDays}</strong></div>
      <div class="stat-card"><span>Persentase kehadiran</span><strong>${summary.percentage}%</strong></div>
      <div class="stat-card"><span>Status hari ini</span><small>${escapeHtml(summary.today)}</small><strong>${summary.hasAttendedToday ? 'Hadir' : 'Belum'}</strong></div>
    </div>
    <div class="admin-grid">
      <section class="panel"><h2>Absen dengan QR</h2><p>Izinkan akses kamera dan arahkan kamera ke QR yang ditampilkan admin.</p>
        <div class="camera-frame" id="camera-frame"><span class="qr-wait">${summary.hasAttendedToday ? 'Absensi hari ini sudah tercatat.' : 'Kamera akan aktif saat tombol ditekan.'}</span></div>
        <div class="scan-actions"><button class="button primary" id="start-camera" ${summary.hasAttendedToday ? 'disabled' : ''}>Buka kamera &amp; scan</button><button class="button outline hidden" id="stop-camera">Tutup kamera</button></div>
        <div class="message" id="scan-message" role="status"></div>
      </section>
      <section class="panel"><h2>Riwayat kehadiran</h2><p>Persentase dihitung dari tanggal akun dibuat sampai hari ini.</p>
        <div class="table-wrap" id="history-table"></div>
      </section>
    </div>
    ${passwordChangePanel()}`;
  const history = document.querySelector('#history-table');
  history.innerHTML = summary.rows.length ? `<table><thead><tr><th>Tanggal</th><th>Waktu</th><th>Status</th></tr></thead><tbody>${summary.rows.map((row) => `
    <tr><td data-label="Tanggal">${escapeHtml(row.attendance_date)}</td><td data-label="Waktu">${new Date(row.created_at).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}</td><td data-label="Status">Hadir</td></tr>`).join('')}</tbody></table>` : '<div class="empty">Belum ada riwayat absensi.</div>';
  document.querySelector('#start-camera').addEventListener('click', () => startCamera(summary.hasAttendedToday));
  document.querySelector('#stop-camera').addEventListener('click', closeCamera);
  bindPasswordChange();
  if (!summary.hasAttendedToday) await startCamera(false);
}

function passwordChangePanel() {
  return `<section class="panel"><h2>Ubah password</h2><p>Gunakan password pribadi dan jangan dibagikan kepada panitia lain.</p>
    ${passwordChangeForm()}
    <div class="message" id="password-message" role="status"></div>
  </section>`;
}

function passwordChangeForm() {
  return `<form id="password-form">
    <label>Password saat ini<input name="currentPassword" type="password" autocomplete="current-password" required></label>
    <label>Password baru (minimal 8 karakter)<input name="newPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
    <label>Ulangi password baru<input name="confirmPassword" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
    <button class="button primary" type="submit">Simpan password baru</button>
  </form>`;
}

function renderPasswordChange(required) {
  dashboardContent.innerHTML = `<section class="panel">
    <h2>${required ? 'Ganti password awal' : 'Ubah password'}</h2>
    <p>${required ? 'Password awal semua panitia sama. Buat password pribadi sebelum melanjutkan ke absensi.' : 'Gunakan password pribadi dan jangan dibagikan kepada panitia lain.'}</p>
    ${passwordChangeForm()}
    <div class="message" id="password-message" role="status"></div>
  </section>`;
  bindPasswordChange();
}

function bindPasswordChange() {
  document.querySelector('#password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const message = document.querySelector('#password-message');
    if (form.get('newPassword') !== form.get('confirmPassword')) {
      message.textContent = 'Konfirmasi password baru tidak sama.';
      return;
    }
    try {
      await api('/api/me/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: form.get('currentPassword'),
          newPassword: form.get('newPassword')
        })
      });
      await refresh();
    } catch (error) {
      message.textContent = error.message;
    }
  });
}

async function startCamera(alreadyAttended) {
  if (alreadyAttended) return;
  const message = document.querySelector('#scan-message');
  const frame = document.querySelector('#camera-frame');
  if (!window.isSecureContext) {
    const httpPort = Number(window.location.port || 4317);
    const certificateUrl = `http://${window.location.hostname}:${httpPort}/at-taqwa-root.cer`;
    const profileUrl = `http://${window.location.hostname}:${httpPort}/at-taqwa-root.mobileconfig`;
    const secureUrl = `https://${window.location.hostname}:${httpPort + 1}/`;
    message.innerHTML = `Kamera HP memerlukan HTTPS. Untuk iPhone, <a href="${escapeHtml(profileUrl)}">unduh profil sertifikat</a>; untuk Android, <a href="${escapeHtml(certificateUrl)}">unduh sertifikat</a>. Pasang dan percayai sertifikatnya, lalu buka <a href="${escapeHtml(secureUrl)}">versi HTTPS</a>.`;
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    message.textContent = 'Browser ini tidak menyediakan akses kamera. Coba browser versi terbaru.';
    return;
  }
  closeCamera();
  message.textContent = '';
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false
    });
    frame.innerHTML = '<video autoplay muted playsinline></video>';
    const video = frame.querySelector('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = cameraStream;
    await video.play();
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        video.removeEventListener('loadeddata', checkReady);
        video.removeEventListener('resize', checkReady);
      };
      const checkReady = () => {
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0) {
          cleanup();
          resolve();
        }
      };
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Kamera aktif tetapi belum mengirim gambar. Tekan tombol kamera untuk mencoba lagi.'));
      }, 8000);
      video.addEventListener('loadeddata', checkReady);
      video.addEventListener('resize', checkReady);
      checkReady();
    });
    document.querySelector('#start-camera').classList.add('hidden');
    document.querySelector('#stop-camera').classList.remove('hidden');
    scanning = true;
    scanFrame = requestAnimationFrame(() => scanLoop(video));
  } catch (error) {
    closeCamera();
    frame.innerHTML = '<span class="qr-wait">Kamera belum menampilkan gambar. Tekan tombol untuk mencoba lagi.</span>';
    document.querySelector('#start-camera').classList.remove('hidden');
    document.querySelector('#stop-camera').classList.add('hidden');
    message.textContent = error.name === 'NotAllowedError'
      ? 'Izin kamera atau pemutaran video ditolak. Tekan Buka kamera & scan untuk mencoba lagi.'
      : error.message || 'Kamera tidak dapat dibuka. Pastikan kamera tersedia dan izin kamera diaktifkan untuk situs ini.';
  }
}

function scanLoop(video) {
  if (!scanning || video.readyState < video.HAVE_ENOUGH_DATA) {
    if (scanning) scanFrame = requestAnimationFrame(() => scanLoop(video));
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  const code = window.jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
  if (code) {
    try {
      const payload = JSON.parse(code.data);
      if (payload.token) {
        submitAttendance(payload.token);
        return;
      }
    } catch (error) {
      document.querySelector('#scan-message').textContent = 'QR bukan QR absensi At-Taqwa Muhammadiyah Jawa Tengah.';
    }
  }
  scanFrame = requestAnimationFrame(() => scanLoop(video));
}

async function submitAttendance(token) {
  scanning = false;
  try {
    await api('/api/attendance/scan', { method: 'POST', body: JSON.stringify({ token }) });
    closeCamera();
    await renderParticipant();
    const frame = document.querySelector('#camera-frame');
    frame.innerHTML = '<div class="attendance-success">Alhamdulillah, absensi berhasil tercatat untuk hari ini.</div>';
  } catch (error) {
    const message = document.querySelector('#scan-message');
    message.textContent = error.message;
    closeCamera();
    await renderParticipant();
  }
}

refresh().catch((error) => showAuthMessage(error.message));
