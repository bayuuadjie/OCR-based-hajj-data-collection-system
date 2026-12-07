import { Router, Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { pool } from "./db";
import { verifySessionToken, SESSION_COOKIE_NAME, type SessionPayload } from "../lib/session";
import { normalizeBank } from "../lib/normalize";
import { buildJemaahWorkbook, EXPORT_SELECT } from "./exportJemaah";

declare module "express-serve-static-core" {
  interface Request {
    user?: SessionPayload;
  }
}

const router = Router();

/** Wajib login dan akun masih aktif. Role diambil dari database (bukan dari token). */
async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[SESSION_COOKIE_NAME];
  if (!token) return res.status(401).json({ message: "Belum login." });

  try {
    const payload = await verifySessionToken(token);
    const result = await pool.query(
      `SELECT role, is_active FROM operators
       WHERE id = $1 AND active_session_id = $2 AND active_session_expires_at > now()`,
      [payload.sub, payload.sid]
    );
    const row = result.rows[0];

    if (!row || !row.is_active) {
      return res.status(401).json({ message: "Akun tidak aktif." });
    }

    req.user = { ...payload, role: row.role };
    next();
  } catch {
    return res.status(401).json({ message: "Sesi tidak valid atau kedaluwarsa." });
  }
}

router.use(requireAuth);

const SELECT_COLUMNS = `
  id,
  nama_lengkap AS "namaLengkap",
  bin_binti AS "binBinti",
  alamat,
  kecamatan,
  no_telepon AS "noTelepon",
  tempat_lahir AS "tempatLahir",
  to_char(tanggal_lahir, 'DD-MM-YYYY') AS "tanggalLahir",
  pernah_haji AS "pernahHaji",
  pekerjaan,
  pendidikan,
  jenis_kelamin AS "jenisKelamin",
  nama_bank AS "namaBank",
  no_rekening AS "noRekening",
  no_validasi AS "noValidasi",
  no_porsi AS "noPorsi",
  to_char(tanggal_validasi, 'DD-MM-YYYY') AS "tanggalValidasi",
  to_char(tanggal_porsi, 'DD-MM-YYYY') AS "tanggalPorsi"
`;

// Diawali "jemaah." supaya yang diurutkan adalah kolom asli (tipe DATE), bukan alias teks
// "dd/mm/yyyy" di query ekspor yang namanya sama.
// Default: tanggal porsi terlama ke terbaru (ASC), jika sama kelompokkan berdasarkan alamat, lalu no porsi
const ORDER_BY =
  "ORDER BY jemaah.tanggal_porsi ASC NULLS LAST, LOWER(TRIM(jemaah.alamat)) ASC NULLS LAST, jemaah.no_porsi ASC NULLS LAST, jemaah.nama_lengkap ASC";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Susun WHERE dari query string. Dipakai bersama oleh daftar dan ekspor. */
