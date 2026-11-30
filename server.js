const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
const https = require('node:https');
const QRCode = require('qrcode');
const database = require('./database');

const app = express();
const port = Number(process.env.PORT || 4317);
const host = process.env.HOST || '0.0.0.0';
const initialParticipantPassword = 'attaqwajateng';

app.disable('x-powered-by');
app.set('trust proxy', 1);

const ipv4ToNumber = (address) => {
  const normalized = address.replace(/^::ffff:/, '');
  const parts = normalized.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) {
    return null;
  }
  return parts.reduce((value, part) => (value * 256) + Number(part), 0) >>> 0;
};
const isAllowedNetwork = (address) => {
  if (address === '::1') return true;
  const remoteAddress = ipv4ToNumber(address || '');
  if (remoteAddress === null) return false;
  if ((remoteAddress >>> 24) === 127) return true;
  const subnet = process.env.TRUSTED_SUBNET;
  if (!subnet) {
    return (remoteAddress >>> 24) === 10
      || (remoteAddress >>> 20) === 0xAC1
      || (remoteAddress >>> 16) === 0xC0A8;
  }
  const [network, prefixText] = subnet.split('/');
  const prefix = Number(prefixText);
  const networkAddress = ipv4ToNumber(network);
  if (networkAddress === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (remoteAddress & mask) === (networkAddress & mask);
};
app.use((request, response, next) => {
  if (!process.env.VERCEL && !isAllowedNetwork(request.socket.remoteAddress)) {
    return response.status(403).json({ error: 'Akses hanya diizinkan melalui jaringan Wi-Fi masjid.' });
  }
  next();
});

app.use((request, response, next) => {
  database.initialize().then(() => next(), next);
});
app.use(express.json({ limit: '32kb' }));

const sessionOptions = {
  name: 'absen.sid',
  secret: process.env.SESSION_SECRET || (process.env.VERCEL ? null : crypto.randomBytes(48).toString('hex')),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'strict', secure: 'auto', maxAge: 8 * 60 * 60 * 1000 }
};
if (!sessionOptions.secret) throw new Error('SESSION_SECRET wajib diatur untuk deployment Vercel.');
if (database.isPostgres) {
  const PgSession = require('connect-pg-simple')(session);
  app.use(session({
    ...sessionOptions,
    store: new PgSession({
      pool: database.pool,
      tableName: 'user_sessions',
      createTableIfMissing: false,
      pruneSessionInterval: false
    })
  }));
} else {
  app.use(session(sessionOptions));
}

const now = () => new Date();
const applicationTimeZone = process.env.APP_TIME_ZONE
  || (process.env.VERCEL ? 'Asia/Jakarta' : Intl.DateTimeFormat().resolvedOptions().timeZone);
const localDate = (date = now()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: applicationTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};
const createPdfBuffer = (PDFDocument, options, render) => new Promise((resolve, reject) => {
  const document = new PDFDocument(options);
  const chunks = [];
  document.on('data', (chunk) => chunks.push(chunk));
  document.once('end', () => resolve(Buffer.concat(chunks)));
  document.once('error', reject);
  render(document);
  document.end();
});
const hashSecret = (secret, salt) => crypto.scryptSync(secret, salt, 64).toString('hex');
const safeEqual = (first, second) => {
  const firstBuffer = Buffer.from(first, 'hex');
  const secondBuffer = Buffer.from(second, 'hex');
  return firstBuffer.length === secondBuffer.length && crypto.timingSafeEqual(firstBuffer, secondBuffer);
};
const adminExists = async (client) => Boolean(await database.get('SELECT id FROM admins WHERE id = 1', [], client));
const usernameBase = (name) => {
  let base = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30).replace(/-+$/g, '');
  if (base.length < 3) base = `panitia-${base}`.slice(0, 30);
  return base || 'panitia';
};
const allocateUsername = async (name, reserved = new Set(), client) => {
  const base = usernameBase(name);
  let suffixNumber = 1;
  let username;
  do {
    const suffix = suffixNumber === 1 ? '' : `-${suffixNumber}`;
    username = `${base.slice(0, 30 - suffix.length)}${suffix}`;
    suffixNumber += 1;
  } while (reserved.has(username)
    || await database.get('SELECT 1 FROM participants WHERE username = ?', [username], client));
  reserved.add(username);
  return username;
};

