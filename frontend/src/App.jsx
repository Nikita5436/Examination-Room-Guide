import { useState, useEffect, useRef, useCallback } from "react";
import jsQR from "jsqr";
import "./App.css";

async function apiRequest(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...options,
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

function formatDateTime(value) {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

export default function App() {
  const [page, setPage] = useState("Dashboard");
  const [backendOnline, setBackendOnline] = useState(false);
  const hasLoadedInitialRef = useRef(false);

  const [students, setStudents] = useState([]);
  const [exams, setExams] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [selectedExamId, setSelectedExamId] = useState("");
  const [selectedRoomIds, setSelectedRoomIds] = useState([]);
  const [allocation, setAllocation] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [dashboard, setDashboard] = useState({
    totalStudents: 0,
    totalExams: 0,
    totalRooms: 0,
    allocatedSeats: 0,
    presentStudents: 0,
    absentStudents: 0,
    upcomingExams: [],
    roomOccupancy: [],
    recentAttendance: [],
  });

  // Student filters & forms
  const [studentSearch, setStudentSearch] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [studentForm, setStudentForm] = useState({
    roll_no: "",
    name: "",
    class_name: "",
    fingerprint_id: "",
  });
  const [editingStudent, setEditingStudent] = useState(null);

  // Exam forms
  const [examForm, setExamForm] = useState({
    exam_name: "",
    exam_date: "",
    exam_time: "10:00 AM",
    status: "upcoming",
  });
  const [editingExam, setEditingExam] = useState(null);

  // Room forms
  const [roomForm, setRoomForm] = useState({
    room_name: "",
    capacity: "",
  });
  const [editingRoom, setEditingRoom] = useState(null);

  // QR & Scanner state
  const [qrModal, setQrModal] = useState(null);
  const [qrInput, setQrInput] = useState("");
  const [qrFeedback, setQrFeedback] = useState(null);
  const [cameraActive, setCameraActive] = useState(false);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const lastScanRef = useRef({ token: "", at: 0 });

  const refreshDashboard = useCallback(async (examId) => {
    const query = examId ? `?exam_id=${examId}` : "";
    const data = await apiRequest(`/api/dashboard${query}`);
    setDashboard(data);
  }, []);

  const refreshRooms = useCallback(async (examId) => {
    const query = examId ? `?exam_id=${examId}` : "";
    const roomData = await apiRequest(`/api/rooms${query}`);
    setRooms(roomData);
    setSelectedRoomIds((prev) =>
      prev.length ? prev.filter((id) => roomData.some((r) => r.id === id)) : roomData.map((r) => r.id)
    );
  }, []);

  const refreshExamContext = useCallback(
    async (examId) => {
      if (!examId) {
        setAllocation([]);
        setAttendance([]);
        await refreshDashboard("");
        await refreshRooms("");
        return;
      }

      const [allocData, attendanceData] = await Promise.all([
        apiRequest(`/api/allocations?exam_id=${examId}`),
        apiRequest(`/api/attendance?exam_id=${examId}`),
      ]);
      setAllocation(allocData);
      setAttendance(attendanceData);
      await Promise.all([refreshDashboard(examId), refreshRooms(examId)]);
    },
    [refreshDashboard, refreshRooms]
  );

  // Health check + initial load
  useEffect(() => {
    let active = true;

    async function loadInitialData() {
      try {
        const [studentData, roomData, examData] = await Promise.all([
          apiRequest("/api/students"),
          apiRequest("/api/rooms"),
          apiRequest("/api/exams"),
        ]);

        if (!active) return;
        hasLoadedInitialRef.current = true;
        setStudents(studentData);
        setRooms(roomData);
        setSelectedRoomIds(roomData.map((r) => r.id));
        setExams(examData);

        const defaultExamId = examData.length > 0 ? String(examData[0].id) : "";
        setSelectedExamId((prev) => prev || defaultExamId);
        await refreshDashboard(defaultExamId);
      } catch (error) {
        console.error("Initial load error:", error);
      }
    }

    async function checkBackendHealth() {
      try {
        const health = await apiRequest("/api/health");
        const healthy = health.status === "success";
        if (!active) return;
        setBackendOnline(healthy);
        if (healthy && !hasLoadedInitialRef.current) {
          loadInitialData();
        }
      } catch {
        if (active) {
          setBackendOnline(false);
          hasLoadedInitialRef.current = false;
        }
      }
    }

    checkBackendHealth();
    const interval = setInterval(checkBackendHealth, 5000);

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [refreshDashboard]);

  // Reload exam-scoped data when selectedExamId changes
  useEffect(() => {
    if (!selectedExamId) return;
    refreshExamContext(selectedExamId).catch((err) =>
      console.error("Exam context load error:", err)
    );
  }, [selectedExamId, refreshExamContext]);

  // Submit QR token (from camera or manual box)
  const submitQrAttendance = useCallback(
    async (rawToken) => {
      const token = String(rawToken || "").trim();
      if (!selectedExamId) {
        setQrFeedback({ type: "error", message: "Please select an examination first." });
        return;
      }
      if (!token) {
        setQrFeedback({ type: "error", message: "Scan or enter a QR token or roll number." });
        return;
      }

      try {
        const data = await apiRequest("/api/attendance/qr", {
          method: "POST",
          body: JSON.stringify({
            exam_id: Number(selectedExamId),
            qr_token: token,
          }),
        });

        setQrInput("");
        const seatInfo = data.allocation
          ? ` — ${data.allocation.room_name}, Seat ${data.allocation.seat_number}`
          : "";
        setQrFeedback({
          type: "success",
          message: `Verified & marked ${data.record.name.trim()} (${data.record.roll_no}) present${seatInfo}.`,
        });
        await refreshExamContext(selectedExamId);
      } catch (error) {
        setQrFeedback({ type: "error", message: error.message });
      }
    },
    [selectedExamId, refreshExamContext]
  );

  // Camera QR Scanner loop using jsQR
  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  useEffect(() => {
    if (!cameraActive) return;

    let cancelled = false;
    let frameId = null;

    async function startScanner() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Camera access is not supported in this browser.");
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;

        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        const scanFrame = () => {
          if (cancelled) return;
          const canvas = canvasRef.current;
          if (video.readyState === video.HAVE_ENOUGH_DATA && canvas) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(imageData.data, imageData.width, imageData.height, {
              inversionAttempts: "dontInvert",
            });

            if (code?.data) {
              const now = Date.now();
              if (
                lastScanRef.current.token !== code.data ||
                now - lastScanRef.current.at > 3000
              ) {
                lastScanRef.current = { token: code.data, at: now };
                submitQrAttendance(code.data);
              }
            }
          }
          frameId = requestAnimationFrame(scanFrame);
        };

        frameId = requestAnimationFrame(scanFrame);
      } catch (error) {
        setQrFeedback({
          type: "error",
          message: `Camera error: ${error.message}`,
        });
        stopCamera();
      }
    }

    startScanner();

    return () => {
      cancelled = true;
      if (frameId) cancelAnimationFrame(frameId);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [cameraActive, submitQrAttendance, stopCamera]);

  // Stop camera if navigating away from Attendance
  useEffect(() => {
    if (page !== "Attendance" && cameraActive) {
      stopCamera();
    }
  }, [page, cameraActive, stopCamera]);

  const menu = ["Dashboard", "Students", "Exams", "Rooms", "Seat Allocation", "Attendance"];

  // ================= STUDENT HANDLERS =================

  async function addStudent(e) {
    e.preventDefault();
    try {
      const data = await apiRequest("/api/students", {
        method: "POST",
        body: JSON.stringify(studentForm),
      });
      setStudents((prev) => [...prev, data.student]);
      setStudentForm({ roll_no: "", name: "", class_name: "", fingerprint_id: "" });
      await refreshDashboard(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function saveStudentEdit(e) {
    e.preventDefault();
    if (!editingStudent) return;
    try {
      const data = await apiRequest(`/api/students/${editingStudent.id}`, {
        method: "PUT",
        body: JSON.stringify({
          roll_no: editingStudent.roll_no,
          name: editingStudent.name,
          class_name: editingStudent.class_name,
          fingerprint_id: editingStudent.fingerprint_id ?? "",
        }),
      });
      setStudents((prev) =>
        prev.map((s) => (s.id === data.student.id ? data.student : s))
      );
      setEditingStudent(null);
      if (selectedExamId) await refreshExamContext(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function deleteStudent(student) {
    if (!window.confirm(`Delete student ${student.name.trim()} (${student.roll_no})?`)) {
      return;
    }
    try {
      await apiRequest(`/api/students/${student.id}`, { method: "DELETE" });
      setStudents((prev) => prev.filter((s) => s.id !== student.id));
      await refreshExamContext(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function openStudentQr(studentId) {
    try {
      const data = await apiRequest(`/api/students/${studentId}/qr`);
      setQrModal(data);
    } catch (error) {
      alert(error.message);
    }
  }

  // ================= EXAM HANDLERS =================

  async function addExam(e) {
    e.preventDefault();
    try {
      const data = await apiRequest("/api/exams", {
        method: "POST",
        body: JSON.stringify(examForm),
      });
      setExams((prev) => [...prev, data.exam]);
      if (!selectedExamId) setSelectedExamId(String(data.exam.id));
      setExamForm({ exam_name: "", exam_date: "", exam_time: "10:00 AM", status: "upcoming" });
      await refreshDashboard(selectedExamId || data.exam.id);
    } catch (error) {
      alert(error.message);
    }
  }

  async function saveExamEdit(e) {
    e.preventDefault();
    if (!editingExam) return;
    try {
      const data = await apiRequest(`/api/exams/${editingExam.id}`, {
        method: "PUT",
        body: JSON.stringify(editingExam),
      });
      setExams((prev) => prev.map((ex) => (ex.id === data.exam.id ? data.exam : ex)));
      setEditingExam(null);
      await refreshDashboard(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function deleteExam(exam) {
    if (!window.confirm(`Delete examination "${exam.exam_name}"?`)) {
      return;
    }
    try {
      await apiRequest(`/api/exams/${exam.id}`, { method: "DELETE" });
      const remaining = exams.filter((ex) => ex.id !== exam.id);
      setExams(remaining);
      if (String(exam.id) === selectedExamId) {
        const nextId = remaining.length ? String(remaining[0].id) : "";
        setSelectedExamId(nextId);
        if (!nextId) await refreshExamContext("");
      } else {
        await refreshDashboard(selectedExamId);
      }
    } catch (error) {
      alert(error.message);
    }
  }

  // ================= ROOM HANDLERS =================

  async function addRoom(e) {
    e.preventDefault();
    try {
      const data = await apiRequest("/api/rooms", {
        method: "POST",
        body: JSON.stringify({
          room_name: roomForm.room_name,
          capacity: Number(roomForm.capacity),
        }),
      });
      setRooms((prev) => [...prev, data.room]);
      setSelectedRoomIds((prev) => [...prev, data.room.id]);
      setRoomForm({ room_name: "", capacity: "" });
      await refreshDashboard(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function saveRoomEdit(e) {
    e.preventDefault();
    if (!editingRoom) return;
    try {
      const data = await apiRequest(`/api/rooms/${editingRoom.id}`, {
        method: "PUT",
        body: JSON.stringify({
          room_name: editingRoom.room_name,
          capacity: Number(editingRoom.capacity),
        }),
      });
      setRooms((prev) => prev.map((r) => (r.id === data.room.id ? data.room : r)));
      setEditingRoom(null);
      await refreshExamContext(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  async function deleteRoom(room) {
    if (!window.confirm(`Delete room "${room.room_name}"?`)) return;
    try {
      await apiRequest(`/api/rooms/${room.id}`, { method: "DELETE" });
      setRooms((prev) => prev.filter((r) => r.id !== room.id));
      setSelectedRoomIds((prev) => prev.filter((id) => id !== room.id));
      await refreshDashboard(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  // ================= ALLOCATION & ATTENDANCE =================

  function toggleRoomSelection(roomId) {
    setSelectedRoomIds((prev) =>
      prev.includes(roomId) ? prev.filter((id) => id !== roomId) : [...prev, roomId]
    );
  }

  async function generateAllocation() {
    if (!selectedExamId) {
      alert("Create or select an examination first.");
      return;
    }
    if (!selectedRoomIds.length) {
      alert("Select at least one available room.");
      return;
    }

    try {
      const data = await apiRequest("/api/allocations/generate", {
        method: "POST",
        body: JSON.stringify({
          exam_id: Number(selectedExamId),
          room_ids: selectedRoomIds,
        }),
      });

      setAllocation(data.allocations);
      await refreshExamContext(selectedExamId);
      if (data.unallocated > 0) {
        alert(
          `Allocated ${data.allocated} students. ${data.unallocated} student(s) could not be seated because selected room capacity is full.`
        );
      }
    } catch (error) {
      alert(error.message);
    }
  }

  function downloadAllocationCsv() {
    if (!allocation.length) return;
    const exam = exams.find((ex) => String(ex.id) === selectedExamId);
    const header = ["Exam", "Room", "Seat", "Roll No", "Student Name", "Branch/Class"];
    const rows = allocation.map((item) => [
      exam?.exam_name || item.exam_name || "",
      item.room_name,
      item.seat_number,
      item.roll_no,
      item.name.trim(),
      item.class_name,
    ]);
    const csv = [header, ...rows]
      .map((cols) =>
        cols.map((val) => `"${String(val).replace(/"/g, '""')}"`).join(",")
      )
      .join("\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `seating-chart-exam-${selectedExamId}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function markPresent(student) {
    if (!selectedExamId) return;
    try {
      await apiRequest("/api/attendance/manual", {
        method: "POST",
        body: JSON.stringify({
          exam_id: Number(selectedExamId),
          student_id: student.student_id,
        }),
      });
      await refreshExamContext(selectedExamId);
    } catch (error) {
      alert(error.message);
    }
  }

  // Derived collections
  const branches = [...new Set(students.map((s) => s.class_name).filter(Boolean))].sort();
  const filteredStudents = students.filter((s) => {
    const matchesBranch = !branchFilter || s.class_name === branchFilter;
    const term = studentSearch.trim().toLowerCase();
    const matchesSearch =
      !term ||
      s.roll_no.toLowerCase().includes(term) ||
      s.name.toLowerCase().includes(term) ||
      s.class_name.toLowerCase().includes(term);
    return matchesBranch && matchesSearch;
  });

  const allocationsByRoom = allocation.reduce((acc, item) => {
    if (!acc[item.room_name]) acc[item.room_name] = [];
    acc[item.room_name].push(item);
    return acc;
  }, {});

  const presentStudentIds = new Set(
    attendance.filter((a) => a.status === "present").map((a) => a.student_id)
  );
  const presentCount = allocation.filter((s) => presentStudentIds.has(s.student_id)).length;
  const absentCount = Math.max(0, allocation.length - presentCount);
  const selectedCapacity = rooms
    .filter((r) => selectedRoomIds.includes(r.id))
    .reduce((sum, r) => sum + Number(r.capacity), 0);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">🎓</div>
          <div>
            <h2>ExamFlow</h2>
            <small>Examination Management</small>
          </div>
        </div>

        <p className="menu-title">MENU</p>

        {menu.map((item) => (
          <button
            key={item}
            className={`menu-item ${page === item ? "active" : ""}`}
            onClick={() => setPage(item)}
          >
            <span className="menu-icon">
              {item === "Dashboard" && "▦"}
              {item === "Students" && "♙"}
              {item === "Exams" && "▤"}
              {item === "Rooms" && "▣"}
              {item === "Seat Allocation" && "⌖"}
              {item === "Attendance" && "✓"}
            </span>
            {item}
          </button>
        ))}

        <div className="sidebar-bottom">
          <div className="admin-profile">
            <div className="profile-avatar">A</div>
            <div>
              <strong>Administrator</strong>
              <small>Exam Coordinator</small>
            </div>
          </div>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <span className="breadcrumb">Workspace / {page}</span>
            <h1>{page}</h1>
          </div>

          <div className="top-right">
            <div className={`status ${backendOnline ? "" : "offline"}`}>
              <span /> {backendOnline ? "Backend Online" : "Backend Offline"}
            </div>
            <div className="top-avatar">A</div>
          </div>
        </header>

        {page === "Dashboard" && (
          <>
            <div className="welcome">
              <div>
                <h2>Welcome back, Administrator 👋</h2>
                <p>Manage examinations, students, rooms, seating charts, and QR/biometric attendance.</p>
              </div>
              <button className="primary-btn" onClick={() => setPage("Seat Allocation")}>
                + Generate Seating
              </button>
            </div>

            <div className="stats-grid">
              <Stat title="Total Students" value={dashboard.totalStudents} icon="♙" color="blue" />
              <Stat title="Total Examinations" value={dashboard.totalExams} icon="▤" color="purple" />
              <Stat title="Total Rooms" value={dashboard.totalRooms} icon="▣" color="orange" />
              <Stat title="Allocated Seats" value={dashboard.allocatedSeats} icon="⌖" color="teal" />
              <Stat title="Present Students" value={dashboard.presentStudents} icon="✓" color="green" />
              <Stat title="Absent Students" value={dashboard.absentStudents} icon="!" color="red-soft" />
            </div>

            <div className="dashboard-grid">
              <section className="panel">
                <div className="panel-header">
                  <h3>Upcoming Examinations</h3>
                  <button className="text-btn" onClick={() => setPage("Exams")}>
                    View all →
                  </button>
                </div>

                {dashboard.upcomingExams.length === 0 ? (
                  <p className="muted">No examinations scheduled.</p>
                ) : (
                  dashboard.upcomingExams.map((exam) => (
                    <div className="exam-row" key={exam.id}>
                      <div className="exam-icon">▤</div>
                      <div className="exam-info">
                        <strong>{exam.exam_name}</strong>
                        <small>
                          {exam.exam_date} · {exam.exam_time || "10:00 AM"}
                        </small>
                      </div>
                      <span className="badge upcoming">{exam.status}</span>
                    </div>
                  ))
                )}
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h3>Room Occupancy</h3>
                  <button className="text-btn" onClick={() => setPage("Rooms")}>
                    Manage →
                  </button>
                </div>
                <div className="occupancy-list">
                  {dashboard.roomOccupancy.map((room) => {
                    const pct = room.capacity
                      ? Math.min(100, Math.round((room.occupied / room.capacity) * 100))
                      : 0;
                    return (
                      <div className="occupancy-row" key={room.id}>
                        <div className="occupancy-row-top">
                          <strong>{room.room_name}</strong>
                          <span>
                            {room.occupied} / {room.capacity} seats ({pct}%)
                          </span>
                        </div>
                        <div className="room-progress">
                          <div style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>

            <div className="dashboard-grid">
              <section className="panel">
                <div className="panel-header">
                  <h3>Recent Attendance</h3>
                  <button className="text-btn" onClick={() => setPage("Attendance")}>
                    Open scanner →
                  </button>
                </div>
                {dashboard.recentAttendance.length === 0 ? (
                  <p className="muted">No attendance recorded yet.</p>
                ) : (
                  <div className="table-wrapper">
                    <table>
                      <thead>
                        <tr>
                          <th>Roll No.</th>
                          <th>Student</th>
                          <th>Room / Seat</th>
                          <th>Method</th>
                          <th>Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.recentAttendance.map((rec) => (
                          <tr key={rec.id}>
                            <td>{rec.roll_no}</td>
                            <td>{(rec.name || "").trim()}</td>
                            <td>
                              {rec.room_name ? `${rec.room_name} · ${rec.seat_number}` : "-"}
                            </td>
                            <td>
                              <span className="badge">{rec.method}</span>
                            </td>
                            <td>{formatDateTime(rec.check_in_time)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h3>Quick Actions</h3>
                </div>
                <div className="quick-actions">
                  <button onClick={() => setPage("Students")}>＋ Add Students</button>
                  <button onClick={() => setPage("Exams")}>＋ Create Exam</button>
                  <button onClick={() => setPage("Rooms")}>＋ Add Room</button>
                  <button onClick={() => setPage("Attendance")}>⌖ QR Attendance</button>
                </div>
              </section>
            </div>
          </>
        )}

        {page === "Students" && (
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Student Management</h3>
                <p className="muted">Add, edit, search, filter, and generate QR passes</p>
              </div>
              <span className="badge">{filteredStudents.length} Students</span>
            </div>

            <form className="form-grid" onSubmit={addStudent}>
              <input
                placeholder="Roll Number"
                value={studentForm.roll_no}
                onChange={(e) => setStudentForm({ ...studentForm, roll_no: e.target.value })}
                required
              />
              <input
                placeholder="Student Name"
                value={studentForm.name}
                onChange={(e) => setStudentForm({ ...studentForm, name: e.target.value })}
                required
              />
              <input
                placeholder="Branch / Class (e.g. ECE-6A)"
                value={studentForm.class_name}
                onChange={(e) => setStudentForm({ ...studentForm, class_name: e.target.value })}
                required
              />
              <input
                type="number"
                min="1"
                placeholder="Fingerprint ID (optional)"
                value={studentForm.fingerprint_id}
                onChange={(e) =>
                  setStudentForm({ ...studentForm, fingerprint_id: e.target.value })
                }
              />
              <button className="primary-btn" type="submit">
                + Add Student
              </button>
            </form>

            <div className="filter-bar">
              <input
                placeholder="Search by roll number, name, or branch..."
                value={studentSearch}
                onChange={(e) => setStudentSearch(e.target.value)}
              />
              <select
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
              >
                <option value="">All Branches / Classes</option>
                {branches.map((branch) => (
                  <option key={branch} value={branch}>
                    {branch}
                  </option>
                ))}
              </select>
            </div>

            <StudentTable
              students={filteredStudents}
              onViewQr={openStudentQr}
              onEdit={(s) => setEditingStudent({ ...s, fingerprint_id: s.fingerprint_id ?? "" })}
              onDelete={deleteStudent}
            />
          </section>
        )}

        {page === "Exams" && (
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Examination Management</h3>
                <p className="muted">Create, update, and manage examinations in MySQL</p>
              </div>
              <span className="badge">{exams.length} Exams</span>
            </div>

            <form className="form-grid" onSubmit={addExam}>
              <input
                placeholder="Exam Name"
                value={examForm.exam_name}
                onChange={(e) => setExamForm({ ...examForm, exam_name: e.target.value })}
                required
              />
              <input
                type="date"
                value={examForm.exam_date}
                onChange={(e) => setExamForm({ ...examForm, exam_date: e.target.value })}
                required
              />
              <input
                placeholder="Time (e.g. 10:00 AM)"
                value={examForm.exam_time}
                onChange={(e) => setExamForm({ ...examForm, exam_time: e.target.value })}
                required
              />
              <select
                value={examForm.status}
                onChange={(e) => setExamForm({ ...examForm, status: e.target.value })}
              >
                <option value="upcoming">Upcoming</option>
                <option value="Today">Today</option>
                <option value="completed">Completed</option>
              </select>
              <button className="primary-btn" type="submit">
                + Create Exam
              </button>
            </form>

            <div className="exam-list">
              {exams.map((exam) => (
                <div className="exam-card" key={exam.id}>
                  <div className="exam-icon">▤</div>
                  <div className="exam-info">
                    <strong>{exam.exam_name}</strong>
                    <p>
                      {exam.exam_date} · {exam.exam_time || "10:00 AM"}
                    </p>
                  </div>
                  <span className="badge upcoming">{exam.status}</span>
                  <div className="row-actions">
                    <button
                      className="small-btn"
                      type="button"
                      onClick={() => setEditingExam({ ...exam })}
                    >
                      Edit
                    </button>
                    <button
                      className="danger-btn"
                      type="button"
                      onClick={() => deleteExam(exam)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {page === "Rooms" && (
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Room Management</h3>
                <p className="muted">Add, edit, delete rooms and monitor seat occupancy</p>
              </div>
              <span className="badge">{rooms.length} Rooms</span>
            </div>

            <form className="form-grid" onSubmit={addRoom}>
              <input
                placeholder="Room Name (e.g. Room 104)"
                value={roomForm.room_name}
                onChange={(e) => setRoomForm({ ...roomForm, room_name: e.target.value })}
                required
              />
              <input
                type="number"
                min="1"
                max="500"
                placeholder="Capacity"
                value={roomForm.capacity}
                onChange={(e) => setRoomForm({ ...roomForm, capacity: e.target.value })}
                required
              />
              <button className="primary-btn" type="submit">
                + Add Room
              </button>
            </form>

            <div className="room-grid">
              {rooms.length > 0 ? (
                rooms.map((room) => {
                  const occupied = Number(room.occupied_seats || 0);
                  const pct = room.capacity
                    ? Math.min(100, Math.round((occupied / room.capacity) * 100))
                    : 0;

                  return (
                    <div className="room-card" key={room.id}>
                      <div className="room-card-header">
                        <div className="room-icon">▣</div>
                        <div className="row-actions">
                          <button
                            className="small-btn"
                            type="button"
                            onClick={() => setEditingRoom({ ...room })}
                          >
                            Edit
                          </button>
                          <button
                            className="danger-btn"
                            type="button"
                            onClick={() => deleteRoom(room)}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                      <h3>{room.room_name}</h3>
                      <p>
                        Capacity: <strong>{room.capacity} seats</strong>
                      </p>
                      <div className="room-progress">
                        <div style={{ width: `${pct}%` }} />
                      </div>
                      <small>
                        {occupied} seats occupied · {Math.max(0, room.capacity - occupied)} available
                      </small>
                    </div>
                  );
                })
              ) : (
                <p className="muted">No rooms found.</p>
              )}
            </div>
          </section>
        )}

        {page === "Seat Allocation" && (
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Automatic Seat Allocation</h3>
                <p className="muted">
                  Assigns seats within room capacity while separating consecutive roll numbers
                </p>
              </div>
              <div className="panel-controls">
                <select
                  className="exam-select"
                  value={selectedExamId}
                  onChange={(e) => setSelectedExamId(e.target.value)}
                >
                  {exams.length === 0 && <option value="">No exams available</option>}
                  {exams.map((exam) => (
                    <option key={exam.id} value={exam.id}>
                      {exam.exam_name} ({exam.exam_date})
                    </option>
                  ))}
                </select>
                <button className="primary-btn" onClick={generateAllocation}>
                  ⟳ Generate Allocation
                </button>
              </div>
            </div>

            <div className="room-selector">
              {rooms.map((room) => (
                <label className="room-chip" key={room.id}>
                  <input
                    type="checkbox"
                    checked={selectedRoomIds.includes(room.id)}
                    onChange={() => toggleRoomSelection(room.id)}
                  />
                  <span>
                    {room.room_name} ({room.capacity} seats)
                  </span>
                </label>
              ))}
            </div>

            <div className="allocation-summary">
              <div>
                <span>Registered Students</span>
                <strong>{students.length}</strong>
              </div>
              <div>
                <span>Selected Capacity</span>
                <strong>{selectedCapacity}</strong>
              </div>
              <div>
                <span>Seats Assigned</span>
                <strong>{allocation.length}</strong>
              </div>
            </div>

            {!allocation.length ? (
              <div className="empty">
                <div>⌖</div>
                <h3>No allocation generated</h3>
                <p>Select an exam, choose available rooms, and click Generate Allocation.</p>
              </div>
            ) : (
              <>
                <div className="allocation-actions">
                  <button className="secondary-btn" onClick={downloadAllocationCsv}>
                    Download CSV
                  </button>
                  <button className="secondary-btn" onClick={() => window.print()}>
                    Print Seating Chart
                  </button>
                </div>

                <div className="room-chart-grid">
                  {Object.entries(allocationsByRoom).map(([roomName, rows]) => (
                    <div className="room-chart-card" key={roomName}>
                      <h4>
                        <span>{roomName}</span>
                        <span className="badge">{rows.length} assigned</span>
                      </h4>
                      <StudentTable students={rows} showSeat />
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        )}

        {page === "Attendance" && (
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3>Examination Attendance & QR Scanner</h3>
                <p className="muted">
                  Verify identity, seat allocation, and prevent duplicate check-ins
                </p>
              </div>
              <div className="panel-controls">
                <select
                  className="exam-select"
                  value={selectedExamId}
                  onChange={(e) => setSelectedExamId(e.target.value)}
                >
                  {exams.length === 0 && <option value="">No exams available</option>}
                  {exams.map((exam) => (
                    <option key={exam.id} value={exam.id}>
                      {exam.exam_name} ({exam.exam_date})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={cameraActive ? "danger-btn" : "primary-btn"}
                  onClick={() => (cameraActive ? stopCamera() : setCameraActive(true))}
                >
                  {cameraActive ? "Stop Camera" : "Scan QR with Camera"}
                </button>
              </div>
            </div>

            <div className="attendance-stats">
              <div>
                <span>Total Allocated</span>
                <strong>{allocation.length}</strong>
              </div>
              <div>
                <span>Present</span>
                <strong className="green-text">{presentCount}</strong>
              </div>
              <div>
                <span>Absent</span>
                <strong className="red-text">{absentCount}</strong>
              </div>
            </div>

            {cameraActive && (
              <div className="scanner-box">
                <video ref={videoRef} className="scanner-video" muted playsInline />
                <canvas ref={canvasRef} style={{ display: "none" }} />
                <p className="muted">Point a student QR code at the camera to mark attendance.</p>
              </div>
            )}

            <form
              className="form-grid"
              onSubmit={(e) => {
                e.preventDefault();
                submitQrAttendance(qrInput);
              }}
            >
              <input
                placeholder="Scan or enter QR token / Roll No. (e.g. QR-ECE0039)"
                value={qrInput}
                onChange={(e) => setQrInput(e.target.value)}
              />
              <button className="primary-btn" type="submit">
                Verify & Check In
              </button>
            </form>

            {qrFeedback && (
              <div className={`qr-feedback ${qrFeedback.type}`}>{qrFeedback.message}</div>
            )}

            {allocation.length === 0 ? (
              <div className="empty">
                <h3>No seating allocation available</h3>
                <p>Generate seat allocation for this exam before marking attendance.</p>
                <button className="primary-btn" onClick={() => setPage("Seat Allocation")}>
                  Go to Allocation
                </button>
              </div>
            ) : (
              <div className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th>Roll No.</th>
                      <th>Name</th>
                      <th>Room</th>
                      <th>Seat</th>
                      <th>Method</th>
                      <th>Check-In Time</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allocation.map((s) => {
                      const attRecord = attendance.find(
                        (a) => a.student_id === s.student_id && a.status === "present"
                      );
                      const isPresent = Boolean(attRecord);
                      return (
                        <tr key={s.id || s.student_id}>
                          <td>{s.roll_no}</td>
                          <td>{(s.name || "").trim()}</td>
                          <td>{s.room_name}</td>
                          <td>{s.seat_number}</td>
                          <td>{attRecord ? attRecord.method : "-"}</td>
                          <td>{attRecord ? formatDateTime(attRecord.check_in_time) : "-"}</td>
                          <td>
                            {isPresent ? (
                              <span className="badge present">Present</span>
                            ) : (
                              <span className="badge absent">Absent</span>
                            )}
                          </td>
                          <td>
                            <button
                              className="small-btn"
                              disabled={isPresent}
                              onClick={() => markPresent(s)}
                            >
                              {isPresent ? "Marked" : "Mark Present"}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>

      {qrModal && (
        <div className="modal-backdrop" onClick={() => setQrModal(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3>{qrModal.student.name}</h3>
            <p className="muted">
              Roll No: {qrModal.student.roll_no} · {qrModal.student.class_name}
            </p>
            <img
              className="qr-image"
              src={qrModal.qrCodeDataUrl}
              alt={`QR code for ${qrModal.student.roll_no}`}
            />
            <div className="qr-token-pill">{qrModal.qr_token}</div>
            <div className="modal-actions">
              <a
                className="primary-btn"
                href={qrModal.qrCodeDataUrl}
                download={`${qrModal.student.roll_no}-qr.png`}
              >
                Download QR
              </a>
              <button className="secondary-btn" onClick={() => setQrModal(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {editingStudent && (
        <div className="modal-backdrop" onClick={() => setEditingStudent(null)}>
          <div className="modal-card form-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit Student</h3>
            <form className="modal-form" onSubmit={saveStudentEdit}>
              <label>
                Roll Number
                <input
                  value={editingStudent.roll_no}
                  onChange={(e) =>
                    setEditingStudent({ ...editingStudent, roll_no: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Student Name
                <input
                  value={editingStudent.name}
                  onChange={(e) =>
                    setEditingStudent({ ...editingStudent, name: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Branch / Class
                <input
                  value={editingStudent.class_name}
                  onChange={(e) =>
                    setEditingStudent({ ...editingStudent, class_name: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Fingerprint ID (optional)
                <input
                  type="number"
                  min="1"
                  value={editingStudent.fingerprint_id}
                  onChange={(e) =>
                    setEditingStudent({ ...editingStudent, fingerprint_id: e.target.value })
                  }
                />
              </label>
              <div className="modal-actions">
                <button className="primary-btn" type="submit">
                  Save Changes
                </button>
                <button
                  className="secondary-btn"
                  type="button"
                  onClick={() => setEditingStudent(null)}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editingExam && (
        <div className="modal-backdrop" onClick={() => setEditingExam(null)}>
          <div className="modal-card form-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit Examination</h3>
            <form className="modal-form" onSubmit={saveExamEdit}>
              <label>
                Exam Name
                <input
                  value={editingExam.exam_name}
                  onChange={(e) =>
                    setEditingExam({ ...editingExam, exam_name: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Exam Date
                <input
                  type="date"
                  value={editingExam.exam_date}
                  onChange={(e) =>
                    setEditingExam({ ...editingExam, exam_date: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Exam Time
                <input
                  value={editingExam.exam_time || ""}
                  onChange={(e) =>
                    setEditingExam({ ...editingExam, exam_time: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Status
                <select
                  value={editingExam.status}
                  onChange={(e) =>
                    setEditingExam({ ...editingExam, status: e.target.value })
                  }
                >
                  <option value="upcoming">Upcoming</option>
                  <option value="Today">Today</option>
                  <option value="completed">Completed</option>
                </select>
              </label>
              <div className="modal-actions">
                <button className="primary-btn" type="submit">
                  Save Changes
                </button>
                <button
                  className="secondary-btn"
                  type="button"
                  onClick={() => setEditingExam(null)}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editingRoom && (
        <div className="modal-backdrop" onClick={() => setEditingRoom(null)}>
          <div className="modal-card form-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit Room</h3>
            <form className="modal-form" onSubmit={saveRoomEdit}>
              <label>
                Room Name
                <input
                  value={editingRoom.room_name}
                  onChange={(e) =>
                    setEditingRoom({ ...editingRoom, room_name: e.target.value })
                  }
                  required
                />
              </label>
              <label>
                Capacity
                <input
                  type="number"
                  min="1"
                  max="500"
                  value={editingRoom.capacity}
                  onChange={(e) =>
                    setEditingRoom({ ...editingRoom, capacity: e.target.value })
                  }
                  required
                />
              </label>
              <div className="modal-actions">
                <button className="primary-btn" type="submit">
                  Save Changes
                </button>
                <button
                  className="secondary-btn"
                  type="button"
                  onClick={() => setEditingRoom(null)}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({ title, value, icon, color }) {
  return (
    <div className="stat-card">
      <div className={`stat-icon ${color}`}>{icon}</div>
      <div>
        <p>{title}</p>
        <h2>{value}</h2>
      </div>
    </div>
  );
}

function StudentTable({ students, showSeat = false, onViewQr, onEdit, onDelete }) {
  const hasActions = Boolean(onViewQr || onEdit || onDelete);
  return (
    <div className="table-wrapper">
      <table>
        <thead>
          <tr>
            <th>Roll No.</th>
            <th>Student Name</th>
            <th>Branch / Class</th>
            {showSeat && <th>Room</th>}
            {showSeat && <th>Seat</th>}
            {hasActions && <th>Actions</th>}
          </tr>
        </thead>

        <tbody>
          {students.map((s, i) => (
            <tr key={s.id || s.roll_no || i}>
              <td>{s.roll_no}</td>
              <td>{(s.name || "").trim()}</td>
              <td>{s.class_name || "-"}</td>
              {showSeat && <td>{s.room_name}</td>}
              {showSeat && <td>{s.seat_number}</td>}
              {hasActions && (
                <td>
                  <div className="row-actions">
                    {onViewQr && (
                      <button
                        className="small-btn"
                        type="button"
                        onClick={() => onViewQr(s.id)}
                      >
                        View QR
                      </button>
                    )}
                    {onEdit && (
                      <button
                        className="small-btn"
                        type="button"
                        onClick={() => onEdit(s)}
                      >
                        Edit
                      </button>
                    )}
                    {onDelete && (
                      <button
                        className="danger-btn"
                        type="button"
                        onClick={() => onDelete(s)}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