function buildFilters(query: Request["query"]) {
  const q = String(query.q ?? "").trim();
  const pernahHaji = String(query.pernahHaji ?? "").trim().toUpperCase();
  const kecamatan = String(query.kecamatan ?? "").trim();
  const from = String(query.from ?? "").trim();
  const to = String(query.to ?? "").trim();

  const where: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (q) {
    // Escape karakter wildcard supaya pencarian "50%" tidak dianggap pola
    const p = push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(
      `(nama_lengkap ILIKE ${p} OR bin_binti ILIKE ${p} OR alamat ILIKE ${p}
        OR no_porsi ILIKE ${p} OR no_validasi ILIKE ${p})`
    );
  }
  if (pernahHaji === "SUDAH" || pernahHaji === "BELUM") {
    where.push(`pernah_haji = ${push(pernahHaji)}`);
  }
  if (kecamatan) where.push(`kecamatan = ${push(kecamatan)}`);
  if (ISO_DATE.test(from)) where.push(`tanggal_validasi >= ${push(from)}`);
  if (ISO_DATE.test(to)) where.push(`tanggal_validasi <= ${push(to)}`);

  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

// Daftar jemaah: ?q=&pernahHaji=&kecamatan=&from=YYYY-MM-DD&to=YYYY-MM-DD&page=1&limit=25
router.get("/", async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const page = Math.max(1, Number(req.query.page) || 1);
  const offset = (page - 1) * limit;

  const { whereSql, params } = buildFilters(req.query);

  try {
    const countResult = await pool.query(`SELECT count(*)::int AS total FROM jemaah ${whereSql}`, params);
    const total: number = countResult.rows[0].total;

    const dataResult = await pool.query(
      `SELECT ${SELECT_COLUMNS}
       FROM jemaah
       ${whereSql}
       ${ORDER_BY}
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    );

    res.json({ data: dataResult.rows, total, page, limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Gagal mengambil data jemaah." });
  }
});

// Daftar kecamatan yang ada di data (untuk dropdown filter)
router.get("/kecamatan", async (_req, res) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT upper(trim(kecamatan)) AS kecamatan FROM jemaah WHERE kecamatan IS NOT NULL AND trim(kecamatan) <> '' ORDER BY 1`
    );
    res.json({ kecamatan: result.rows.map((r) => r.kecamatan) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Gagal mengambil daftar kecamatan." });
  }
});

// Nilai yang sudah ada di data, untuk dropdown + autocomplete di form Input Data.
// Penulisan yang hanya beda huruf besar/kecil atau awalan ("CIMB Niaga" vs "Bank CIMB Niaga")
// digabung jadi satu pilihan; yang ditampilkan adalah penulisan yang paling sering dipakai.
const OPTION_COLUMNS = {
  kecamatan: { column: "kecamatan", prefix: /^(kecamatan|kec) / },
  namaBank: { column: "nama_bank", prefix: /^bank / },
  pendidikan: { column: "pendidikan", prefix: null },
  pekerjaan: { column: "pekerjaan", prefix: null },
} as const;

function mergeSpellings(rows: { value: string; total: number }[], prefix: RegExp | null) {
  const canon = (v: string) => {
    const c = v.toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim();
    return prefix ? c.replace(prefix, "") : c;
  };
  const groups = new Map<string, { best: { value: string; total: number }; total: number }>();
  for (const row of rows) {
    const key = canon(row.value);
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { best: row, total: row.total });
      continue;
    }
    g.total += row.total;
    if (row.total > g.best.total) g.best = row;
  }
  const seen = new Set<string>();
  const list: string[] = [];
  const sorted = Array.from(groups.values())
    .sort((a, b) => b.total - a.total || a.best.value.localeCompare(b.best.value, "id"));
  for (const g of sorted) {
    const upper = g.best.value.toUpperCase().replace(/\s+/g, " ").trim();
    if (upper && !seen.has(upper)) {
      seen.add(upper);
      list.push(upper);
      if (list.length >= 300) break;
    }
  }
  return list;
}

/** Ekstrak nama desa/kelurahan dari kolom alamat untuk rekomendasi pilihan desa */
function extractDesa(alamat: string): string | null {
  if (!alamat || !alamat.trim()) return null;
  let cleaned = alamat.trim();

  // Hapus pola RT/RW: "RT.001", "RT 01/RW 02", "RT 01/02", "RW.005", dll.
  cleaned = cleaned
    .replace(/\bRT[.\s]*\d+\s*[\/,]\s*RW[.\s]*\d+\b/gi, "")
    .replace(/\bRT[.\s]*\d+\s*\/\s*\d+\b/gi, "")
    .replace(/\bRT[.\s]*\d+\b/gi, "")
    .replace(/\bRW[.\s]*\d+\b/gi, "")
    .replace(/^[,\s/.-]+|[,\s/.-]+$/g, "")
    .trim();

  // Hapus awalan Desa/Kelurahan/Dusun jika ada
  cleaned = cleaned
    .replace(/^(desa|kelurahan|kel|dusun|dsn)\b\.?\s*/i, "")
    .replace(/^[,\s/.-]+|[,\s/.-]+$/g, "")
    .trim();

  if (!cleaned || cleaned.length < 2) return null;

  // Abaikan jika terdeteksi nama jalan atau nomor rumah
  if (/^(jl|jalan|komplek|komp|gang|gg)\b/i.test(cleaned)) return null;
  if (/\bno\b\.?\s*\d+/i.test(cleaned)) return null;

  // Format huruf besar semua
  return cleaned.toUpperCase();
}