const requireRole = (role) => (request, response, next) => {
  if (request.session.role !== role) {
    return response.status(401).json({ error: 'Silakan masuk terlebih dahulu.' });
  }
  next();
};
const requireUpdatedParticipantPassword = (request, response, next) => {
  if (request.session.participant.mustChangePassword) {
    return response.status(403).json({
      error: 'Ubah password awal terlebih dahulu sebelum menggunakan fitur absensi.',
      code: 'PASSWORD_CHANGE_REQUIRED'
    });
  }
  next();
};

const currentQr = (client, lock = false) => database.get(
  `SELECT token, created_at FROM qr_state WHERE id = 1${lock && database.isPostgres ? ' FOR UPDATE' : ''}`,
  [],
  client
);
const rotateQr = async (client) => {
  await database.run(
    'UPDATE qr_state SET token = ?, created_at = ? WHERE id = 1',
    [crypto.randomBytes(32).toString('hex'), now().toISOString()],
    client
  );
  return currentQr(client);
};

app.get('/api/status', async (request, response) => {
  response.json({
    adminExists: await adminExists(),
    role: request.session.role || null,
    participant: request.session.role === 'participant' ? request.session.participant : null,
    date: localDate()
  });
});

app.post('/api/admin/setup', async (request, response) => {
  const pin = String(request.body.pin || '');
  if (!/^\d{6,12}$/.test(pin)) return response.status(400).json({ error: 'PIN admin harus terdiri dari 6–12 angka.' });
  const salt = crypto.randomBytes(16).toString('hex');
  try {
    const created = await database.transaction(async (client) => {
      if (await adminExists(client)) return false;
      await database.insert(
        'INSERT INTO admins (id, pin_hash, pin_salt) VALUES (1, ?, ?)',
        [hashSecret(pin, salt), salt],
        client
      );
      return true;
    });
    if (!created) return response.status(409).json({ error: 'Admin sudah dibuat dan tidak dapat dibuat ulang.' });
  } catch (error) {
    if (error.code === '23505' || error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      return response.status(409).json({ error: 'Admin sudah dibuat dan tidak dapat dibuat ulang.' });
    }
    throw error;
  }
  request.session.regenerate((error) => {
    if (error) return response.status(500).json({ error: 'Sesi admin gagal dibuat.' });
    request.session.role = 'admin';
    response.json({ ok: true, role: 'admin' });
  });
});

app.post('/api/login/admin', async (request, response) => {
  const admin = await database.get('SELECT pin_hash, pin_salt FROM admins WHERE id = 1');
  const pin = String(request.body.pin || '');
  if (!admin || !safeEqual(hashSecret(pin, admin.pin_salt), admin.pin_hash)) {
    return response.status(401).json({ error: 'PIN admin tidak sesuai.' });
  }
  request.session.regenerate((error) => {
    if (error) return response.status(500).json({ error: 'Sesi admin gagal dibuat.' });
    request.session.role = 'admin';
    response.json({ ok: true, role: 'admin' });
  });
});

app.post('/api/login', async (request, response) => {
  const loginId = String(request.body.username || '').trim();
  const password = String(request.body.password || '');
  const participantFields = 'id, username, name, division, password_hash, password_salt, must_change_password';
  let participant = await database.get(
    `SELECT ${participantFields} FROM participants WHERE LOWER(username) = LOWER(?) LIMIT 1`,
    [loginId]
  );
  if (!participant) {
    const nameMatches = await database.all(
      `SELECT ${participantFields} FROM participants WHERE LOWER(name) = LOWER(?) LIMIT 2`,
      [loginId]
    );
    if (nameMatches.length === 1) participant = nameMatches[0];
  }
  if (!participant || !safeEqual(hashSecret(password, participant.password_salt), participant.password_hash)) {
    return response.status(401).json({ error: 'Username atau password tidak sesuai.' });
  }
  request.session.regenerate((error) => {
    if (error) return response.status(500).json({ error: 'Sesi pengguna gagal dibuat.' });
    request.session.role = 'participant';
    request.session.participant = {
      id: participant.id,
      username: participant.username,
      name: participant.name,
      division: participant.division,
      mustChangePassword: Boolean(participant.must_change_password)
    };
    response.json({ ok: true, role: 'participant', participant: request.session.participant });
  });
});

