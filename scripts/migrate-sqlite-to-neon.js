const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const database = require('../database');

async function main() {
  if (!database.isPostgres) {
    throw new Error('Atur DATABASE_URL Neon sebelum menjalankan migrasi.');
  }

  const sourcePath = path.join(__dirname, '..', 'data', 'attendance.db');
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Database lokal tidak ditemukan: ${sourcePath}`);
  }

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await database.initialize();
    const targetCounts = await Promise.all(['admins', 'participants', 'attendance'].map(async (table) => {
      const row = await database.get(`SELECT COUNT(*) AS count FROM ${table}`);
      return Number(row.count);
    }));
    if (targetCounts.some((count) => count > 0)) {
      throw new Error('Database Neon sudah berisi data. Migrasi dibatalkan agar data tidak tertimpa.');
    }

    const admins = source.prepare('SELECT id, pin_hash, pin_salt FROM admins').all();
    const participants = source.prepare(`
      SELECT id, username, name, division, password_hash, password_salt, must_change_password, created_at
      FROM participants ORDER BY id
    `).all();
    const attendance = source.prepare(`
      SELECT id, participant_id, attendance_date, created_at FROM attendance ORDER BY id
    `).all();
    const qr = source.prepare('SELECT token, created_at FROM qr_state WHERE id = 1').get();

    await database.transaction(async (client) => {
      for (const admin of admins) {
        await database.insert(
          'INSERT INTO admins (id, pin_hash, pin_salt) VALUES (?, ?, ?)',
          [admin.id, admin.pin_hash, admin.pin_salt],
          client
        );
      }
      for (const participant of participants) {
        await database.insert(`
          INSERT INTO participants
            (id, username, name, division, password_hash, password_salt, must_change_password, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          participant.id,
          participant.username,
          participant.name,
          participant.division,
          participant.password_hash,
          participant.password_salt,
          participant.must_change_password,
          participant.created_at
        ], client);
      }
      for (const record of attendance) {
        await database.insert(`
          INSERT INTO attendance (id, participant_id, attendance_date, created_at)
          VALUES (?, ?, ?, ?)
        `, [record.id, record.participant_id, record.attendance_date, record.created_at], client);
      }
      if (qr) {
        await database.run(
          'UPDATE qr_state SET token = ?, created_at = ? WHERE id = 1',
          [qr.token, qr.created_at],
          client
        );
      }
    });

    for (const table of ['participants', 'attendance']) {
      await database.query(`
        SELECT setval(
          pg_get_serial_sequence('${table}', 'id'),
          COALESCE(MAX(id), 1),
          COUNT(*) > 0
        ) FROM ${table}
      `);
    }
    console.log(`Migrasi selesai: ${admins.length} admin, ${participants.length} panitia, ${attendance.length} catatan absensi.`);
  } finally {
    source.close();
    await database.pool.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
