const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const database = require('../database');

async function main() {
  await database.initialize();
  const admin = await database.get('SELECT id FROM admins WHERE id = 1');
  if (!admin) {
    throw new Error('Admin belum dibuat. Jalankan aplikasi dan lakukan setup admin terlebih dahulu.');
  }
  const terminal = readline.createInterface({ input: stdin, output: stdout });
  try {
    const pin = await terminal.question('PIN admin baru (6–12 angka): ');
    if (!/^\d{6,12}$/.test(pin)) throw new Error('PIN harus terdiri dari 6–12 angka.');
    const confirmation = await terminal.question('Ulangi PIN baru: ');
    if (pin !== confirmation) throw new Error('Konfirmasi PIN tidak sama.');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
    await database.run('UPDATE admins SET pin_hash = ?, pin_salt = ? WHERE id = 1', [hash, salt]);
    console.log('PIN admin berhasil diperbarui.');
  } finally {
    terminal.close();
  }
}

main().then(async () => {
  if (database.isPostgres) await database.pool.end();
}).catch(async (error) => {
  console.error(error.message);
  if (database.isPostgres) await database.pool.end();
  process.exitCode = 1;
});
