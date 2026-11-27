require("dotenv").config();
const { randomUUID } = require("crypto");
const express = require("express");
const cors = require("cors");
const QRCode = require("qrcode");
const pool = require("./db");

const app = express();

app.use(cors());
app.use(express.json());

// Async error handler
const asyncRoute = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// =====================================
// NON-DESTRUCTIVE SCHEMA MIGRATION
// =====================================

async function ensureSchema() {
  const dbName = process.env.DB_NAME || "examination_guide";
  const migrations = [
    {
      table: "students",
      column: "fingerprint_id",
      sql: "ALTER TABLE students ADD COLUMN fingerprint_id INT NULL UNIQUE AFTER qr_token"
    },
    {
      table: "exams",
      column: "exam_time",
      sql: "ALTER TABLE exams ADD COLUMN exam_time VARCHAR(20) NOT NULL DEFAULT '10:00 AM' AFTER exam_date"
    },
    {
      table: "attendance",
      column: "method",
      sql: "ALTER TABLE attendance ADD COLUMN method VARCHAR(20) NOT NULL DEFAULT 'MANUAL' AFTER status"
    },
    {
      table: "attendance",
      column: "device_id",
      sql: "ALTER TABLE attendance ADD COLUMN device_id VARCHAR(64) NULL AFTER method"
    }
  ];

  for (const m of migrations) {
    const [cols] = await pool.execute(
      `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [dbName, m.table, m.column]
    );
    if (!cols.length) {
      await pool.query(m.sql);
      console.log(`Schema updated: added ${m.table}.${m.column}`);
    }
  }
}

function roomSeatPrefix(roomName, roomId) {
  const cleaned = roomName.replace(/^room\s+/i, "").replace(/\s+/g, "");
  return cleaned || String(roomId);
}

async function syncRoomSeats(conn, room) {
  const [existing] = await conn.execute(
    "SELECT id, room_id, seat_number FROM seats WHERE room_id = ? ORDER BY id",
    [room.id]
  );

  if (existing.length < room.capacity) {
    const prefix = roomSeatPrefix(room.room_name, room.id);
    const existingNumbers = new Set(existing.map((s) => s.seat_number));
    const toInsert = [];

    for (let i = 1; existing.length + toInsert.length < room.capacity; i++) {
      const seatNumber = `${prefix}-${i}`;
      if (!existingNumbers.has(seatNumber)) {
        toInsert.push([room.id, seatNumber]);
        existingNumbers.add(seatNumber);
      }
    }

    if (toInsert.length) {
      await conn.query("INSERT INTO seats (room_id, seat_number) VALUES ?", [toInsert]);
    }
  } else if (existing.length > room.capacity) {
    const excessCount = existing.length - room.capacity;
    const [unallocated] = await conn.execute(
      `SELECT st.id FROM seats st
       LEFT JOIN allocations al ON al.seat_id = st.id
       WHERE st.room_id = ? AND al.id IS NULL
       ORDER BY st.id DESC
       LIMIT ?`,
      [room.id, excessCount]
    );

    if (unallocated.length < excessCount) {
      const err = new Error(
        "Cannot reduce capacity below seats that already have exam allocations"
      );
      err.statusCode = 409;
      throw err;
    }

    const idsToDelete = unallocated.map((r) => r.id);
    if (idsToDelete.length) {
      await conn.query("DELETE FROM seats WHERE id IN (?)", [idsToDelete]);
    }
  }

  const [updated] = await conn.execute(
    "SELECT id, room_id, seat_number FROM seats WHERE room_id = ? ORDER BY id",
    [room.id]
  );
  return updated.slice(0, room.capacity);
}

function extractRollNumber(rollNo) {
  const matches = String(rollNo || "").match(/\d+/g);
  return matches ? Number(matches[matches.length - 1]) : null;
}

function orderStudentsAvoidingConsecutive(students) {
  const sorted = [...students]
    .map((s) => ({ ...s, numRoll: extractRollNumber(s.roll_no) }))
    .sort((a, b) => {
      if (a.numRoll !== null && b.numRoll !== null && a.numRoll !== b.numRoll) {
        return a.numRoll - b.numRoll;
      }
      if (a.numRoll !== null && b.numRoll === null) return -1;
      if (a.numRoll === null && b.numRoll !== null) return 1;
      return String(a.roll_no).localeCompare(String(b.roll_no));
    });

  // Interleave first and second halves so consecutive roll numbers are separated
  const half = Math.ceil(sorted.length / 2);
  const interleaved = [];
  for (let i = 0; i < half; i++) {
    interleaved.push(sorted[i]);
    if (i + half < sorted.length) {
      interleaved.push(sorted[i + half]);
    }
  }
  return interleaved;
}

// =====================================
// HEALTH & DB TEST
// =====================================

app.get("/", (_req, res) => {
  res.send("Examination Room Guide API is running!");
});

app.get("/api/health", asyncRoute(async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({
    status: "success",
    message: "Backend and MySQL are connected"
  });
}));

app.get("/api/test-db", asyncRoute(async (_req, res) => {
  const [rows] = await pool.query("SELECT 1 AS test");
  res.json({
    status: "success",
    message: "Database connected successfully",
    result: rows
  });
}));

// =====================================
// STUDENT APIs
// =====================================

app.get("/api/students", asyncRoute(async (req, res) => {
  const { search = "", branch = "" } = req.query;
  const conditions = [];
  const params = [];

  if (search.trim()) {
    const term = `%${search.trim()}%`;
    conditions.push("(roll_no LIKE ? OR name LIKE ? OR class_name LIKE ?)");
    params.push(term, term, term);
  }

  if (branch.trim()) {
    conditions.push("class_name = ?");
    params.push(branch.trim());
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [rows] = await pool.query(
    `SELECT id, roll_no, name, class_name, qr_token, fingerprint_id
     FROM students
     ${where}
     ORDER BY roll_no, name, id`,
    params
  );
  res.json(rows);
}));

app.get("/api/students/:id", asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    "SELECT id, roll_no, name, class_name, qr_token, fingerprint_id FROM students WHERE id = ?",
    [req.params.id]
  );

  if (!rows.length) {
    return res.status(404).json({ error: "Student not found" });
  }

  res.json(rows[0]);
}));

app.get("/api/students/:id/qr", asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    "SELECT id, roll_no, name, class_name, qr_token, fingerprint_id FROM students WHERE id = ?",
    [req.params.id]
  );

  if (!rows.length) {
    return res.status(404).json({ error: "Student not found" });
  }

  let student = rows[0];
  if (!student.qr_token) {
    const newToken = randomUUID();
    await pool.execute("UPDATE students SET qr_token = ? WHERE id = ?", [
      newToken,
      student.id
    ]);
    student = { ...student, qr_token: newToken };
  }

  const qrCodeDataUrl = await QRCode.toDataURL(student.qr_token, {
    width: 240,
    margin: 2
  });

  res.json({
    student,
    qr_token: student.qr_token,
    qrCodeDataUrl
  });
}));

app.post("/api/students", asyncRoute(async (req, res) => {
  const rollNo = (req.body.roll_no ?? req.body.student_code ?? "").trim();
  const name = (req.body.name ?? req.body.full_name ?? "").trim();
  const className = (req.body.class_name ?? "").trim();
  const qrToken = (req.body.qr_token ?? "").trim() || randomUUID();
  const rawFingerprint = req.body.fingerprint_id;
  const fingerprintId =
    rawFingerprint !== undefined && rawFingerprint !== null && String(rawFingerprint).trim() !== ""
      ? Number(rawFingerprint)
      : null;

  if (!rollNo || !name || !className) {
    return res.status(400).json({
      error: "Roll number, student name, and class/branch are required"
    });
  }

  if (fingerprintId !== null && (!Number.isInteger(fingerprintId) || fingerprintId < 1)) {
    return res.status(400).json({
      error: "Fingerprint ID must be a positive integer"
    });
  }

  const [result] = await pool.execute(
    `INSERT INTO students (roll_no, name, class_name, qr_token, fingerprint_id)
     VALUES (?, ?, ?, ?, ?)`,
    [rollNo, name, className, qrToken, fingerprintId]
  );

  const [rows] = await pool.execute(
    "SELECT id, roll_no, name, class_name, qr_token, fingerprint_id FROM students WHERE id = ?",
    [result.insertId]
  );

  res.status(201).json({
    success: true,
    student: rows[0]
  });
}));

app.put("/api/students/:id", asyncRoute(async (req, res) => {
  const rollNo = (req.body.roll_no ?? "").trim();
  const name = (req.body.name ?? "").trim();
  const className = (req.body.class_name ?? "").trim();
  const rawFingerprint = req.body.fingerprint_id;
  const fingerprintId =
    rawFingerprint !== undefined && rawFingerprint !== null && String(rawFingerprint).trim() !== ""
      ? Number(rawFingerprint)
      : null;

  if (!rollNo || !name || !className) {
    return res.status(400).json({
      error: "Roll number, student name, and class/branch are required"
    });
  }

  if (fingerprintId !== null && (!Number.isInteger(fingerprintId) || fingerprintId < 1)) {
    return res.status(400).json({
      error: "Fingerprint ID must be a positive integer"
    });
  }

  const [result] = await pool.execute(
    `UPDATE students
     SET roll_no = ?, name = ?, class_name = ?, fingerprint_id = ?
     WHERE id = ?`,
    [rollNo, name, className, fingerprintId, req.params.id]
  );

  if (!result.affectedRows) {
    return res.status(404).json({ error: "Student not found" });
  }

  const [rows] = await pool.execute(
    "SELECT id, roll_no, name, class_name, qr_token, fingerprint_id FROM students WHERE id = ?",
    [req.params.id]
  );

  res.json({
    success: true,
    student: rows[0]
  });
}));

app.delete("/api/students/:id", asyncRoute(async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute("DELETE FROM attendance WHERE student_id = ?", [req.params.id]);
    await conn.execute("DELETE FROM allocations WHERE student_id = ?", [req.params.id]);
    const [result] = await conn.execute("DELETE FROM students WHERE id = ?", [
      req.params.id
    ]);

    if (!result.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: "Student not found" });
    }

    await conn.commit();
    res.json({ success: true, message: "Student deleted" });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// =====================================
// ROOM APIs
// =====================================

app.get("/api/rooms", asyncRoute(async (req, res) => {
  const examId = req.query.exam_id ? Number(req.query.exam_id) : null;

  if (examId) {
    const [rows] = await pool.execute(
      `SELECT
         r.id,
         r.room_name,
         r.capacity,
         COUNT(al.id) AS occupied_seats
       FROM rooms r
       LEFT JOIN allocations al ON al.room_id = r.id AND al.exam_id = ?
       GROUP BY r.id, r.room_name, r.capacity
       ORDER BY r.id`,
      [examId]
    );
    return res.json(rows);
  }

  const [rows] = await pool.query(
    `SELECT
       r.id,
       r.room_name,
       r.capacity,
       COALESCE(MAX(occ.cnt), 0) AS occupied_seats
     FROM rooms r
     LEFT JOIN (
       SELECT room_id, exam_id, COUNT(*) AS cnt
       FROM allocations
       GROUP BY room_id, exam_id
     ) occ ON occ.room_id = r.id
     GROUP BY r.id, r.room_name, r.capacity
     ORDER BY r.id`
  );
  res.json(rows);
}));

app.get("/api/rooms/:id", asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    "SELECT id, room_name, capacity FROM rooms WHERE id = ?",
    [req.params.id]
  );

  if (!rows.length) {
    return res.status(404).json({ error: "Room not found" });
  }

  const [seats] = await pool.execute(
    "SELECT id, room_id, seat_number FROM seats WHERE room_id = ? ORDER BY id",
    [req.params.id]
  );

  res.json({ ...rows[0], seats });
}));

app.post("/api/rooms", asyncRoute(async (req, res) => {
  const roomName = (req.body.room_name ?? req.body.name ?? "").trim();
  const capacity = Number(req.body.capacity);

  if (!roomName || !Number.isInteger(capacity) || capacity <= 0 || capacity > 500) {
    return res.status(400).json({
      error: "Valid room name and capacity (1-500) are required"
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.execute(
      "INSERT INTO rooms (room_name, capacity) VALUES (?, ?)",
      [roomName, capacity]
    );

    const room = { id: result.insertId, room_name: roomName, capacity, occupied_seats: 0 };
    await syncRoomSeats(conn, room);
    await conn.commit();

    res.status(201).json({
      success: true,
      room
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

app.put("/api/rooms/:id", asyncRoute(async (req, res) => {
  const roomName = (req.body.room_name ?? req.body.name ?? "").trim();
  const capacity = Number(req.body.capacity);

  if (!roomName || !Number.isInteger(capacity) || capacity <= 0 || capacity > 500) {
    return res.status(400).json({
      error: "Valid room name and capacity (1-500) are required"
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existing] = await conn.execute(
      "SELECT id, room_name, capacity FROM rooms WHERE id = ?",
      [req.params.id]
    );

    if (!existing.length) {
      await conn.rollback();
      return res.status(404).json({ error: "Room not found" });
    }

    const [[{ maxAllocated }]] = await conn.execute(
      `SELECT COALESCE(MAX(cnt), 0) AS maxAllocated
       FROM (SELECT COUNT(*) AS cnt FROM allocations WHERE room_id = ? GROUP BY exam_id) t`,
      [req.params.id]
    );

    if (capacity < maxAllocated) {
      await conn.rollback();
      return res.status(409).json({
        error: `Cannot reduce capacity below ${maxAllocated} currently allocated seats`
      });
    }

    await conn.execute(
      "UPDATE rooms SET room_name = ?, capacity = ? WHERE id = ?",
      [roomName, capacity, req.params.id]
    );

    const updatedRoom = { id: Number(req.params.id), room_name: roomName, capacity };
    await syncRoomSeats(conn, updatedRoom);
    await conn.commit();

    res.json({
      success: true,
      room: { ...updatedRoom, occupied_seats: Number(maxAllocated) }
    });
  } catch (err) {
    await conn.rollback();
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    throw err;
  } finally {
    conn.release();
  }
}));

app.delete("/api/rooms/:id", asyncRoute(async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [allocs] = await conn.execute(
      "SELECT id FROM allocations WHERE room_id = ? LIMIT 1",
      [req.params.id]
    );
    if (allocs.length) {
      await conn.rollback();
      return res.status(409).json({
        error: "Cannot delete a room that has existing seat allocations"
      });
    }

    await conn.execute("DELETE FROM seats WHERE room_id = ?", [req.params.id]);
    const [result] = await conn.execute("DELETE FROM rooms WHERE id = ?", [
      req.params.id
    ]);

    if (!result.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: "Room not found" });
    }

    await conn.commit();
    res.json({ success: true, message: "Room deleted" });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// =====================================
// EXAM APIs
// =====================================

app.get("/api/exams", asyncRoute(async (_req, res) => {
  const [rows] = await pool.query(
    `SELECT
       id,
       exam_name,
       DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date,
       exam_time,
       status
     FROM exams
     ORDER BY exam_date, id`
  );
  res.json(rows);
}));

app.post("/api/exams", asyncRoute(async (req, res) => {
  const examName = (req.body.exam_name ?? req.body.name ?? "").trim();
  const examDate = (req.body.exam_date ?? req.body.date ?? "").trim();
  const examTime = (req.body.exam_time ?? req.body.time ?? "10:00 AM").trim() || "10:00 AM";
  const status = (req.body.status ?? "upcoming").trim() || "upcoming";

  if (!examName || !examDate) {
    return res.status(400).json({
      error: "Exam name and exam date are required"
    });
  }

  const [result] = await pool.execute(
    "INSERT INTO exams (exam_name, exam_date, exam_time, status) VALUES (?, ?, ?, ?)",
    [examName, examDate, examTime, status]
  );

  const [rows] = await pool.execute(
    `SELECT id, exam_name, DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date, exam_time, status
     FROM exams WHERE id = ?`,
    [result.insertId]
  );

  res.status(201).json({
    success: true,
    exam: rows[0]
  });
}));

app.put("/api/exams/:id", asyncRoute(async (req, res) => {
  const examName = (req.body.exam_name ?? req.body.name ?? "").trim();
  const examDate = (req.body.exam_date ?? req.body.date ?? "").trim();
  const examTime = (req.body.exam_time ?? req.body.time ?? "10:00 AM").trim() || "10:00 AM";
  const status = (req.body.status ?? "upcoming").trim() || "upcoming";

  if (!examName || !examDate) {
    return res.status(400).json({
      error: "Exam name and exam date are required"
    });
  }

  const [result] = await pool.execute(
    "UPDATE exams SET exam_name = ?, exam_date = ?, exam_time = ?, status = ? WHERE id = ?",
    [examName, examDate, examTime, status, req.params.id]
  );

  if (!result.affectedRows) {
    return res.status(404).json({ error: "Exam not found" });
  }

  const [rows] = await pool.execute(
    `SELECT id, exam_name, DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date, exam_time, status
     FROM exams WHERE id = ?`,
    [req.params.id]
  );

  res.json({
    success: true,
    exam: rows[0]
  });
}));

app.delete("/api/exams/:id", asyncRoute(async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute("DELETE FROM attendance WHERE exam_id = ?", [req.params.id]);
    await conn.execute("DELETE FROM allocations WHERE exam_id = ?", [req.params.id]);
    const [result] = await conn.execute("DELETE FROM exams WHERE id = ?", [
      req.params.id
    ]);

    if (!result.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ error: "Exam not found" });
    }

    await conn.commit();
    res.json({ success: true, message: "Exam deleted" });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// =====================================
// ALLOCATION APIs
// =====================================

async function fetchAllocations(conn, examId) {
  const params = [];
  let where = "";

  if (examId) {
    where = "WHERE al.exam_id = ?";
    params.push(examId);
  }

  const [rows] = await conn.query(
    `SELECT
       al.id,
       al.exam_id,
       e.exam_name,
       al.student_id,
       s.roll_no,
       s.name,
       s.class_name,
       al.room_id,
       r.room_name,
       al.seat_id,
       st.seat_number
     FROM allocations al
     JOIN exams e ON e.id = al.exam_id
     JOIN students s ON s.id = al.student_id
     JOIN rooms r ON r.id = al.room_id
     JOIN seats st ON st.id = al.seat_id
     ${where}
     ORDER BY r.id, st.id`,
    params
  );

  return rows;
}

app.get("/api/allocations", asyncRoute(async (req, res) => {
  const rows = await fetchAllocations(pool, req.query.exam_id);
  res.json(rows);
}));

app.post("/api/allocations/generate", asyncRoute(async (req, res) => {
  const examId = Number(req.body.exam_id);
  const requestedRoomIds = Array.isArray(req.body.room_ids)
    ? req.body.room_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    : [];

  if (!examId) {
    return res.status(400).json({ error: "exam_id is required" });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [exams] = await conn.execute("SELECT id FROM exams WHERE id = ?", [examId]);
    if (!exams.length) {
      await conn.rollback();
      return res.status(404).json({ error: "Exam not found" });
    }

    const [students] = await conn.query(
      "SELECT id, roll_no, name, class_name FROM students"
    );
    const [rooms] = requestedRoomIds.length
      ? await conn.query(
          "SELECT id, room_name, capacity FROM rooms WHERE id IN (?) ORDER BY id",
          [requestedRoomIds]
        )
      : await conn.query("SELECT id, room_name, capacity FROM rooms ORDER BY id");

    if (!students.length) {
      await conn.rollback();
      return res.status(400).json({ error: "Add students before generating seat allocation" });
    }
    if (!rooms.length) {
      await conn.rollback();
      return res.status(400).json({ error: "Select at least one room for seat allocation" });
    }

    const queue = orderStudentsAvoidingConsecutive(students);
    await conn.execute("DELETE FROM allocations WHERE exam_id = ?", [examId]);

    const inserts = [];
    for (const room of rooms) {
      if (!queue.length) break;
      const roomSeats = await syncRoomSeats(conn, room);
      let prevNum = null;

      for (const seat of roomSeats) {
        if (!queue.length) break;

        let chosenIndex = 0;
        if (prevNum !== null) {
          const nonAdjacentIndex = queue.findIndex(
            (cand) => cand.numRoll === null || Math.abs(cand.numRoll - prevNum) !== 1
          );
          if (nonAdjacentIndex !== -1) {
            chosenIndex = nonAdjacentIndex;
          }
        }

        const [chosen] = queue.splice(chosenIndex, 1);
        prevNum = chosen.numRoll;
        inserts.push([examId, chosen.id, room.id, seat.id]);
      }
    }

    if (inserts.length) {
      await conn.query(
        "INSERT INTO allocations (exam_id, student_id, room_id, seat_id) VALUES ?",
        [inserts]
      );
    }

    const allocations = await fetchAllocations(conn, examId);
    await conn.commit();

    res.status(201).json({
      success: true,
      allocated: allocations.length,
      totalStudents: students.length,
      unallocated: Math.max(0, students.length - allocations.length),
      allocations
    });
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}));

// =====================================
// ATTENDANCE APIs (QR, MANUAL, FINGERPRINT)
// =====================================

async function getStudentAllocation(examId, studentId) {
  const [rows] = await pool.execute(
    `SELECT al.id, r.room_name, st.seat_number
     FROM allocations al
     JOIN rooms r ON r.id = al.room_id
     JOIN seats st ON st.id = al.seat_id
     WHERE al.exam_id = ? AND al.student_id = ?`,
    [examId, studentId]
  );
  return rows[0] || null;
}

async function fetchAttendanceRecord(examId, studentId) {
  const [rows] = await pool.execute(
    `SELECT
       a.id,
       a.exam_id,
       e.exam_name,
       a.student_id,
       s.roll_no,
       s.name,
       s.class_name,
       a.check_in_time,
       a.status,
       a.method,
       a.device_id,
       r.room_name,
       st.seat_number
     FROM attendance a
     JOIN students s ON s.id = a.student_id
     LEFT JOIN exams e ON e.id = a.exam_id
     LEFT JOIN allocations al ON al.exam_id = a.exam_id AND al.student_id = a.student_id
     LEFT JOIN rooms r ON r.id = al.room_id
     LEFT JOIN seats st ON st.id = al.seat_id
     WHERE a.exam_id = ? AND a.student_id = ?`,
    [examId, studentId]
  );
  return rows[0] || null;
}

async function recordVerifiedAttendance({ examId, student, method, deviceId = null, requireAllocation = true }) {
  const [exams] = await pool.execute("SELECT id, exam_name FROM exams WHERE id = ?", [examId]);
  if (!exams.length) {
    return { statusCode: 404, body: { error: "Examination not found" } };
  }

  const allocation = await getStudentAllocation(examId, student.id);
  if (requireAllocation && !allocation) {
    return {
      statusCode: 400,
      body: {
        error: `${student.name.trim()} (${student.roll_no}) has no seat allocation for this examination`
      }
    };
  }

  const existing = await fetchAttendanceRecord(examId, student.id);
  if (existing && existing.status === "present") {
    return {
      statusCode: 409,
      body: {
        error: `Attendance already marked for ${student.name.trim()} (${student.roll_no})`,
        duplicate: true,
        record: existing,
        allocation
      }
    };
  }

  await pool.execute(
    `INSERT INTO attendance (exam_id, student_id, status, method, device_id)
     VALUES (?, ?, 'present', ?, ?)
     ON DUPLICATE KEY UPDATE
       check_in_time = CURRENT_TIMESTAMP,
       status = 'present',
       method = VALUES(method),
       device_id = VALUES(device_id)`,
    [examId, student.id, method, deviceId]
  );

  const record = await fetchAttendanceRecord(examId, student.id);
  return {
    statusCode: 200,
    body: {
      success: true,
      record,
      allocation
    }
  };
}

app.post("/api/attendance/qr", asyncRoute(async (req, res) => {
  let { qr_token, roll_no, exam_id } = req.body;

  if (!exam_id) {
    return res.status(400).json({ error: "exam_id is required" });
  }

  if (typeof qr_token === "string") {
    const trimmed = qr_token.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        qr_token = parsed.qr_token ?? parsed.token ?? "";
        roll_no = roll_no || parsed.roll_no || "";
      } catch {
        qr_token = trimmed;
      }
    } else {
      qr_token = trimmed;
    }
  }

  if (!qr_token && !roll_no) {
    return res.status(400).json({ error: "qr_token or roll_no is required" });
  }

  const [students] = qr_token
    ? await pool.execute("SELECT * FROM students WHERE qr_token = ? OR roll_no = ?", [
        qr_token,
        qr_token
      ])
    : await pool.execute("SELECT * FROM students WHERE roll_no = ?", [roll_no]);

  if (!students.length) {
    return res.status(404).json({ error: "Student not found for QR code" });
  }

  const result = await recordVerifiedAttendance({
    examId: Number(exam_id),
    student: students[0],
    method: "QR",
    requireAllocation: true
  });

  res.status(result.statusCode).json(result.body);
}));

app.post("/api/attendance/manual", asyncRoute(async (req, res) => {
  const { roll_no, student_id, exam_id } = req.body;

  if (!exam_id) {
    return res.status(400).json({ error: "exam_id is required" });
  }
  if (!roll_no && !student_id) {
    return res.status(400).json({ error: "roll_no or student_id is required" });
  }

  const [students] = student_id
    ? await pool.execute("SELECT * FROM students WHERE id = ?", [student_id])
    : await pool.execute("SELECT * FROM students WHERE roll_no = ?", [roll_no]);

  if (!students.length) {
    return res.status(404).json({ error: "Student not found" });
  }

  const result = await recordVerifiedAttendance({
    examId: Number(exam_id),
    student: students[0],
    method: "MANUAL",
    requireAllocation: true
  });

  res.status(result.statusCode).json(result.body);
}));

app.post("/api/attendance/fingerprint", asyncRoute(async (req, res) => {
  const fingerprintId = Number(req.body.fingerprint_id);
  const deviceId = (req.body.device_id ?? "ESP32-R307").trim();
  let examId = req.body.exam_id ? Number(req.body.exam_id) : null;

  if (!Number.isInteger(fingerprintId) || fingerprintId < 1) {
    return res.status(400).json({ error: "Valid fingerprint_id is required" });
  }

  if (!examId) {
    const [activeExams] = await pool.query(
      `SELECT id FROM exams
       ORDER BY CASE WHEN LOWER(status) = 'today' THEN 0 ELSE 1 END, exam_date, id
       LIMIT 1`
    );
    if (!activeExams.length) {
      return res.status(404).json({ error: "No examination available" });
    }
    examId = activeExams[0].id;
  }

  const [students] = await pool.execute(
    "SELECT * FROM students WHERE fingerprint_id = ?",
    [fingerprintId]
  );

  if (!students.length) {
    return res.status(404).json({ error: "Fingerprint ID not registered" });
  }

  const result = await recordVerifiedAttendance({
    examId,
    student: students[0],
    method: "FINGERPRINT",
    deviceId,
    requireAllocation: true
  });

  res.status(result.statusCode).json(result.body);
}));

app.get("/api/attendance", asyncRoute(async (req, res) => {
  const { exam_id } = req.query;
  const params = [];
  let where = "";

  if (exam_id) {
    where = "WHERE a.exam_id = ?";
    params.push(exam_id);
  }

  const [rows] = await pool.query(
    `SELECT
       a.id,
       a.exam_id,
       e.exam_name,
       a.student_id,
       s.roll_no,
       s.name,
       s.class_name,
       a.check_in_time,
       a.status,
       a.method,
       a.device_id,
       r.room_name,
       st.seat_number
     FROM attendance a
     JOIN students s ON s.id = a.student_id
     LEFT JOIN exams e ON e.id = a.exam_id
     LEFT JOIN allocations al ON al.exam_id = a.exam_id AND al.student_id = a.student_id
     LEFT JOIN rooms r ON r.id = al.room_id
     LEFT JOIN seats st ON st.id = al.seat_id
     ${where}
     ORDER BY a.check_in_time DESC`,
    params
  );

  res.json(rows);
}));

// =====================================
// DASHBOARD API
// =====================================

app.get("/api/dashboard", asyncRoute(async (req, res) => {
  let examId = req.query.exam_id ? Number(req.query.exam_id) : null;

  if (!examId) {
    const [exams] = await pool.query(
      `SELECT id FROM exams
       ORDER BY CASE WHEN LOWER(status) = 'today' THEN 0 ELSE 1 END, exam_date, id
       LIMIT 1`
    );
    examId = exams[0]?.id || null;
  }

  const [[{ totalStudents }]] = await pool.query(
    "SELECT COUNT(*) AS totalStudents FROM students"
  );
  const [[{ totalExams }]] = await pool.query(
    "SELECT COUNT(*) AS totalExams FROM exams"
  );
  const [[{ totalRooms }]] = await pool.query(
    "SELECT COUNT(*) AS totalRooms FROM rooms"
  );

  let allocatedSeats = 0;
  let presentStudents = 0;
  let roomOccupancy = [];

  if (examId) {
    const [[allocRow]] = await pool.execute(
      "SELECT COUNT(*) AS allocatedSeats FROM allocations WHERE exam_id = ?",
      [examId]
    );
    allocatedSeats = allocRow.allocatedSeats;

    const [[presentRow]] = await pool.execute(
      "SELECT COUNT(*) AS presentStudents FROM attendance WHERE exam_id = ? AND status = 'present'",
      [examId]
    );
    presentStudents = presentRow.presentStudents;

    const [occRows] = await pool.execute(
      `SELECT r.id, r.room_name, r.capacity, COUNT(al.id) AS occupied
       FROM rooms r
       LEFT JOIN allocations al ON al.room_id = r.id AND al.exam_id = ?
       GROUP BY r.id, r.room_name, r.capacity
       ORDER BY r.id`,
      [examId]
    );
    roomOccupancy = occRows;
  } else {
    const [occRows] = await pool.query(
      "SELECT id, room_name, capacity, 0 AS occupied FROM rooms ORDER BY id"
    );
    roomOccupancy = occRows;
  }

  const absentStudents = Math.max(0, allocatedSeats - presentStudents);

  const [upcomingExams] = await pool.query(
    `SELECT id, exam_name, DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date, exam_time, status
     FROM exams
     ORDER BY exam_date, id
     LIMIT 5`
  );

  const [recentAttendance] = await pool.query(
    `SELECT
       a.id,
       a.exam_id,
       e.exam_name,
       s.roll_no,
       s.name,
       a.status,
       a.method,
       a.check_in_time,
       r.room_name,
       st.seat_number
     FROM attendance a
     JOIN students s ON s.id = a.student_id
     LEFT JOIN exams e ON e.id = a.exam_id
     LEFT JOIN allocations al ON al.exam_id = a.exam_id AND al.student_id = a.student_id
     LEFT JOIN rooms r ON r.id = al.room_id
     LEFT JOIN seats st ON st.id = al.seat_id
     ORDER BY a.check_in_time DESC
     LIMIT 8`
  );

  res.json({
    examId,
    totalStudents,
    totalExams,
    totalRooms,
    allocatedSeats,
    presentStudents,
    absentStudents,
    upcomingExams,
    roomOccupancy,
    recentAttendance
  });
}));

// =====================================
// ERROR HANDLER
// =====================================

app.use((err, _req, res, _next) => {
  console.error("Backend error:", err);

  if (err.code === "ER_DUP_ENTRY") {
    return res.status(409).json({
      error: "Duplicate roll number, QR token, or fingerprint ID already exists"
    });
  }

  if (err.code === "ER_NO_REFERENCED_ROW_2") {
    return res.status(400).json({
      error: "Referenced exam, student, room, or seat does not exist"
    });
  }

  res.status(err.statusCode || 500).json({
    error: err.message || "Server error"
  });
});

// =====================================
// START SERVER
// =====================================

const PORT = Number(process.env.PORT || 3001);

ensureSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Examination Room Guide API running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database schema:", err);
    process.exit(1);
  });