router.get("/options", async (_req, res) => {
  try {
    const [entries, alamatResult] = await Promise.all([
      Promise.all(
        Object.entries(OPTION_COLUMNS).map(async ([key, { column, prefix }]) => {
          const r = await pool.query(
            `SELECT trim(${column}) AS value, count(*)::int AS total
             FROM jemaah
             WHERE ${column} IS NOT NULL AND trim(${column}) <> ''
             GROUP BY 1`
          );
          const rows =
            key === "namaBank"
              ? r.rows.map((row) => ({ value: normalizeBank(row.value), total: row.total }))
              : r.rows;
          return [key, mergeSpellings(rows, prefix)] as const;
        })
      ),
      pool.query(
        `SELECT trim(alamat) AS alamat, count(*)::int AS total
         FROM jemaah
         WHERE alamat IS NOT NULL AND trim(alamat) <> ''
         GROUP BY 1`
      ),
    ]);

    const desaCounts = new Map<string, number>();
    for (const row of alamatResult.rows) {
      const d = extractDesa(row.alamat);
      if (d) {
        desaCounts.set(d, (desaCounts.get(d) ?? 0) + row.total);
      }
    }
    const desaRows = Array.from(desaCounts.entries()).map(([value, total]) => ({ value, total }));
    const desaOptions = mergeSpellings(desaRows, null);

    const result: Record<string, string[]> = Object.fromEntries(entries);
    result.desa = desaOptions;
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Gagal mengambil daftar pilihan." });
  }
});

// Ekspor ke Excel (.xlsx) dengan filter yang sama seperti tabel, tanpa paginasi
const EXPORT_MAX_ROWS = 50000;

router.get("/export", async (req, res) => {
  const { whereSql, params } = buildFilters(req.query);

  try {
    const result = await pool.query(
      `SELECT ${EXPORT_SELECT} FROM jemaah ${whereSql} ${ORDER_BY} LIMIT ${EXPORT_MAX_ROWS}`,
      params
    );

    const workbook = buildJemaahWorkbook(result.rows);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="data-jemaah.xlsx"');
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).json({ message: "Gagal mengekspor data." });
    }
  }
});

// ---- Tambah data jemaah baru (dari form Input Data Baru) ----
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const strUpper = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().toUpperCase() : null);
const normBankOrNull = (v: unknown) => {
  const s = str(v);
  if (!s) return null;
  return normalizeBank(s) || null;
};

/** null = kosong, undefined = format salah, selain itu tanggal ISO valid (YYYY-MM-DD). */
function isoDate(v: unknown): string | null | undefined {
  const s = str(v);
  if (!s) return null;
  if (!ISO_DATE.test(s)) return undefined;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? undefined : s;
}

router.post("/", async (req, res) => {
  const b = req.body ?? {};
  const binBinti = strUpper(b.binBinti) ?? strUpper(b.namaAyah);

  const required: [string, string | null][] = [
    ["Nama", strUpper(b.namaLengkap)],
    ["Nama ayah (Bin/Binti)", binBinti],
    ["Alamat", strUpper(b.alamat)],
    ["Nomor porsi", str(b.noPorsi)],
  ];
  const missing = required.filter(([, v]) => !v).map(([label]) => label);
  if (missing.length) {
    return res.status(400).json({ message: `Wajib diisi: ${missing.join(", ")}.` });
  }

  const jenisKelamin = str(b.jenisKelamin);
  if (jenisKelamin && jenisKelamin !== "L" && jenisKelamin !== "P") {
    return res.status(400).json({ message: "Jenis kelamin harus L atau P." });
  }
  const pernahHaji = strUpper(b.pernahHaji) ?? "BELUM";
  if (pernahHaji !== "SUDAH" && pernahHaji !== "BELUM") {
    return res.status(400).json({ message: "Status haji harus SUDAH atau BELUM." });
  }

  const dates: [string, string | null | undefined][] = [
    ["Tanggal lahir", isoDate(b.tanggalLahir)],
    ["Tanggal porsi", isoDate(b.tanggalPorsi)],
    ["Tanggal validasi", isoDate(b.tanggalValidasi)],
  ];
  const badDate = dates.find(([, v]) => v === undefined);
  if (badDate) {
    return res.status(400).json({ message: `${badDate[0]} tidak valid.` });
  }
  const [tanggalLahir, tanggalPorsi, tanggalValidasi] = dates.map(([, v]) => v as string | null);

  try {
    const result = await pool.query(
      `INSERT INTO jemaah (
         id, nama_lengkap, bin_binti, alamat, kecamatan, no_telepon, tempat_lahir, tanggal_lahir,
         pernah_haji, pekerjaan, pendidikan, jenis_kelamin, nama_bank, no_rekening,
         no_validasi, no_porsi, tanggal_validasi, tanggal_porsi, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING id`,
      [
        randomUUID(),
        strUpper(b.namaLengkap),
        binBinti,
        strUpper(b.alamat),
        strUpper(b.kecamatan),
        str(b.noTelepon),
        strUpper(b.tempatLahir),
        tanggalLahir,
        pernahHaji,
        strUpper(b.pekerjaan),
        strUpper(b.pendidikan),
        jenisKelamin,
        normBankOrNull(b.namaBank),
        str(b.noRekening),
        str(b.noValidasi),
        str(b.noPorsi),
        tanggalValidasi,
        tanggalPorsi,
        req.user?.sub ?? null,
      ]
    );
    res.status(201).json({ id: result.rows[0].id, message: "Data jemaah disimpan." });
  } catch (err: any) {
    if (err?.code === "23505") {
      return res.status(409).json({ message: "Nomor porsi ini sudah terdaftar." });
    }
    console.error(err);
    res.status(500).json({ message: "Gagal menyimpan data jemaah." });
  }
});

