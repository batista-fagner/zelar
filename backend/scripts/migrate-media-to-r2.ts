/**
 * Migra as mídias (media_files) do Supabase Storage pro Cloudflare R2.
 * Script avulso, roda uma vez: `npx ts-node scripts/migrate-media-to-r2.ts [pasta-local]`
 *
 * Em dez/2026 o Storage do Supabase estava BLOQUEADO (402, cota de egress), então o
 * download de lá não funciona. Por isso o script aceita uma pasta local com os arquivos
 * (ex: o backup ~/Documents/planningPsi/zelar-backup-banco-antigo-20260911/zelar-media),
 * procurando cada um pelo storage_path. Sem pasta, tenta baixar pela URL atual.
 *
 * Idempotente: pula linhas cuja url já aponta pro R2_PUBLIC_URL.
 * Não destrutivo: não apaga nada do Supabase, só copia e atualiza a url no banco.
 * Confere o tamanho do arquivo contra media_files.size antes de subir.
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: process.env.ENV_FILE || '.env' });

import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

async function main() {
  const localDir = process.argv[2];
  const dbUrl = process.env.SUPABASE_DATABASE_URL;
  if (!dbUrl) throw new Error('SUPABASE_DATABASE_URL não configurado');

  const r2Bucket = process.env.R2_BUCKET ?? '';
  const r2PublicUrl = (process.env.R2_PUBLIC_URL ?? '').replace(/\/$/, '');
  if (!process.env.R2_ACCOUNT_ID || !r2Bucket || !r2PublicUrl) {
    throw new Error('R2_ACCOUNT_ID / R2_BUCKET / R2_PUBLIC_URL não configurados');
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
    },
  });

  const db = new Client({ connectionString: dbUrl });
  await db.connect();

  const { rows } = await db.query(
    `SELECT id, name, storage_path, mime_type, size, url FROM media_files WHERE url NOT LIKE $1 ORDER BY created_at`,
    [`${r2PublicUrl}%`],
  );
  console.log(`${rows.length} arquivo(s) pra migrar (já migrados são pulados).`);

  let ok = 0;
  let fail = 0;
  for (const row of rows) {
    try {
      let buffer: Buffer;
      if (localDir) {
        buffer = fs.readFileSync(path.join(localDir, row.storage_path));
      } else {
        const res = await fetch(row.url);
        if (!res.ok) throw new Error(`download falhou: HTTP ${res.status}`);
        buffer = Buffer.from(await res.arrayBuffer());
      }
      if (row.size && buffer.length !== row.size) {
        throw new Error(`tamanho não confere (banco=${row.size}, arquivo=${buffer.length})`);
      }

      await s3.send(new PutObjectCommand({
        Bucket: r2Bucket,
        Key: row.storage_path,
        Body: buffer,
        ContentType: row.mime_type || 'application/octet-stream',
      }));

      const newUrl = `${r2PublicUrl}/${row.storage_path}`;
      const check = await fetch(newUrl);
      if (!check.ok) throw new Error(`subiu, mas a URL pública não abre (HTTP ${check.status}) — url NÃO atualizada`);

      await db.query(`UPDATE media_files SET url = $1, updated_at = NOW() WHERE id = $2`, [newUrl, row.id]);
      console.log(`✅ ${row.name} (${(buffer.length / 1024).toFixed(0)} KB) → ${newUrl}`);
      ok++;
    } catch (err: any) {
      console.error(`❌ ${row.name}: ${err.message}`);
      fail++;
    }
  }

  console.log(`\nConcluído: ${ok} migrados, ${fail} falharam.`);
  await db.end();
}

main().catch((err) => {
  console.error('Erro fatal:', err);
  process.exit(1);
});