app.post('/api/me/password', requireRole('participant'), async (request, response) => {
  const currentPassword = String(request.body.currentPassword || '');
  const newPassword = String(request.body.newPassword || '');
  if (newPassword.length < 8 || newPassword.length > 128) {
    return response.status(400).json({ error: 'Password baru harus terdiri dari 8–128 karakter.' });
  }
  if (currentPassword === newPassword) {
    return response.status(400).json({ error: 'Password baru harus berbeda dari password saat ini.' });
  }
  const participant = await database.get(
    'SELECT password_hash, password_salt FROM participants WHERE id = ?',
    [request.session.participant.id]
  );
  if (!participant) {
    request.session.destroy(() => {});
    return response.status(401).json({ error: 'Akun panitia sudah tidak aktif.' });
  }
  if (!safeEqual(hashSecret(currentPassword, participant.password_salt), participant.password_hash)) {
    return response.status(401).json({ error: 'Password saat ini tidak sesuai.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  await database.run(
    'UPDATE participants SET password_hash = ?, password_salt = ?, must_change_password = 0 WHERE id = ?',
    [hashSecret(newPassword, salt), salt, request.session.participant.id]
  );
  request.session.participant.mustChangePassword = false;
  response.json({ ok: true });
});

app.post('/api/logout', (request, response) => {
  request.session.destroy((error) => {
    if (error) return response.status(500).json({ error: 'Gagal mengakhiri sesi.' });
    response.clearCookie('absen.sid');
    response.json({ ok: true });
  });
});

app.get('/api/admin/summary', requireRole('admin'), async (request, response) => {
  const today = localDate();
  const total = Number((await database.get('SELECT COUNT(*) AS count FROM participants')).count);
  const present = Number((await database.get(
    'SELECT COUNT(*) AS count FROM attendance WHERE attendance_date = ?',
    [today]
  )).count);
  response.json({
    date: today,
    total,
    present,
    percentage: total ? Math.round((present / total) * 100) : 0
  });
});

app.get('/api/admin/qr', requireRole('admin'), async (request, response) => {
  const qr = await currentQr();
  const since = String(request.query.since || '');
  if (/^[a-f0-9]{64}$/.test(since) && safeEqual(since, qr.token)) {
    return response.json({ changed: false, token: qr.token });
  }
  const value = JSON.stringify({ token: qr.token });
  try {
    const image = await QRCode.toDataURL(value, { errorCorrectionLevel: 'H', margin: 2, width: 320 });
    response.json({ changed: true, image, generatedAt: qr.created_at, token: qr.token });
  } catch (error) {
    response.status(500).json({ error: 'QR tidak dapat dibuat.' });
  }
});

app.get('/api/admin/participants', requireRole('admin'), async (request, response) => {
  const participants = await database.all(`
    SELECT p.id, p.username, p.name, p.division, p.created_at,
      COUNT(a.id) AS attendance_count
    FROM participants p LEFT JOIN attendance a ON a.participant_id = p.id
    GROUP BY p.id ORDER BY LOWER(p.name)
  `);
  response.json(participants.map((participant) => ({
    ...participant,
    attendance_count: Number(participant.attendance_count)
  })));
});

app.get('/api/admin/participants/credentials.pdf', requireRole('admin'), async (request, response) => {
  const PDFDocument = require('pdfkit');
  const participants = await database.all(`
    SELECT name, division, username, must_change_password
    FROM participants
    ORDER BY LOWER(name)
  `);
  const margin = 36;
  const file = await createPdfBuffer(PDFDocument, {
    size: 'A4',
    layout: 'landscape',
    margin
  }, (document) => {
    const tableWidth = document.page.width - (margin * 2);
    const columns = [
      { title: 'Nama panitia', fraction: .22 },
      { title: 'Divisi', fraction: .17 },
      { title: 'Username', fraction: .18 },
      { title: 'Password awal', fraction: .18 },
      { title: 'Status password', fraction: .25 }
    ];
    const columnWidths = columns.map((column) => tableWidth * column.fraction);

    document.font('Helvetica-Bold').fontSize(18).fillColor('#155f49').text('Daftar Akun Panitia');
    document.font('Helvetica').fontSize(10).fillColor('#20392e')
      .text('At-Taqwa Muhammadiyah Jawa Tengah');
    document.moveDown(.4);
    document.fontSize(9).fillColor('#53645b')
      .text(`Password awal: ${initialParticipantPassword}. Panitia wajib menggantinya setelah login pertama.`);
    document.text('Password yang sudah diganti tidak dapat dipulihkan dan tidak ditampilkan dalam PDF.');
    document.text('Simpan PDF ini dengan aman dan bagikan hanya kepada panitia yang bersangkutan.');

    let y = document.y + 16;
    const drawTableHeader = () => {
      document.rect(margin, y, tableWidth, 26).fill('#e7f2e9');
      let x = margin;
      columns.forEach((column, index) => {
        document.font('Helvetica-Bold').fontSize(9).fillColor('#155f49')
          .text(column.title, x + 8, y + 8, { width: columnWidths[index] - 16 });
        x += columnWidths[index];
      });
      y += 26;
    };
    drawTableHeader();

    if (!participants.length) {
      document.font('Helvetica').fontSize(10).fillColor('#718177')
        .text('Belum ada data panitia.', margin, y + 10);
      return;
    }

    const rowHeight = 42;
    participants.forEach((participant, index) => {
      if (y + rowHeight > document.page.height - margin) {
        document.addPage();
        document.font('Helvetica-Bold').fontSize(12).fillColor('#155f49')
          .text('Daftar Akun Panitia - Lanjutan', margin, margin);
        y = document.y + 12;
        drawTableHeader();
      }

      const requiresPasswordChange = Boolean(participant.must_change_password);
      const values = [
        participant.name,
        participant.division,
        participant.username,
        requiresPasswordChange ? initialParticipantPassword : 'Tidak tersedia',
        requiresPasswordChange ? 'Wajib ganti setelah login' : 'Sudah diganti'
      ];
      document.rect(margin, y, tableWidth, rowHeight)
        .fill(index % 2 ? '#f7faf7' : '#ffffff');
      document.moveTo(margin, y + rowHeight).lineTo(margin + tableWidth, y + rowHeight)
        .lineWidth(.5).strokeColor('#e3ebe3').stroke();
      let x = margin;
      values.forEach((value, cellIndex) => {
        document.font(cellIndex === 0 ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(9).fillColor('#20392e')
          .text(String(value), x + 8, y + 8, {
            width: columnWidths[cellIndex] - 16,
            height: rowHeight - 12,
            ellipsis: true
          });
        x += columnWidths[cellIndex];
      });
      y += rowHeight;
    });
  });

  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Type', 'application/pdf');
  response.setHeader('Content-Disposition', `attachment; filename="akun-panitia-at-taqwa-${localDate()}.pdf"`);
  response.end(file);
});

app.post('/api/admin/participants', requireRole('admin'), async (request, response) => {
  const name = String(request.body.name || '').trim();
  const division = String(request.body.division || '').trim();
  const requestedUsername = String(request.body.username || '').trim().toLowerCase();
  if (!name || !division) {
    return response.status(400).json({
      error: 'Nama lengkap dan divisi wajib diisi.'
    });
  }
  const username = requestedUsername || await allocateUsername(name);
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
    return response.status(400).json({ error: 'Username harus 3–30 karakter (huruf/angka/._-).' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  try {
    const result = await database.insert(`
      INSERT INTO participants (username, name, division, password_hash, password_salt, must_change_password, created_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `, [username, name, division, hashSecret(initialParticipantPassword, salt), salt, now().toISOString()]);
    response.status(201).json({ id: Number(result.lastInsertRowid), username, name, division });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.code === '23505') {
      return response.status(409).json({ error: 'Username sudah digunakan.' });
    }
    throw error;
  }
});

app.post('/api/admin/participants/bulk', requireRole('admin'), async (request, response) => {
  const roster = String(request.body.roster || '');
  const lines = roster.split(/\r?\n/)
    .map((text, index) => ({ text: text.trim(), line: index + 1 }))
    .filter((entry) => entry.text);
  if (!lines.length) return response.status(400).json({ error: 'Masukkan setidaknya satu nama panitia.' });
  if (lines.length > 300) return response.status(400).json({ error: 'Maksimal 300 akun dapat dibuat sekaligus.' });

  const participants = [];
  const invalidLines = [];
  for (const entry of lines) {
    const parts = entry.text.split('|');
    const name = String(parts[0] || '').trim();
    const division = String(parts[1] || '').trim();
    if (parts.length !== 2 || !name || !division || name.length > 100 || division.length > 80) {
      invalidLines.push(entry.line);
      continue;
    }
    participants.push({ name, division });
  }
  if (invalidLines.length) {
    return response.status(400).json({
      error: `Periksa baris ${invalidLines.join(', ')}. Format setiap baris: Nama | Divisi.`
    });
  }

  const reservedUsernames = new Set();
  const createdAt = now().toISOString();
  const created = await database.transaction(async (client) => {
    const insertedParticipants = [];
    for (const { name, division } of participants) {
      const username = await allocateUsername(name, reservedUsernames, client);
      const salt = crypto.randomBytes(16).toString('hex');
      const result = await database.insert(`
        INSERT INTO participants (username, name, division, password_hash, password_salt, must_change_password, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `, [username, name, division, hashSecret(initialParticipantPassword, salt), salt, createdAt], client);
      insertedParticipants.push({ id: Number(result.lastInsertRowid), username, name, division });
    }
    return insertedParticipants;
  });
  response.status(201).json({ created, initialPassword: initialParticipantPassword });
});

app.delete('/api/admin/participants/:id', requireRole('admin'), async (request, response) => {
  const result = await database.run('DELETE FROM participants WHERE id = ?', [Number(request.params.id)]);
  if (!result.changes) return response.status(404).json({ error: 'Panitia tidak ditemukan.' });
  response.json({ ok: true });
});

const buildAttendanceReport = async (period) => {
  const today = localDate();
  let start;
  let end = today;
  if (period === 'week') {
    const [year, month, dayOfMonth] = today.split('-').map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay();
    const daysSinceMonday = (weekday + 6) % 7;
    start = new Date(Date.UTC(year, month - 1, dayOfMonth - daysSinceMonday)).toISOString().slice(0, 10);
  } else if (period === 'month') {
    start = `${today.slice(0, 7)}-01`;
  } else {
    start = today;
  }
  const rows = await database.all(`
    SELECT a.id, a.attendance_date, a.created_at, p.name, p.username, p.division
    FROM attendance a JOIN participants p ON p.id = a.participant_id
    WHERE a.attendance_date BETWEEN ? AND ?
    ORDER BY a.attendance_date DESC, a.created_at DESC
  `, [start, end]);
  const participantTotals = await database.all(`
    SELECT p.id, p.name, p.username, p.division, COUNT(a.id) AS attendance_count
    FROM participants p
    LEFT JOIN attendance a
      ON a.participant_id = p.id AND a.attendance_date BETWEEN ? AND ?
    GROUP BY p.id, p.name, p.username, p.division
    ORDER BY LOWER(p.name)
  `, [start, end]);
  const total = Number((await database.get('SELECT COUNT(*) AS count FROM participants')).count);
  const days = Math.max(1, Math.round((new Date(`${end}T00:00:00`) - new Date(`${start}T00:00:00`)) / 86400000) + 1);
  const percentage = total && days ? Math.round((rows.length / (total * days)) * 100) : 0;
  return {
    start,
    end,
    rows,
    participantTotals: participantTotals.map((participant) => ({
      ...participant,
      attendance_count: Number(participant.attendance_count)
    })),
    total,
    percentage
  };
};

app.get('/api/admin/records', requireRole('admin'), async (request, response) => {
  const period = String(request.query.period || 'day');
  if (!['day', 'week', 'month'].includes(period)) {
    return response.status(400).json({ error: 'Periode rekap tidak valid.' });
  }
  response.json(await buildAttendanceReport(period));
});

app.get('/api/admin/records/export.pdf', requireRole('admin'), async (request, response) => {
  const period = String(request.query.period || '');
  if (!['week', 'month'].includes(period)) {
    return response.status(400).json({ error: 'Ekspor hanya tersedia untuk rekap mingguan atau bulanan.' });
  }

  const report = await buildAttendanceReport(period);
  const PDFDocument = require('pdfkit');
  const periodLabel = period === 'week' ? 'Mingguan' : 'Bulanan';
  const margin = 36;
  const file = await createPdfBuffer(PDFDocument, {
    size: 'A4',
    layout: 'landscape',
    margin
  }, (document) => {
    const tableWidth = document.page.width - (margin * 2);
    const pageBottom = document.page.height - margin;
    let y;

    document.font('Helvetica-Bold').fontSize(18).fillColor('#155f49')
      .text(`Rekap Absensi ${periodLabel}`);
    document.font('Helvetica').fontSize(10).fillColor('#20392e')
      .text('At-Taqwa Muhammadiyah Jawa Tengah');
    document.fontSize(9).fillColor('#53645b')
      .text(`Periode: ${report.start} s.d. ${report.end}`);
    document.text(`Jumlah panitia: ${report.total} · Persentase kehadiran: ${report.percentage}%`);
    y = document.y + 16;

    const drawTable = (title, columns, rows) => {
      const columnWidths = columns.map((column) => tableWidth * column.fraction);
      const headerHeight = 26;
      const rowHeight = 34;
      const drawHeader = () => {
        document.rect(margin, y, tableWidth, headerHeight).fill('#e7f2e9');
        let x = margin;
        columns.forEach((column, index) => {
          document.font('Helvetica-Bold').fontSize(9).fillColor('#155f49')
            .text(column.title, x + 8, y + 8, { width: columnWidths[index] - 16 });
          x += columnWidths[index];
        });
        y += headerHeight;
      };
      const drawSectionTitle = (text) => {
        document.font('Helvetica-Bold').fontSize(12).fillColor('#155f49')
          .text(text, margin, y);
        y = document.y + 8;
      };

      if (y + 42 > pageBottom) {
        document.addPage();
        y = margin;
      }
      drawSectionTitle(title);
      drawHeader();

      const tableRows = rows.length ? rows : [['Belum ada data.', ...columns.slice(1).map(() => '')]];
      tableRows.forEach((values, rowIndex) => {
        if (y + rowHeight > pageBottom) {
          document.addPage();
          y = margin;
          drawSectionTitle(`${title} - Lanjutan`);
          drawHeader();
        }

        document.rect(margin, y, tableWidth, rowHeight)
          .fill(rowIndex % 2 ? '#f7faf7' : '#ffffff');
        document.moveTo(margin, y + rowHeight).lineTo(margin + tableWidth, y + rowHeight)
          .lineWidth(.5).strokeColor('#e3ebe3').stroke();
        let x = margin;
        values.forEach((value, cellIndex) => {
          document.font(cellIndex === 0 ? 'Helvetica-Bold' : 'Helvetica')
            .fontSize(9).fillColor('#20392e')
            .text(String(value), x + 8, y + 8, {
              width: columnWidths[cellIndex] - 16,
              height: rowHeight - 12,
              ellipsis: true
            });
          x += columnWidths[cellIndex];
        });
        y += rowHeight;
      });
      y += 16;
    };

    drawTable('Jumlah hadir per panitia', [
      { title: 'Nama panitia', fraction: .28 },
      { title: 'Username', fraction: .22 },
      { title: 'Divisi', fraction: .28 },
      { title: 'Jumlah hadir', fraction: .22 }
    ], report.participantTotals.map((participant) => [
      participant.name,
      participant.username,
      participant.division,
      `${participant.attendance_count} kali`
    ]));

    drawTable('Detail absensi', [
      { title: 'Nama panitia', fraction: .25 },
      { title: 'Username', fraction: .2 },
      { title: 'Divisi', fraction: .25 },
      { title: 'Tanggal', fraction: .17 },
      { title: 'Waktu', fraction: .13 }
    ], report.rows.map((row) => [
      row.name,
      row.username,
      row.division,
      row.attendance_date,
      new Date(row.created_at).toLocaleTimeString('id-ID', {
        timeZone: applicationTimeZone,
        hour: '2-digit',
        minute: '2-digit'
      })
    ]));
  });

  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Type', 'application/pdf');
  response.setHeader(
    'Content-Disposition',
    `attachment; filename="rekap-absensi-${period}-${report.start}-${report.end}.pdf"`
  );
  response.end(file);
});

app.get('/api/admin/records/export.xlsx', requireRole('admin'), async (request, response) => {
  const period = String(request.query.period || '');
  if (!['week', 'month'].includes(period)) {
    return response.status(400).json({ error: 'Ekspor hanya tersedia untuk rekap mingguan atau bulanan.' });
  }

  const report = await buildAttendanceReport(period);
  const ExcelJS = require('exceljs');
  const periodLabel = period === 'week' ? 'Mingguan' : 'Bulanan';
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'At-Taqwa Muhammadiyah Jawa Tengah';
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet('Ringkasan');
  summarySheet.addRow([`Rekap Absensi ${periodLabel}`]);
  summarySheet.mergeCells('A1:D1');
  summarySheet.addRow([`Periode: ${report.start} s.d. ${report.end}`]);
  summarySheet.addRow([`Jumlah panitia: ${report.total}`]);
  summarySheet.addRow([`Persentase kehadiran: ${report.percentage}%`]);
  summarySheet.addRow([]);
  summarySheet.addRow(['Nama panitia', 'Username', 'Divisi', 'Jumlah hadir']);
  report.participantTotals.forEach((participant) => {
    summarySheet.addRow([
      participant.name,
      participant.username,
      participant.division,
      participant.attendance_count
    ]);
  });
  summarySheet.getRow(1).font = { bold: true, size: 16, color: { argb: 'FF155F49' } };
  summarySheet.getRow(6).font = { bold: true, color: { argb: 'FF155F49' } };
  summarySheet.getRow(6).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE7F2E9' }
  };
  summarySheet.getColumn(1).width = 28;
  summarySheet.getColumn(2).width = 22;
  summarySheet.getColumn(3).width = 24;
  summarySheet.getColumn(4).width = 18;
  summarySheet.autoFilter = `A6:D${Math.max(6, summarySheet.rowCount)}`;
  summarySheet.views = [{ state: 'frozen', ySplit: 6 }];

  const detailSheet = workbook.addWorksheet('Detail Absensi');
  detailSheet.addRow([`Rekap Absensi ${periodLabel}`]);
  detailSheet.mergeCells('A1:E1');
  detailSheet.addRow([`Periode: ${report.start} s.d. ${report.end}`]);
  detailSheet.addRow([]);
  detailSheet.addRow(['Nama panitia', 'Username', 'Divisi', 'Tanggal', 'Waktu']);
  report.rows.forEach((row) => {
    detailSheet.addRow([
      row.name,
      row.username,
      row.division,
      row.attendance_date,
      new Date(row.created_at).toLocaleTimeString('id-ID', {
        timeZone: applicationTimeZone,
        hour: '2-digit',
        minute: '2-digit'
      })
    ]);
  });
  detailSheet.getRow(1).font = { bold: true, size: 16, color: { argb: 'FF155F49' } };
  detailSheet.getRow(4).font = { bold: true, color: { argb: 'FF155F49' } };
  detailSheet.getRow(4).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFE7F2E9' }
  };
  detailSheet.getColumn(1).width = 28;
  detailSheet.getColumn(2).width = 22;
  detailSheet.getColumn(3).width = 24;
  detailSheet.getColumn(4).width = 16;
  detailSheet.getColumn(5).width = 14;
  detailSheet.autoFilter = `A4:E${Math.max(4, detailSheet.rowCount)}`;
  detailSheet.views = [{ state: 'frozen', ySplit: 4 }];

  const file = await workbook.xlsx.writeBuffer();
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  response.setHeader(
    'Content-Disposition',
    `attachment; filename="rekap-absensi-${period}-${report.start}-${report.end}.xlsx"`
  );
  response.end(Buffer.from(file));
});

app.delete('/api/admin/records/:id', requireRole('admin'), async (request, response) => {
  const result = await database.run('DELETE FROM attendance WHERE id = ?', [Number(request.params.id)]);
  if (!result.changes) return response.status(404).json({ error: 'Rekap absensi tidak ditemukan.' });
  response.json({ ok: true });
});

app.delete('/api/admin/data', requireRole('admin'), async (request, response) => {
  await database.transaction(async (client) => {
    await database.run('DELETE FROM attendance', [], client);
    await database.run('DELETE FROM participants', [], client);
  });
  response.json({ ok: true });
});

app.get('/api/me/summary', requireRole('participant'), requireUpdatedParticipantPassword, async (request, response) => {
  const participantId = request.session.participant.id;
  const profile = await database.get('SELECT created_at FROM participants WHERE id = ?', [participantId]);
  if (!profile) {
    request.session.destroy(() => {});
    return response.status(401).json({ error: 'Akun panitia sudah tidak aktif.' });
  }
  const today = localDate();
  const createdDate = localDate(new Date(profile.created_at));
  const daysElapsed = Math.max(1, Math.floor((new Date(`${today}T00:00:00`) - new Date(`${createdDate}T00:00:00`)) / 86400000) + 1);
  const rows = await database.all(`
    SELECT attendance_date, created_at FROM attendance
    WHERE participant_id = ? ORDER BY attendance_date DESC
  `, [participantId]);
  const hasAttendedToday = rows.some((row) => row.attendance_date === today);
  return response.json({
    participant: request.session.participant,
    today,
    hasAttendedToday,
    attendedDays: rows.length,
    daysElapsed,
    percentage: Math.min(100, Math.round((rows.length / daysElapsed) * 100)),
    rows
  });
});

app.post('/api/attendance/scan', requireRole('participant'), requireUpdatedParticipantPassword, async (request, response) => {
  const token = String(request.body.token || '');
  if (!/^[a-f0-9]{64}$/.test(token)) return response.status(400).json({ error: 'QR tidak valid.' });
  const today = localDate();
  try {
    const result = await database.transaction(async (client) => {
      const latestToken = await currentQr(client, true);
      if (!latestToken || !safeEqual(token, latestToken.token)) return { error: 'qr' };
      const record = await database.get(
        'SELECT id FROM attendance WHERE participant_id = ? AND attendance_date = ?',
        [request.session.participant.id, today],
        client
      );
      if (record) return { error: 'already' };
      const insertResult = await database.insert(
        'INSERT INTO attendance (participant_id, attendance_date, created_at) VALUES (?, ?, ?)',
        [request.session.participant.id, today, now().toISOString()],
        client
      );
      await rotateQr(client);
      return { attendanceId: Number(insertResult.lastInsertRowid) };
    });
    if (result.error === 'qr') {
      return response.status(409).json({ error: 'QR baru saja digunakan. Minta admin menampilkan QR terbaru.' });
    }
    if (result.error === 'already') {
      return response.status(409).json({ error: 'Absensi Anda untuk hari ini sudah tercatat.' });
    }
    return response.status(201).json({ ok: true, attendanceId: result.attendanceId, date: today });
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.code === '23505') {
      return response.status(409).json({ error: 'Absensi Anda untuk hari ini sudah tercatat.' });
    }
    throw error;
  }
});

app.use('/vendor', express.static(path.join(__dirname, 'public', 'vendor')));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules', 'jsqr', 'dist')));
const rootCertificatePath = path.join(__dirname, 'certs', 'at-taqwa-root.cer');
app.get('/at-taqwa-root.cer', (request, response) => {
  if (!fs.existsSync(rootCertificatePath)) {
    return response.status(404).json({ error: 'Sertifikat HTTPS lokal belum dibuat.' });
  }
  response.download(rootCertificatePath, 'At-Taqwa-WiFi-Root.cer');
});
app.get('/at-taqwa-root.mobileconfig', (request, response) => {
  if (!fs.existsSync(rootCertificatePath)) {
    return response.status(404).json({ error: 'Sertifikat HTTPS lokal belum dibuat.' });
  }
  const certificate = fs.readFileSync(rootCertificatePath).toString('base64');
  const profile = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key><string>At-Taqwa-WiFi-Root.cer</string>
      <key>PayloadContent</key><data>${certificate}</data>
      <key>PayloadDescription</key><string>Local HTTPS certificate for At-Taqwa attendance.</string>
      <key>PayloadDisplayName</key><string>At-Taqwa Local Wi-Fi Root CA</string>
      <key>PayloadIdentifier</key><string>com.at-taqwa.absen.root-ca</string>
      <key>PayloadType</key><string>com.apple.security.root</string>
      <key>PayloadUUID</key><string>2D514D53-EA1C-4D56-A737-6D177C02E12A</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key><string>Trust the At-Taqwa local HTTPS certificate.</string>
  <key>PayloadDisplayName</key><string>At-Taqwa Wi-Fi Certificate</string>
  <key>PayloadIdentifier</key><string>com.at-taqwa.absen.profile</string>
  <key>PayloadOrganization</key><string>At-Taqwa</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>47E771C6-6E2F-44A9-9422-98A9C9C31E35</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>`;
  response.setHeader('Content-Type', 'application/x-apple-aspen-config');
  response.setHeader('Content-Disposition', 'attachment; filename="At-Taqwa-Wi-Fi.mobileconfig"');
  response.send(profile);
});
app.use(express.static(path.join(__dirname, 'public')));
app.use((error, request, response, next) => {
  console.error(error);
  if (response.headersSent) return next(error);
  response.status(500).json({ error: 'Terjadi kesalahan pada server.' });
});

if (require.main === module && !process.env.VERCEL) {
  const keyPath = process.env.HTTPS_KEY;
  const certPath = process.env.HTTPS_CERT;
  if (Boolean(keyPath) !== Boolean(certPath)) {
    throw new Error('HTTPS_KEY dan HTTPS_CERT harus diatur bersama-sama.');
  }
  const pfxPath = process.env.HTTPS_PFX || path.join(__dirname, 'certs', 'server.pfx');
  const pfxPasswordPath = path.join(__dirname, 'certs', 'server-password.txt');
  const httpsPort = Number(process.env.HTTPS_PORT || port + 1);
  app.listen(port, host, () => {
    console.log(`Absensi QR HTTP berjalan di http://${host}:${port}`);
    console.log(`Batas jaringan: ${process.env.TRUSTED_SUBNET || 'alamat IPv4 privat'}`);
  });

  if (keyPath || fs.existsSync(pfxPath)) {
    if (httpsPort === port) throw new Error('HTTPS_PORT harus berbeda dari PORT.');
    const tlsOptions = keyPath
      ? { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }
      : {
          pfx: fs.readFileSync(pfxPath),
          passphrase: process.env.HTTPS_PASSPHRASE || fs.readFileSync(pfxPasswordPath, 'utf8').trim()
        };
    const secureServer = https.createServer(tlsOptions, app);
    secureServer.listen(httpsPort, host, () => {
      console.log(`Absensi QR HTTPS berjalan di https://${host}:${httpsPort}`);
    });
  } else {
    console.log('HTTPS belum aktif. Jalankan scripts/setup-local-https.ps1 untuk menyiapkannya.');
  }
}

module.exports = app;