router.patch("/:id", async (req, res) => {
  const b = req.body ?? {};
  const binBinti = strUpper(b.binBinti);
  const required: [string, string | null][] = [
    ["Nama", strUpper(b.namaLengkap)],
    ["Nama ayah (Bin/Binti)", binBinti],
    ["Alamat", strUpper(b.alamat)],
    ["Nomor porsi", str(b.noPorsi)],
  ];
  const missing = required.filter(([, value]) => !value).map(([label]) => label);
  if (missing.length) {
    return res.status(400).json({ message: `Wajib diisi: ${missing.join(", ")}.` });
  }

  const jenisKelamin = str(b.jenisKelamin);
  if (jenisKelamin && jenisKelamin !== "L" && jenisKelamin !== "P") {
    return res.status(400).json({ message: "Jenis kelamin harus L atau P." });
  }
  const pernahHaji = strUpper(b.pernahHaji) ?? "BELUM";
  if (pernahHaji !== "SUDAH" && pernahHaji !== "BELUM") {
    return res.status(400).json({ message: "Status haji harus SUDAH atau BELUM." });
  }

  const dates: [string, string | null | undefined][] = [
    ["Tanggal lahir", isoDate(b.tanggalLahir)],
    ["Tanggal porsi", isoDate(b.tanggalPorsi)],
    ["Tanggal validasi", isoDate(b.tanggalValidasi)],
  ];
  const badDate = dates.find(([, value]) => value === undefined);
  if (badDate) {
    return res.status(400).json({ message: `${badDate[0]} tidak valid.` });
  }
  const [tanggalLahir, tanggalPorsi, tanggalValidasi] = dates.map(([, value]) => value as string | null);

  try {
    const result = await pool.query(
      `UPDATE jemaah SET
         nama_lengkap = $2, bin_binti = $3, alamat = $4, kecamatan = $5, no_telepon = $6,
         tempat_lahir = $7, tanggal_lahir = $8, pernah_haji = $9, pekerjaan = $10,
         pendidikan = $11, jenis_kelamin = $12, nama_bank = $13, no_rekening = $14,
         no_validasi = $15, no_porsi = $16, tanggal_validasi = $17, tanggal_porsi = $18
       WHERE id = $1
       RETURNING id`,
      [
        req.params.id,
        strUpper(b.namaLengkap),
        binBinti,
        strUpper(b.alamat),
        strUpper(b.kecamatan),
        str(b.noTelepon),
        strUpper(b.tempatLahir),
        tanggalLahir,
        pernahHaji,
        strUpper(b.pekerjaan),
        strUpper(b.pendidikan),
        jenisKelamin,
        normBankOrNull(b.namaBank),
        str(b.noRekening),
        str(b.noValidasi),
        str(b.noPorsi),
        tanggalValidasi,
        tanggalPorsi,
      ]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Data tidak ditemukan." });
    }
    res.json({ message: "Data jemaah diperbarui." });
  } catch (err: any) {
    if (err?.code === "23505") {
      return res.status(409).json({ message: "Nomor porsi ini sudah terdaftar." });
    }
    console.error(err);
    res.status(500).json({ message: "Gagal memperbarui data jemaah." });
  }
});

// Hapus data jemaah (khusus admin)
router.delete("/:id", async (req, res) => {
  if (req.user?.role !== "ADMIN") {
    return res.status(403).json({ message: "Hanya admin yang boleh menghapus data jemaah." });
  }

  try {
    const result = await pool.query("DELETE FROM jemaah WHERE id = $1", [req.params.id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ message: "Data tidak ditemukan." });
    }
    res.json({ message: "Data jemaah dihapus." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Gagal menghapus data." });
  }
});

export default router;