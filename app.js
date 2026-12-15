const API_BASE = window.location.protocol === "file:"
  ? "http://127.0.0.1:5000/api"
  : "/api";

const STORAGE_KEY = "examflow_local_db_v2";
const TOKEN_KEY = "examflow_auth_token_v2";

const TAB_META = {
  dashboard: {
    title: "Dashboard",
    subtitle: "Overview of students, halls, seats and exam schedules",
  },
  students: {
    title: "Student Management",
    subtitle: "Add students manually or import a CSV file with ID, name and branch",
  },
  halls: {
    title: "Exam Halls",
    subtitle: "Maintain available rooms, rows, columns and seating capacity",
  },
  schedules: {
    title: "Exam Schedule",
    subtitle: "Create examinations with date, time, subject and branch",
  },
  allocate: {
    title: "Seat Allocation",
    subtitle: "Generate anti-cheating student-to-room and seat assignments",
  },
  seating: {
    title: "Seating Plan",
    subtitle: "View, search, print PDF and export arranged seating plans",
  },
  reports: {
    title: "Reports & Conflicts",
    subtitle: "Automatic conflict checking, activity notifications, backups and user roles",
  },
};

const PAGE_SIZE = 100;
const ROOMS_PER_PAGE = 6;

const state = {
  useBackend: false,
  backendLabel: "Live Backend",
  token: localStorage.getItem(TOKEN_KEY) || null,
  currentUser: null,
  activeTab: "dashboard",
  students: [],
  halls: [],
  schedules: [],
  allocations: [],
  allAllocations: [],
  conflicts: [],
  notifications: [],
  users: [],
  selectedScheduleId: null,
  selectedHallIds: new Set(),
  branchColorMap: {},
  studentsPage: 1,
  allocationsPage: 1,
  roomsPage: 1,
};

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = String(text ?? "");
  return div.innerHTML;
}

function getBranchClass(branch) {
  const key = String(branch || "").toUpperCase();
  if (!(key in state.branchColorMap)) {
    const idx = Object.keys(state.branchColorMap).length % 6;
    state.branchColorMap[key] = `branch-${idx}`;
  }
  return state.branchColorMap[key];
}

function getExamTypeBadge(examType) {
  const t = String(examType || "Theory").trim();
  const low = t.toLowerCase();
  const cls = low === "lab" ? "type-lab" : low === "viva" ? "type-viva" : low === "competitive" ? "type-competitive" : "type-theory";
  return `<span class="exam-type-pill ${cls}">${escapeHtml(t)}</span>`;
}

function filterStudentsByBranch(students, scheduleBranch) {
  if (!scheduleBranch) return [...students];
  const raw = String(scheduleBranch).trim();
  if (!raw || ["all", "all branches", "all branch"].includes(raw.toLowerCase())) {
    return [...students];
  }
  const allowed = new Set(raw.split(",").map((b) => b.trim().toUpperCase()).filter(Boolean));
  if (allowed.size === 0 || allowed.has("ALL") || allowed.has("ALL BRANCHES")) {
    return [...students];
  }
  return students.filter((s) => allowed.has(String(s.branch || "").trim().toUpperCase()));
}

function showAlert(message, type = "success") {
  const banner = document.getElementById("alert-banner");
  banner.textContent = message;
  banner.className = `alert alert-${type} no-print`;
  clearTimeout(showAlert._timer);
  showAlert._timer = setTimeout(() => {
    banner.classList.add("hidden");
  }, 5500);
}

function showAuthAlert(message, type = "error") {
  const banner = document.getElementById("auth-alert");
  banner.textContent = message;
  banner.className = `alert alert-${type}`;
}

function clearAuthAlert() {
  const banner = document.getElementById("auth-alert");
  banner.classList.add("hidden");
  banner.textContent = "";
}

/* =========================================================
   LOCAL STORAGE FALLBACK (when opened via file:// without server)
   ========================================================= */

function loadLocalStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        users: parsed.users || defaultLocalUsers(),
        sessions: parsed.sessions || {},
        students: parsed.students || [],
        halls: parsed.halls || [],
        schedules: parsed.schedules || [],
        allocations: parsed.allocations || [],
        notifications: parsed.notifications || [],
        nextId: parsed.nextId || 10,
      };
    }
  } catch (_) {}
  const initial = {
    users: defaultLocalUsers(),
    sessions: {},
    students: [],
    halls: [],
    schedules: [],
    allocations: [],
    notifications: [
      {
        id: 1,
        type: "info",
        title: "ExamFlow Browser Storage Ready",
        message: "Running in offline browser storage mode. Start the backend server for central multi-user storage.",
        actor: "System",
        created_at: new Date().toISOString(),
      },
    ],
    nextId: 10,
  };
  saveLocalStore(initial);
  return initial;
}

function defaultLocalUsers() {
  return [
    { id: 1, full_name: "Exam Administrator", email: "admin@examflow.edu", role: "admin", student_id: "", password: btoa("admin123") },
    { id: 2, full_name: "Exam Administrator", email: "admin@examhall.edu", role: "admin", student_id: "", password: btoa("admin123") },
    { id: 3, full_name: "Prof. Meera Nair", email: "staff@examflow.edu", role: "staff", student_id: "", password: btoa("staff123") },
    { id: 4, full_name: "Aarav Sharma", email: "student@examflow.edu", role: "student", student_id: "2026CSE001", password: btoa("student123") },
  ];
}

function saveLocalStore(store) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

function pushLocalNotification(store, type, title, message, actor) {
  store.notifications.unshift({
    id: store.nextId++,
    type,
    title,
    message,
    actor: actor || "System",
    created_at: new Date().toISOString(),
  });
  store.notifications = store.notifications.slice(0, 50);
}

function allocateSeatsLocal(students, halls, antiCheating, avoidDiagonal) {
  const usableHalls = halls
    .filter((h) => (h.status || "available") !== "maintenance")
    .sort((a, b) => String(a.room_number).localeCompare(String(b.room_number)));
  const totalCapacity = usableHalls.reduce((sum, h) => sum + Number(h.rows) * Number(h.columns), 0);

  if (students.length === 0) {
    return {
      allocations: [],
      unassigned: [],
      warnings: ["No eligible students found for this exam branch."],
      stats: { total_students: 0, total_capacity: totalCapacity, assigned: 0, unassigned: 0, adjacency_conflicts: 0, halls_used: 0 },
    };
  }
  if (usableHalls.length === 0) {
    return {
      allocations: [],
      unassigned: [...students],
      warnings: ["No available exam halls selected or configured."],
      stats: { total_students: students.length, total_capacity: 0, assigned: 0, unassigned: students.length, adjacency_conflicts: 0, halls_used: 0 },
    };
  }

  const groups = {};
  [...students]
    .sort((a, b) => `${a.branch}${a.id}`.localeCompare(`${b.branch}${b.id}`))
    .forEach((s) => {
      const key = s.branch.trim().toUpperCase();
      if (!groups[key]) groups[key] = [];
      groups[key].push(s);
    });

  const allocations = [];
  let conflicts = 0;
  const hallsUsed = new Set();

  for (const hall of usableHalls) {
    const rows = Number(hall.rows);
    const cols = Number(hall.columns);
    const grid = Array.from({ length: rows }, () => Array(cols).fill(null));
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const available = Object.keys(groups).filter((b) => groups[b].length > 0);
        if (available.length === 0) break;

        const forbidden = new Set();
        if (antiCheating) {
          if (c > 0 && grid[r][c - 1]) forbidden.add(grid[r][c - 1]);
          if (r > 0 && grid[r - 1][c]) forbidden.add(grid[r - 1][c]);
          if (avoidDiagonal && r > 0) {
            if (c > 0 && grid[r - 1][c - 1]) forbidden.add(grid[r - 1][c - 1]);
            if (c + 1 < cols && grid[r - 1][c + 1]) forbidden.add(grid[r - 1][c + 1]);
          }
        }

        const valid = available.filter((b) => !forbidden.has(b));
        const pool = valid.length > 0 ? valid : available;
        if (valid.length === 0 && antiCheating) conflicts++;

        const chosen = pool.reduce((best, b) => (groups[b].length > groups[best].length ? b : best), pool[0]);
        const student = groups[chosen].shift();
        grid[r][c] = chosen;
        hallsUsed.add(hall.room_number);

        allocations.push({
          student_id: student.id,
          student_name: student.name,
          branch: student.branch,
          hall_id: hall.id,
          room_number: hall.room_number,
          rows,
          columns: cols,
          row_num: r + 1,
          col_num: c + 1,
          seat_label: `R${r + 1}-C${c + 1}`,
        });
      }
    }
  }

  const unassigned = Object.values(groups).flat();
  const warnings = [];
  if (unassigned.length > 0) {
    warnings.push(`Insufficient capacity: ${unassigned.length} student(s) could not be seated.`);
  }
  if (conflicts > 0) {
    warnings.push(`${conflicts} seat(s) had unavoidable same-branch neighbors due to uneven branch sizes.`);
  }

  return {
    allocations,
    unassigned,
    warnings,
    stats: {
      total_students: students.length,
      total_capacity: totalCapacity,
      assigned: allocations.length,
      unassigned: unassigned.length,
      adjacency_conflicts: conflicts,
      halls_used: hallsUsed.size,
    },
  };
}

function analyzeConflictsLocal(store) {
  const conflicts = [];
  const availableHalls = store.halls.filter((h) => (h.status || "available") !== "maintenance");
  const totalCapacity = availableHalls.reduce((sum, h) => sum + Number(h.rows) * Number(h.columns), 0);

  for (const sc of store.schedules) {
    const eligible = filterStudentsByBranch(store.students, sc.branch);
    if (eligible.length > totalCapacity) {
      conflicts.push({
        severity: "error",
        category: "Capacity Deficit",
        title: `${sc.subject} (${sc.exam_date})`,
        detail: `${eligible.length} eligible students exceed total available hall capacity (${totalCapacity} seats).`,
      });
    }
    const allocs = store.allocations.filter((a) => Number(a.schedule_id) === Number(sc.id));
    if (eligible.length > 0 && allocs.length === 0) {
      conflicts.push({
        severity: "warning",
        category: "Pending Allocation",
        title: `${sc.subject} (${sc.exam_date})`,
        detail: `Seating plan has not been generated yet for ${eligible.length} eligible student(s).`,
      });
    }
  }

  const bySlot = {};
  for (const sc of store.schedules) {
    const slot = `${sc.exam_date} ${sc.exam_time}`.trim();
    if (!bySlot[slot]) bySlot[slot] = [];
    bySlot[slot].push(sc);
  }
  for (const [slot, list] of Object.entries(bySlot)) {
    if (list.length > 1) {
      const hallUsage = {};
      for (const sc of list) {
        const rooms = new Set(store.allocations.filter((a) => Number(a.schedule_id) === Number(sc.id)).map((a) => a.room_number));
        rooms.forEach((r) => {
          if (!hallUsage[r]) hallUsage[r] = [];
          hallUsage[r].push(sc.subject);
        });
      }
      for (const [room, subjects] of Object.entries(hallUsage)) {
        if (subjects.length > 1) {
          conflicts.push({
            severity: "error",
            category: "Hall Double-Booking",
            title: `${room} at ${slot}`,
            detail: `Hall ${room} is allocated simultaneously to: ${subjects.join(", ")}.`,
          });
        }
      }
    }
  }
  return conflicts;
}

/* =========================================================
   API CLIENT
   ========================================================= */

async function apiRequest(path, options = {}) {
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const data = await res.json();
  if (res.status === 401 && !path.startsWith("/auth/")) {
    handleUnauthorized();
    throw new Error(data.error || "Session expired. Please sign in again.");
  }
  if (!res.ok) {
    throw new Error(data.error || "Request failed");
  }
  return data;
}

async function detectBackend() {
  const badge = document.getElementById("mode-badge");
  const authBadge = document.getElementById("auth-mode-badge");
  try {
    const res = await fetch(`${API_BASE}/health`).then((r) => {
      if (!r.ok) throw new Error("offline");
      return r.json();
    });
    state.useBackend = true;
    state.backendLabel = res.backend === "python-sqlite" ? "Backend: Python + SQLite" : "Backend: Live Central DB";
    badge.textContent = state.backendLabel;
    badge.className = "badge badge-online";
    authBadge.textContent = state.backendLabel;
    authBadge.className = "badge badge-online";
  } catch (_) {
    state.useBackend = false;
    badge.textContent = "Demo Mode: Browser Storage";
    badge.className = "badge badge-local";
    authBadge.textContent = "Demo Mode: Browser Storage";
    authBadge.className = "badge badge-local";
  }
}

/* =========================================================
   AUTH & ROLE-BASED ACCESS CONTROL
   ========================================================= */

function showAuthScreen() {
  document.getElementById("auth-screen").classList.remove("hidden");
  document.getElementById("app-shell").classList.add("hidden");
}

function applyRolePermissions(user) {
  const isAdmin = user.role === "admin";
  const isStudent = user.role === "student";

  document.querySelectorAll(".admin-only").forEach((el) => {
    el.classList.toggle("hidden", !isAdmin);
  });
  document.querySelectorAll(".admin-only-panel").forEach((el) => {
    el.classList.toggle("hidden", !isAdmin);
  });
  document.querySelectorAll(".staff-admin-only").forEach((el) => {
    el.classList.toggle("hidden", isStudent);
  });
  document.getElementById("student-dashboard-card").classList.toggle("hidden", !isStudent);

  // Hide Admin/Staff management modules from Student role
  document.querySelector('.nav-item[data-tab="students"]').classList.toggle("hidden", isStudent);
  document.querySelector('.nav-item[data-tab="halls"]').classList.toggle("hidden", isStudent);
  document.querySelector('.nav-item[data-tab="allocate"]').classList.toggle("hidden", isStudent);
  document.querySelector('.nav-item[data-tab="reports"]').classList.toggle("hidden", isStudent);

  if (isStudent && ["students", "halls", "allocate", "reports"].includes(state.activeTab)) {
    switchTab("dashboard");
  }
}

function showDashboard(user) {
  state.currentUser = user;
  document.getElementById("auth-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");

  const initials = (user.full_name || "EF")
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join("");
  document.getElementById("user-avatar").textContent = initials || "EF";
  document.getElementById("user-name-label").textContent = user.full_name;
  document.getElementById("user-role-label").textContent = user.role.toUpperCase();

  applyRolePermissions(user);
}

function handleUnauthorized() {
  state.token = null;
  state.currentUser = null;
  localStorage.removeItem(TOKEN_KEY);
  showAuthScreen();
}

async function restoreSession() {
  if (!state.token) {
    showAuthScreen();
    return;
  }
  if (state.useBackend) {
    try {
      const res = await apiRequest("/auth/me");
      showDashboard(res.user);
      await refreshAllData();
    } catch (_) {
      handleUnauthorized();
    }
  } else {
    const store = loadLocalStore();
    const userId = store.sessions[state.token];
    const user = store.users.find((u) => u.id === userId);
    if (!user) {
      handleUnauthorized();
      return;
    }
    showDashboard({ id: user.id, full_name: user.full_name, email: user.email, role: user.role, student_id: user.student_id || "" });
    await refreshAllData();
  }
}

async function loginUser(email, password) {
  clearAuthAlert();
  if (state.useBackend) {
    const res = await apiRequest("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    state.token = res.token;
    localStorage.setItem(TOKEN_KEY, res.token);
    showDashboard(res.user);
    await refreshAllData();
    return;
  }
  if (role === "student" && !student_id.trim()) {
    throw new Error("Student Roll / ID is required for student accounts.");
  }
  const store = loadLocalStore();
  const norm = email.trim().toLowerCase();
  const user = store.users.find((u) => u.email.toLowerCase() === norm && u.password === btoa(password));
  if (!user) throw new Error("Invalid email or password.");
  const token = `local_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  store.sessions[token] = user.id;
  saveLocalStore(store);
  state.token = token;
  localStorage.setItem(TOKEN_KEY, token);
  showDashboard({ id: user.id, full_name: user.full_name, email: user.email, role: user.role, student_id: user.student_id || "" });
  await refreshAllData();
}

async function registerUser(full_name, email, role, student_id, password) {
  clearAuthAlert();
  if (state.useBackend) {
    const res = await apiRequest("/auth/register", {
      method: "POST",
      body: JSON.stringify({ full_name, email, role, student_id, password }),
    });
    state.token = res.token;
    localStorage.setItem(TOKEN_KEY, res.token);
    showDashboard(res.user);
    await refreshAllData();
    return;
  }
  if (role === "student" && !student_id.trim()) {
    throw new Error("Student Roll / ID is required for student accounts.");
  }
  const store = loadLocalStore();
  const norm = email.trim().toLowerCase();
  if (store.users.some((u) => u.email.toLowerCase() === norm)) {
    throw new Error("An account with this email already exists.");
  }
  const newUser = {
    id: store.nextId++,
    full_name: full_name.trim(),
    email: norm,
    role,
    student_id: student_id.trim(),
    password: btoa(password),
  };
  store.users.push(newUser);
  const token = `local_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  store.sessions[token] = newUser.id;
  pushLocalNotification(store, "info", "New User Registered", `${newUser.full_name} (${role}) joined ExamFlow.`, norm);
  saveLocalStore(store);
  state.token = token;
  localStorage.setItem(TOKEN_KEY, token);
  showDashboard({ id: newUser.id, full_name: newUser.full_name, email: newUser.email, role: newUser.role, student_id: newUser.student_id });
  await refreshAllData();
}

async function logoutUser() {
  if (state.useBackend && state.token) {
    try {
      await apiRequest("/auth/logout", { method: "POST", body: JSON.stringify({}) });
    } catch (_) {}
  } else if (state.token) {
    const store = loadLocalStore();
    delete store.sessions[state.token];
    saveLocalStore(store);
  }
  state.allocations = [];
  state.allAllocations = [];
  handleUnauthorized();
}

/* =========================================================
   DATA LOADING & RENDERING
   ========================================================= */

async function refreshAllData() {
  if (state.useBackend) {
    const requests = [
      apiRequest("/students"),
      apiRequest("/halls"),
      apiRequest("/schedules"),
      apiRequest("/allocations"),
      apiRequest("/conflicts"),
      apiRequest("/notifications"),
    ];
    if (state.currentUser?.role === "admin") {
      requests.push(apiRequest("/users"));
    }
    const results = await Promise.all(requests);
    state.students = results[0].students || [];
    state.halls = results[1].halls || [];
    state.schedules = results[2].schedules || [];
    state.allAllocations = results[3].allocations || [];
    state.conflicts = results[4].conflicts || [];
    state.notifications = results[5].notifications || [];
    state.users = results[6] ? results[6].users || [] : [];
  } else {
    const store = loadLocalStore();
    if (state.currentUser?.role === "student") {
      const mySid = (state.currentUser.student_id || "").trim().toLowerCase();
      state.students = mySid ? store.students.filter((s) => s.id.toLowerCase() === mySid) : [];
      state.allAllocations = mySid ? store.allocations.filter((a) => a.student_id.toLowerCase() === mySid) : [];
      const myHallIds = new Set(state.allAllocations.map((a) => Number(a.hall_id)));
      state.halls = store.halls.filter((h) => myHallIds.has(Number(h.id)));
      state.schedules = store.schedules;
      state.conflicts = [];
      state.notifications = [];
      state.users = [];
    } else {
      state.students = store.students;
      state.halls = store.halls;
      state.schedules = store.schedules;
      state.allAllocations = store.allocations;
      state.conflicts = analyzeConflictsLocal(store);
      state.notifications = store.notifications;
      state.users = store.users.map((u) => ({
        id: u.id,
        full_name: u.full_name,
        email: u.email,
        role: u.role,
        student_id: u.student_id || "",
      }));
    }
  }

  // Sync selectedHallIds with available halls if empty
  const availableHallIds = state.halls.filter((h) => (h.status || "available") !== "maintenance").map((h) => Number(h.id));
  if (state.selectedHallIds.size === 0 && availableHallIds.length > 0) {
    availableHallIds.forEach((id) => state.selectedHallIds.add(id));
  } else {
    // Keep only still-existing available halls
    state.selectedHallIds = new Set([...state.selectedHallIds].filter((id) => availableHallIds.includes(id)));
  }

  // Sync selectedScheduleId
  if (!state.selectedScheduleId || !state.schedules.some((s) => Number(s.id) === Number(state.selectedScheduleId))) {
    state.selectedScheduleId = state.schedules.length > 0 ? Number(state.schedules[0].id) : null;
  }
  state.allocations = state.selectedScheduleId
    ? state.allAllocations.filter((a) => Number(a.schedule_id) === Number(state.selectedScheduleId))
    : [];

  renderAll();
}

function renderDashboard() {
  if (state.currentUser?.role === "student") {
    const mySid = (state.currentUser.student_id || "").trim();
    const idLabel = document.getElementById("student-dash-identity");
    const container = document.getElementById("student-dash-seats");
    const myRec = state.students[0];
    idLabel.textContent = mySid
      ? `Logged in as ${state.currentUser.full_name} (${mySid}${myRec ? ` · ${myRec.branch}` : ""}) — showing only your seats`
      : "No Student ID linked to this account.";

    if (state.allAllocations.length === 0) {
      container.innerHTML = `<p class="muted">No seat has been assigned to Student ID <strong>${escapeHtml(mySid || "—")}</strong> yet. Check back once your exam hall is allocated.</p>`;
    } else {
      container.innerHTML = state.allAllocations
        .map((a) => {
          const sc = state.schedules.find((s) => Number(s.id) === Number(a.schedule_id));
          return `
            <div class="venue-rem-card">
              <div class="venue-rem-top">
                <strong>${escapeHtml(sc ? sc.subject : `Exam #${a.schedule_id}`)}</strong>
                ${getExamTypeBadge(sc?.exam_type || "Theory")}
              </div>
              <div class="muted" style="font-size:12px;">${sc ? `${escapeHtml(sc.exam_date)} · ${escapeHtml(sc.exam_time)}` : ""}</div>
              <div style="margin-top:8px;font-size:14px;">
                Hall: <strong>${escapeHtml(a.room_number)}</strong> &nbsp;·&nbsp; Seat: <strong>${escapeHtml(a.seat_label)}</strong>
              </div>
              <div style="margin-top:8px;">
                <button type="button" class="btn btn-secondary btn-sm" onclick="quickViewSeatingPlan(${Number(a.schedule_id)})">View Seat Map</button>
              </div>
            </div>`;
        })
        .join("");
    }
    return;
  }

  const availableHalls = state.halls.filter((h) => (h.status || "available") !== "maintenance");
  const totalCapacity = availableHalls.reduce((sum, h) => sum + Number(h.total_capacity), 0);
  const branches = [...new Set(state.students.map((s) => s.branch))];
  const generatedPlanCount = new Set(state.allAllocations.map((a) => a.schedule_id)).size;

  // Populate Dashboard schedule selector for Remaining Seats calculation
  const dashSelect = document.getElementById("dashboard-schedule-select");
  if (state.schedules.length === 0) {
    dashSelect.innerHTML = `<option value="">All Venues (No schedules yet)</option>`;
  } else {
    dashSelect.innerHTML = state.schedules
      .map((sc) => `<option value="${Number(sc.id)}">[${escapeHtml(sc.exam_type || "Theory")}] ${escapeHtml(sc.subject)} (${escapeHtml(sc.exam_date)})</option>`)
      .join("");
    if (state.selectedScheduleId) {
      dashSelect.value = String(state.selectedScheduleId);
    }
  }

  const activeDashScheduleId = Number(dashSelect.value || state.selectedScheduleId || 0);
  const activeScheduleAllocs = activeDashScheduleId
    ? state.allAllocations.filter((a) => Number(a.schedule_id) === activeDashScheduleId)
    : [];
  const seatedCount = activeScheduleAllocs.length;
  const remainingSeats = Math.max(0, totalCapacity - seatedCount);

  const theoryCount = state.schedules.filter((s) => (s.exam_type || "Theory") === "Theory").length;
  const labCount = state.schedules.filter((s) => s.exam_type === "Lab").length;
  const vivaCount = state.schedules.filter((s) => s.exam_type === "Viva").length;
  const compCount = state.schedules.filter((s) => s.exam_type === "Competitive").length;

  document.getElementById("stat-students").textContent = state.students.length;
  document.getElementById("stat-branches-meta").textContent = `${branches.length} branch(es) / streams`;
  document.getElementById("stat-halls").textContent = state.halls.length;
  document.getElementById("stat-halls-meta").textContent = `${availableHalls.length} available · ${state.halls.length - availableHalls.length} maintenance`;
  document.getElementById("stat-capacity").textContent = totalCapacity;
  document.getElementById("stat-capacity-meta").textContent = state.students.length > totalCapacity && state.students.length > 0
    ? `Need ${state.students.length - totalCapacity} more seats`
    : "Capacity ready for seating";
  document.getElementById("stat-remaining").textContent = remainingSeats;
  document.getElementById("stat-remaining-meta").textContent = `${seatedCount} allocated · ${remainingSeats} free`;
  document.getElementById("stat-schedules").textContent = state.schedules.length;
  document.getElementById("stat-plans-meta").textContent = `Theory:${theoryCount} · Lab:${labCount} · Viva:${vivaCount} · Comp:${compCount}`;

  // Remaining Seats Summary Bar & Venue Grid
  const summaryBar = document.getElementById("dashboard-remaining-summary");
  const venueGrid = document.getElementById("dashboard-venue-remaining");
  const occPct = totalCapacity > 0 ? Math.min(100, Math.round((seatedCount / totalCapacity) * 100)) : 0;
  const activeSc = state.schedules.find((s) => Number(s.id) === activeDashScheduleId);
  const activeTitle = activeSc
    ? `[${escapeHtml(activeSc.exam_type || "Theory")}] ${escapeHtml(activeSc.subject)}`
    : "All Available Venues";

  summaryBar.innerHTML = `
    <div class="bar-item-top">
      <span><strong>${activeTitle}</strong></span>
      <span><strong>${remainingSeats}</strong> remaining of <strong>${totalCapacity}</strong> total seats (${seatedCount} occupied · ${occPct}%)</span>
    </div>
    <div class="bar-track"><div class="bar-fill" style="width:${occPct}%"></div></div>
  `;

  if (state.halls.length === 0) {
    venueGrid.innerHTML = `<p class="muted">No exam halls, labs, or viva rooms configured yet.</p>`;
  } else {
    venueGrid.innerHTML = state.halls
      .map((h) => {
        const isMaint = (h.status || "available") === "maintenance";
        const cap = Number(h.total_capacity);
        const occ = activeScheduleAllocs.filter((a) => Number(a.hall_id) === Number(h.id) || a.room_number === h.room_number).length;
        const rem = isMaint ? 0 : Math.max(0, cap - occ);
        const pct = cap > 0 ? Math.min(100, Math.round((occ / cap) * 100)) : 0;
        return `
          <div class="venue-rem-card">
            <div class="venue-rem-top">
              <strong>${escapeHtml(h.room_number)}</strong>
              <span class="badge ${isMaint ? "badge-local" : rem > 0 ? "badge-online" : "badge-neutral"}">
                ${isMaint ? "Maintenance" : `${rem} free`}
              </span>
            </div>
            <div class="muted" style="font-size:11px;margin-bottom:6px;">${escapeHtml(h.room_type || "Exam Hall")} · ${Number(h.rows)}×${Number(h.columns)}</div>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
            <div class="venue-rem-nums">
              <span>Occupied: <strong>${occ}</strong></span>
              <span>Remaining: <strong>${rem}</strong> / ${cap}</span>
            </div>
          </div>`;
      })
      .join("");
  }

  // 4-step workflow status (Slide 6)
  const stepStates = [
    { done: state.students.length > 0, label: state.students.length > 0 ? `${state.students.length} students` : "Pending" },
    { done: availableHalls.length > 0, label: availableHalls.length > 0 ? `${availableHalls.length} halls (${totalCapacity} seats)` : "Pending" },
    { done: state.schedules.length > 0, label: state.schedules.length > 0 ? `${state.schedules.length} schedule(s)` : "Pending" },
    { done: state.allAllocations.length > 0, label: state.allAllocations.length > 0 ? `${generatedPlanCount} plan(s) ready` : "Pending" },
  ];
  stepStates.forEach((st, idx) => {
    const el = document.getElementById(`wf-step-${idx + 1}`);
    const statusEl = document.getElementById(`wf-status-${idx + 1}`);
    el.classList.toggle("completed", st.done);
    statusEl.textContent = st.label;
  });

  // Branch Distribution Bars
  const branchContainer = document.getElementById("dashboard-branch-bars");
  if (state.students.length === 0) {
    branchContainer.innerHTML = `<p class="muted">No student records yet. Import a CSV or load the 100-student demo.</p>`;
  } else {
    const counts = {};
    state.students.forEach((s) => {
      counts[s.branch] = (counts[s.branch] || 0) + 1;
    });
    branchContainer.innerHTML = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([branch, count]) => {
        const pct = Math.round((count / state.students.length) * 100);
        return `
          <div>
            <div class="bar-item-top">
              <span><span class="branch-pill ${getBranchClass(branch)}">${escapeHtml(branch)}</span></span>
              <span>${count} students (${pct}%)</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          </div>`;
      })
      .join("");
  }

  // Recent notifications
  const notifContainer = document.getElementById("dashboard-notifications");
  if (state.notifications.length === 0) {
    notifContainer.innerHTML = `<p class="muted">No notifications yet.</p>`;
  } else {
    notifContainer.innerHTML = state.notifications.slice(0, 5).map(renderNotificationItem).join("");
  }
}

function renderNotificationItem(n) {
  const timeStr = n.created_at ? new Date(n.created_at).toLocaleString() : "";
  return `
    <div class="notif-item">
      <div style="display:flex;justify-content:space-between;gap:8px;">
        <strong>${escapeHtml(n.title)}</strong>
        <span class="muted" style="font-size:11px;">${escapeHtml(n.actor || "System")}</span>
      </div>
      <div>${escapeHtml(n.message)}</div>
      <div class="muted" style="font-size:11px;margin-top:3px;">${escapeHtml(timeStr)}</div>
    </div>`;
}

function renderPagination(container, totalItems, currentPage, pageSize, onPageChange) {
  if (!container) return;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  if (totalItems <= pageSize) {
    container.innerHTML = "";
    return;
  }
  const start = (currentPage - 1) * pageSize + 1;
  const end = Math.min(totalItems, currentPage * pageSize);
  container.innerHTML = `
    <span class="muted">Showing ${start}–${end} of ${totalItems}</span>
    <div class="inline-actions">
      <button type="button" class="btn btn-secondary btn-sm" data-pg="${currentPage - 1}" ${currentPage <= 1 ? "disabled" : ""}>← Prev</button>
      <span class="muted">Page ${currentPage} of ${totalPages}</span>
      <button type="button" class="btn btn-secondary btn-sm" data-pg="${currentPage + 1}" ${currentPage >= totalPages ? "disabled" : ""}>Next →</button>
    </div>
  `;
  container.querySelectorAll("button[data-pg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = Number(btn.dataset.pg);
      if (next >= 1 && next <= totalPages) onPageChange(next);
    });
  });
}

function renderStudents() {
  const filterSelect = document.getElementById("student-branch-filter");
  const prevFilter = filterSelect.value;
  const branches = [...new Set(state.students.map((s) => s.branch))].sort();
  filterSelect.innerHTML = `<option value="">All Branches</option>` + branches.map((b) => `<option value="${escapeHtml(b)}">${escapeHtml(b)}</option>`).join("");
  if (branches.includes(prevFilter)) filterSelect.value = prevFilter;

  const query = document.getElementById("student-search").value.trim().toLowerCase();
  const branchFilter = filterSelect.value;

  const filtered = state.students.filter((s) => {
    if (branchFilter && s.branch !== branchFilter) return false;
    if (!query) return true;
    return (
      s.id.toLowerCase().includes(query) ||
      s.name.toLowerCase().includes(query) ||
      s.branch.toLowerCase().includes(query)
    );
  });

  document.getElementById("student-count-label").textContent = state.students.length;
  const tbody = document.getElementById("students-tbody");
  const pagEl = document.getElementById("students-pagination");
  const isAdmin = state.currentUser?.role === "admin";

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" class="muted">No students found. Upload a CSV or click "Load 100-Student Demo".</td></tr>`;
    renderPagination(pagEl, 0, 1, PAGE_SIZE, () => {});
    return;
  }

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.studentsPage > totalPages) state.studentsPage = totalPages;
  const startIdx = (state.studentsPage - 1) * PAGE_SIZE;
  const pageRows = filtered.slice(startIdx, startIdx + PAGE_SIZE);

  tbody.innerHTML = pageRows
    .map(
      (s) => `
      <tr>
        <td><strong>${escapeHtml(s.id)}</strong></td>
        <td>${escapeHtml(s.name)}</td>
        <td><span class="branch-pill ${getBranchClass(s.branch)}">${escapeHtml(s.branch)}</span></td>
        <td class="${isAdmin ? "" : "hidden"}">
          <div class="inline-actions">
            <button type="button" class="btn btn-secondary btn-sm" onclick="editStudent('${escapeHtml(s.id)}')">Edit</button>
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteStudent('${escapeHtml(s.id)}')">Remove</button>
          </div>
        </td>
      </tr>`
    )
    .join("");

  renderPagination(pagEl, filtered.length, state.studentsPage, PAGE_SIZE, (p) => {
    state.studentsPage = p;
    renderStudents();
  });
}

function renderHalls() {
  const grid = document.getElementById("halls-grid");
  const totalSeats = state.halls.filter((h) => (h.status || "available") !== "maintenance").reduce((sum, h) => sum + Number(h.total_capacity), 0);
  document.getElementById("halls-total-badge").textContent = `${totalSeats} Available Seats`;

  if (state.halls.length === 0) {
    grid.innerHTML = `<p class="muted">No exam halls configured yet. Add a room on the left.</p>`;
    return;
  }

  const isAdmin = state.currentUser?.role === "admin";
  grid.innerHTML = state.halls
    .map((h) => {
      const isMaint = (h.status || "available") === "maintenance";
      const previewCols = Math.min(Number(h.columns), 8);
      const previewRows = Math.min(Number(h.rows), 6);
      const dots = Array.from({ length: previewRows * previewCols }, () => `<div class="mini-dot"></div>`).join("");

      return `
        <div class="hall-card ${isMaint ? "maintenance" : ""}">
          <div class="hall-card-top">
            <strong>${escapeHtml(h.room_number)}</strong>
            <span class="badge ${isMaint ? "badge-local" : "badge-online"}">${isMaint ? "Maintenance" : "Available"}</span>
          </div>
          <div style="margin-bottom:4px;"><span class="badge badge-neutral">${escapeHtml(h.room_type || "Exam Hall")}</span></div>
          <div class="muted">${Number(h.rows)} Rows × ${Number(h.columns)} Columns · <strong>${Number(h.total_capacity)} Seats</strong></div>
          <div class="mini-matrix" style="grid-template-columns: repeat(${previewCols}, 1fr);">${dots}</div>
          ${isAdmin ? `
            <div class="inline-actions">
              <button type="button" class="btn btn-secondary btn-sm" onclick="editHall(${Number(h.id)})">Edit</button>
              <button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteHall(${Number(h.id)})">Delete</button>
            </div>` : ""}
        </div>`;
    })
    .join("");
}

function renderSchedules() {
  const tbody = document.getElementById("schedules-tbody");
  const allocSelect = document.getElementById("allocate-schedule-select");
  const seatingSelect = document.getElementById("seating-schedule-select");
  const typeFilter = document.getElementById("schedule-type-filter")?.value || "";

  if (state.schedules.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No exam schedules yet. Create one using the form.</td></tr>`;
    allocSelect.innerHTML = `<option value="">-- Create an exam schedule first --</option>`;
    seatingSelect.innerHTML = `<option value="">-- No exam schedules --</option>`;
    renderAllocationWorkbench();
    return;
  }

  const visibleSchedules = typeFilter
    ? state.schedules.filter((sc) => (sc.exam_type || "Theory") === typeFilter)
    : state.schedules;

  const isAdmin = state.currentUser?.role === "admin";
  const isStudent = state.currentUser?.role === "student";
  if (visibleSchedules.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">No ${escapeHtml(typeFilter)} schedules found.</td></tr>`;
  } else {
    tbody.innerHTML = visibleSchedules
      .map((sc) => {
        const eligibleCount = filterStudentsByBranch(state.students, sc.branch).length;
        const seatedCount = state.allAllocations.filter((a) => Number(a.schedule_id) === Number(sc.id)).length;
        const statusBadge = seatedCount > 0
          ? `<span class="badge badge-online">${seatedCount} Seated</span>`
          : `<span class="badge badge-neutral">Pending</span>`;

        return `
          <tr>
            <td>${escapeHtml(sc.exam_date)}</td>
            <td>${escapeHtml(sc.exam_time)}</td>
            <td><strong>${escapeHtml(sc.subject)}</strong></td>
            <td>${getExamTypeBadge(sc.exam_type || "Theory")}</td>
            <td><span class="branch-pill branch-0">${escapeHtml(sc.branch || "All Branches")}</span></td>
            <td>${eligibleCount}</td>
            <td>${statusBadge}</td>
            <td>
              <div class="inline-actions">
                ${isStudent
                  ? `<button type="button" class="btn btn-primary btn-sm" onclick="quickViewSeatingPlan(${Number(sc.id)})">View Seat</button>`
                  : `<button type="button" class="btn btn-primary btn-sm" onclick="quickAllocateSchedule(${Number(sc.id)})">Allocate</button>`}
                ${isAdmin ? `
                  <button type="button" class="btn btn-secondary btn-sm" onclick="editSchedule(${Number(sc.id)})">Edit</button>
                  <button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteSchedule(${Number(sc.id)})">Delete</button>
                ` : ""}
              </div>
            </td>
          </tr>`;
      })
      .join("");
  }

  const optionsHtml = state.schedules
    .map((sc) => `<option value="${Number(sc.id)}">[${escapeHtml(sc.exam_type || "Theory")}] ${escapeHtml(sc.exam_date)} · ${escapeHtml(sc.exam_time)} — ${escapeHtml(sc.subject)} (${escapeHtml(sc.branch || "All Branches")})</option>`)
    .join("");

  allocSelect.innerHTML = optionsHtml;
  seatingSelect.innerHTML = optionsHtml;
  if (state.selectedScheduleId) {
    allocSelect.value = String(state.selectedScheduleId);
    seatingSelect.value = String(state.selectedScheduleId);
  }

  renderAllocationWorkbench();
}

function renderAllocationWorkbench() {
  const scId = Number(document.getElementById("allocate-schedule-select").value || state.selectedScheduleId);
  const sc = state.schedules.find((s) => Number(s.id) === scId);
  const metaEl = document.getElementById("allocate-exam-meta");
  const checkEl = document.getElementById("pre-allocation-check");
  const checklistEl = document.getElementById("allocate-halls-checklist");
  const capPill = document.getElementById("selected-capacity-pill");

  if (state.halls.length === 0) {
    checklistEl.innerHTML = `<p class="muted">No halls configured. Go to Exam Halls to add rooms.</p>`;
  } else {
    checklistEl.innerHTML = state.halls
      .map((h) => {
        const isMaint = (h.status || "available") === "maintenance";
        const checked = !isMaint && state.selectedHallIds.has(Number(h.id));
        return `
          <label class="hall-check-item ${isMaint ? "disabled" : ""}">
            <input type="checkbox" class="hall-select-cb" value="${Number(h.id)}" ${checked ? "checked" : ""} ${isMaint ? "disabled" : ""} />
            <div>
              <div><strong>${escapeHtml(h.room_number)}</strong> <span class="muted" style="font-size:11px;">(${escapeHtml(h.room_type || "Exam Hall")})</span></div>
              <div class="muted">${Number(h.rows)}×${Number(h.columns)} = ${Number(h.total_capacity)} seats ${isMaint ? "(Maintenance)" : ""}</div>
            </div>
          </label>`;
      })
      .join("");

    checklistEl.querySelectorAll(".hall-select-cb").forEach((cb) => {
      cb.addEventListener("change", () => {
        const id = Number(cb.value);
        if (cb.checked) state.selectedHallIds.add(id);
        else state.selectedHallIds.delete(id);
        updatePreAllocationCheck();
      });
    });
  }

  if (!sc) {
    metaEl.textContent = "Select an exam schedule to see eligible students and capacity requirements.";
    checkEl.classList.add("hidden");
    capPill.textContent = "0 Seats Selected";
    return;
  }

  const eligible = filterStudentsByBranch(state.students, sc.branch);
  const branches = [...new Set(eligible.map((s) => s.branch))];
  metaEl.innerHTML = `
    ${getExamTypeBadge(sc.exam_type || "Theory")} <strong>${escapeHtml(sc.subject)}</strong> (${escapeHtml(sc.branch || "All Branches")})<br/>
    Date &amp; Time: <strong>${escapeHtml(sc.exam_date)} · ${escapeHtml(sc.exam_time)}</strong><br/>
    Eligible Students: <strong>${eligible.length}</strong> across ${branches.length} branch(es)
  `;

  updatePreAllocationCheck();
}

function updatePreAllocationCheck() {
  const scId = Number(document.getElementById("allocate-schedule-select").value || state.selectedScheduleId);
  const sc = state.schedules.find((s) => Number(s.id) === scId);
  const checkEl = document.getElementById("pre-allocation-check");
  const capPill = document.getElementById("selected-capacity-pill");

  const selectedHalls = state.halls.filter(
    (h) => (h.status || "available") !== "maintenance" && state.selectedHallIds.has(Number(h.id))
  );
  const selectedCap = selectedHalls.reduce((sum, h) => sum + Number(h.total_capacity), 0);
  capPill.textContent = `${selectedCap} Seats Selected`;

  if (!sc) {
    checkEl.classList.add("hidden");
    return;
  }

  const eligible = filterStudentsByBranch(state.students, sc.branch);
  checkEl.classList.remove("hidden");

  if (eligible.length === 0) {
    checkEl.className = "info-box warning";
    checkEl.textContent = "Pre-Check Warning: 0 eligible students match this schedule's branch.";
  } else if (selectedCap < eligible.length) {
    checkEl.className = "info-box warning";
    checkEl.textContent = `Capacity Warning: ${eligible.length} students require seats, but only ${selectedCap} seats are selected (short by ${eligible.length - selectedCap}).`;
  } else {
    checkEl.className = "info-box success";
    checkEl.textContent = `Pre-Check Passed: ${selectedCap} seats ready for ${eligible.length} eligible students across ${selectedHalls.length} hall(s).`;
  }
}

function renderSeatingPlan() {
  const gridsContainer = document.getElementById("seating-grids-container");
  const roomsPagEl = document.getElementById("seating-rooms-pagination");
  const masterCard = document.getElementById("master-table-card");
  const doorCard = document.getElementById("door-notice-card");
  const printHeader = document.getElementById("seating-print-header");
  const emptyState = document.getElementById("seating-empty-state");
  const emptyDesc = document.getElementById("seating-empty-desc");
  const exportBtn = document.getElementById("btn-export-csv");
  const printBtn = document.getElementById("btn-print-pdf");
  const studentBanner = document.getElementById("student-own-seat-banner");

  const sc = state.schedules.find((s) => Number(s.id) === Number(state.selectedScheduleId));
  const isStudent = state.currentUser?.role === "student";
  const ownStudentId = isStudent ? (state.currentUser.student_id || "").trim() : "";

  if (isStudent) {
    // STRICT STUDENT PRIVACY VIEW: show ONLY this student's own seat and hall
    masterCard.classList.add("hidden");
    doorCard.classList.add("hidden");
    roomsPagEl.classList.add("hidden");
    exportBtn.disabled = true;

    const mine = ownStudentId
      ? state.allocations.find((a) => a.student_id.toLowerCase() === ownStudentId.toLowerCase())
      : null;

    if (!mine) {
      gridsContainer.innerHTML = "";
      printHeader.classList.add("hidden");
      studentBanner.classList.add("hidden");
      emptyState.classList.remove("hidden");
      emptyDesc.textContent = ownStudentId
        ? `No seat has been assigned yet to Student ID ${ownStudentId} for this exam.`
        : "Your account does not have a Student Roll / ID linked.";
      printBtn.disabled = true;
      return;
    }

    emptyState.classList.add("hidden");
    printBtn.disabled = false;
    printHeader.classList.remove("hidden");
    studentBanner.classList.remove("hidden");
    studentBanner.innerHTML = `Your Assigned Seat: <strong>${escapeHtml(mine.room_number)}</strong> · Seat <strong>${escapeHtml(mine.seat_label)}</strong> (${escapeHtml(mine.student_id)} — ${escapeHtml(mine.student_name)})`;

    if (sc) {
      document.getElementById("print-exam-subject").innerHTML = `${escapeHtml(sc.subject)} ${getExamTypeBadge(sc.exam_type || "Theory")}`;
      document.getElementById("print-exam-details").textContent = `${sc.exam_date} · ${sc.exam_time} · Branch: ${sc.branch || "All Branches"}`;
    }
    const hallMeta = state.halls.find((h) => h.room_number === mine.room_number) || { rows: mine.rows || 4, columns: mine.columns || 5, room_type: "Exam Hall" };
    document.getElementById("print-exam-stats").innerHTML = `
      <span class="badge badge-online">Hall: ${escapeHtml(mine.room_number)}</span>
      <span class="badge badge-neutral">Seat: ${escapeHtml(mine.seat_label)}</span>
    `;

    const rows = Number(hallMeta.rows || mine.rows || 4);
    const cols = Number(hallMeta.columns || mine.columns || 5);
    const cells = [];
    for (let r = 1; r <= rows; r++) {
      for (let c = 1; c <= cols; c++) {
        if (r === Number(mine.row_num) && c === Number(mine.col_num)) {
          cells.push(`
            <div class="seat-box highlight">
              <div class="seat-top">
                <span class="seat-label">${escapeHtml(mine.seat_label)}</span>
                <span class="branch-pill ${getBranchClass(mine.branch)}">${escapeHtml(mine.branch)}</span>
              </div>
              <div class="seat-id">${escapeHtml(mine.student_id)}</div>
              <div class="seat-name" title="${escapeHtml(mine.student_name)}">${escapeHtml(mine.student_name)}</div>
            </div>`);
        } else {
          cells.push(`<div class="seat-box empty">R${r}-C${c}<br/>Other Seat</div>`);
        }
      }
    }

    gridsContainer.innerHTML = `
      <div class="room-grid-card">
        <div class="room-grid-header">
          <h3>Your Assigned Hall: ${escapeHtml(mine.room_number)} (${escapeHtml(hallMeta.room_type || "Exam Hall")})</h3>
          <span class="badge badge-online">Your Seat: ${escapeHtml(mine.seat_label)} (Row ${Number(mine.row_num)}, Col ${Number(mine.col_num)})</span>
        </div>
        <div class="invigilator-desk">Front / Invigilator Desk</div>
        <div class="seat-grid" style="grid-template-columns: repeat(${cols}, minmax(108px, 1fr));">
          ${cells.join("")}
        </div>
      </div>`;
    return;
  }

  // ADMIN / STAFF VIEW
  studentBanner.classList.add("hidden");
  emptyDesc.innerHTML = `Go to <strong>Seat Allocation</strong> to generate room and seat assignments for an exam schedule.`;

  if (state.allocations.length === 0) {
    gridsContainer.innerHTML = "";
    roomsPagEl.classList.add("hidden");
    masterCard.classList.add("hidden");
    doorCard.classList.add("hidden");
    printHeader.classList.add("hidden");
    emptyState.classList.remove("hidden");
    exportBtn.disabled = true;
    printBtn.disabled = true;
    return;
  }

  emptyState.classList.add("hidden");
  exportBtn.disabled = false;
  printBtn.disabled = false;
  masterCard.classList.remove("hidden");
  doorCard.classList.remove("hidden");
  printHeader.classList.remove("hidden");

  if (sc) {
    document.getElementById("print-exam-subject").innerHTML = `${escapeHtml(sc.subject)} ${getExamTypeBadge(sc.exam_type || "Theory")}`;
    document.getElementById("print-exam-details").textContent = `${sc.exam_date} · ${sc.exam_time} · Branch: ${sc.branch || "All Branches"}`;
  }

  const byHall = {};
  state.allocations.forEach((a) => {
    if (!byHall[a.room_number]) {
      const hallMeta = state.halls.find((h) => h.room_number === a.room_number) || { rows: a.rows || 4, columns: a.columns || 5 };
      byHall[a.room_number] = { rows: Number(hallMeta.rows), columns: Number(hallMeta.columns), seats: {}, list: [] };
    }
    byHall[a.room_number].seats[`${a.row_num}-${a.col_num}`] = a;
    byHall[a.room_number].list.push(a);
  });

  const availableCap = state.halls
    .filter((h) => (h.status || "available") !== "maintenance")
    .reduce((sum, h) => sum + Number(h.total_capacity), 0);
  const remainingAll = Math.max(0, availableCap - state.allocations.length);

  document.getElementById("print-exam-stats").innerHTML = `
    <span class="badge badge-online">${state.allocations.length} Seated</span>
    <span class="badge badge-neutral">${Object.keys(byHall).length} Venues Used</span>
    <span class="badge badge-local">${remainingAll} Remaining Seats</span>
  `;

  // Door Notice Summary
  document.getElementById("door-notice-grid").innerHTML = Object.entries(byHall)
    .map(([room, info]) => {
      const hallMeta = state.halls.find((h) => h.room_number === room);
      const roomType = hallMeta?.room_type || "Exam Hall";
      const branches = [...new Set(info.list.map((x) => x.branch))].join(", ");
      const ids = info.list.map((x) => x.student_id).sort();
      const range = ids.length > 0 ? `${ids[0]} → ${ids[ids.length - 1]}` : "—";
      const remInRoom = Math.max(0, info.rows * info.columns - info.list.length);
      return `
        <div class="door-card">
          <strong>${escapeHtml(room)}</strong> <span class="muted" style="font-size:11px;">(${escapeHtml(roomType)})</span>
          <div class="muted">${info.list.length} / ${info.rows * info.columns} occupied · <strong>${remInRoom} free</strong></div>
          <div style="font-size:12px;margin-top:4px;">Branches: <strong>${escapeHtml(branches)}</strong></div>
          <div class="muted" style="font-size:11px;margin-top:2px;">IDs: ${escapeHtml(range)}</div>
        </div>`;
    })
    .join("");

  // Visual Room Grids (filtered when searching, paginated at ROOMS_PER_PAGE for 10,000+ student scalability)
  const queryRaw = document.getElementById("allocation-search").value.trim().toLowerCase();
  const hallEntries = Object.entries(byHall).filter(([roomNumber, info]) => {
    if (!queryRaw) return true;
    if (roomNumber.toLowerCase().includes(queryRaw)) return true;
    return info.list.some(
      (s) =>
        s.student_id.toLowerCase().includes(queryRaw) ||
        s.student_name.toLowerCase().includes(queryRaw) ||
        s.branch.toLowerCase().includes(queryRaw)
    );
  });

  const totalRoomPages = Math.max(1, Math.ceil(hallEntries.length / ROOMS_PER_PAGE));
  if (state.roomsPage > totalRoomPages) state.roomsPage = totalRoomPages;
  const rStart = (state.roomsPage - 1) * ROOMS_PER_PAGE;
  const visibleHalls = hallEntries.slice(rStart, rStart + ROOMS_PER_PAGE);

  if (hallEntries.length > ROOMS_PER_PAGE) {
    roomsPagEl.classList.remove("hidden");
    roomsPagEl.innerHTML = `<div class="inline-actions" style="justify-content:space-between;width:100%;"></div>`;
    renderPagination(roomsPagEl.firstElementChild, hallEntries.length, state.roomsPage, ROOMS_PER_PAGE, (p) => {
      state.roomsPage = p;
      renderSeatingPlan();
    });
  } else {
    roomsPagEl.classList.add("hidden");
    roomsPagEl.innerHTML = "";
  }

  gridsContainer.innerHTML = visibleHalls
    .map(([roomNumber, info]) => {
      const cells = [];
      for (let r = 1; r <= info.rows; r++) {
        for (let c = 1; c <= info.columns; c++) {
          const seat = info.seats[`${r}-${c}`];
          if (seat) {
            const isMatch =
              queryRaw &&
              (seat.student_id.toLowerCase().includes(queryRaw) ||
                seat.student_name.toLowerCase().includes(queryRaw) ||
                seat.branch.toLowerCase().includes(queryRaw) ||
                seat.room_number.toLowerCase().includes(queryRaw));
            cells.push(`
              <div class="seat-box ${isMatch ? "highlight" : ""}">
                <div class="seat-top">
                  <span class="seat-label">${escapeHtml(seat.seat_label)}</span>
                  <span class="branch-pill ${getBranchClass(seat.branch)}">${escapeHtml(seat.branch)}</span>
                </div>
                <div class="seat-id">${escapeHtml(seat.student_id)}</div>
                <div class="seat-name" title="${escapeHtml(seat.student_name)}">${escapeHtml(seat.student_name)}</div>
              </div>`);
          } else {
            cells.push(`<div class="seat-box empty">R${r}-C${c}<br/>Empty</div>`);
          }
        }
      }
      return `
        <div class="room-grid-card">
          <div class="room-grid-header">
            <h3>${escapeHtml(roomNumber)}</h3>
            <span class="muted">${info.list.length} / ${info.rows * info.columns} seats occupied</span>
          </div>
          <div class="invigilator-desk">Front / Invigilator Desk</div>
          <div class="seat-grid" style="grid-template-columns: repeat(${info.columns}, minmax(108px, 1fr));">
            ${cells.join("")}
          </div>
        </div>`;
    })
    .join("");

  renderAllocationTable();
}

function renderAllocationTable() {
  const query = document.getElementById("allocation-search").value.trim().toLowerCase();
  const filtered = state.allocations.filter(
    (a) =>
      !query ||
      a.room_number.toLowerCase().includes(query) ||
      a.student_id.toLowerCase().includes(query) ||
      a.student_name.toLowerCase().includes(query) ||
      a.branch.toLowerCase().includes(query) ||
      a.seat_label.toLowerCase().includes(query)
  );
  const pagEl = document.getElementById("allocations-pagination");
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.allocationsPage > totalPages) state.allocationsPage = totalPages;
  const startIdx = (state.allocationsPage - 1) * PAGE_SIZE;
  const pageRows = filtered.slice(startIdx, startIdx + PAGE_SIZE);

  document.getElementById("master-table-count").textContent = `${filtered.length} of ${state.allocations.length} seats`;
  document.getElementById("allocations-tbody").innerHTML = pageRows
    .map(
      (a) => `
      <tr>
        <td><strong>${escapeHtml(a.room_number)}</strong></td>
        <td>${escapeHtml(a.seat_label)}</td>
        <td>Row ${Number(a.row_num)}</td>
        <td>Col ${Number(a.col_num)}</td>
        <td><strong>${escapeHtml(a.student_id)}</strong></td>
        <td>${escapeHtml(a.student_name)}</td>
        <td><span class="branch-pill ${getBranchClass(a.branch)}">${escapeHtml(a.branch)}</span></td>
      </tr>`
    )
    .join("");

  renderPagination(pagEl, filtered.length, state.allocationsPage, PAGE_SIZE, (p) => {
    state.allocationsPage = p;
    renderAllocationTable();
  });
}

function renderReports() {
  const conflictPill = document.getElementById("btn-conflicts-pill");
  const navBadge = document.getElementById("nav-conflict-count");
  const count = state.conflicts.length;

  const isStudent = state.currentUser?.role === "student";
  conflictPill.textContent = `Conflicts: ${count}`;
  conflictPill.className = `badge clickable-badge staff-admin-only ${count > 0 ? "badge-danger" : "badge-online"} ${isStudent ? "hidden" : ""}`;
  navBadge.textContent = count;
  navBadge.classList.toggle("hidden", count === 0);

  const listEl = document.getElementById("conflicts-list");
  if (count === 0) {
    listEl.innerHTML = `<div class="info-box success">All Clear — 0 scheduling, capacity, or hall double-booking conflicts detected.</div>`;
  } else {
    listEl.innerHTML = state.conflicts
      .map(
        (c) => `
        <div class="conflict-item ${escapeHtml(c.severity)}">
          <div style="display:flex;justify-content:space-between;gap:8px;">
            <strong>${escapeHtml(c.category)}: ${escapeHtml(c.title)}</strong>
            <span class="badge ${c.severity === "error" ? "badge-danger" : "badge-local"}">${escapeHtml(c.severity.toUpperCase())}</span>
          </div>
          <div style="margin-top:4px;">${escapeHtml(c.detail)}</div>
        </div>`
      )
      .join("");
  }

  const notifList = document.getElementById("reports-notifications-list");
  notifList.innerHTML = state.notifications.length > 0
    ? state.notifications.map(renderNotificationItem).join("")
    : `<p class="muted">No activity notifications logged yet.</p>`;

  const usersTbody = document.getElementById("users-tbody");
  if (usersTbody && state.currentUser?.role === "admin") {
    usersTbody.innerHTML = state.users
      .map((u) => {
        const isSelf = Number(u.id) === Number(state.currentUser.id);
        return `
          <tr>
            <td><strong>${escapeHtml(u.full_name)}</strong></td>
            <td>${escapeHtml(u.email)}</td>
            <td>
              <select onchange="changeUserRole(${Number(u.id)}, this.value)" ${isSelf ? "disabled" : ""}>
                <option value="admin" ${u.role === "admin" ? "selected" : ""}>admin</option>
                <option value="staff" ${u.role === "staff" ? "selected" : ""}>staff</option>
                <option value="student" ${u.role === "student" ? "selected" : ""}>student</option>
              </select>
            </td>
            <td>
              ${isSelf ? `<span class="muted">Current</span>` : `<button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteUser(${Number(u.id)})">Remove</button>`}
            </td>
          </tr>`;
      })
      .join("");
  }
}

function renderAll() {
  renderDashboard();
  renderStudents();
  renderHalls();
  renderSchedules();
  renderSeatingPlan();
  renderReports();
}

/* =========================================================
   NAVIGATION & ACTIONS
   ========================================================= */

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tabName);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${tabName}`);
  });
  const meta = TAB_META[tabName] || TAB_META.dashboard;
  document.getElementById("page-title").textContent = meta.title;
  document.getElementById("page-subtitle").textContent = meta.subtitle;
  document.getElementById("sidebar").classList.remove("open");
}

window.quickAllocateSchedule = function (scheduleId) {
  state.selectedScheduleId = Number(scheduleId);
  document.getElementById("allocate-schedule-select").value = String(scheduleId);
  document.getElementById("seating-schedule-select").value = String(scheduleId);
  state.allocations = state.allAllocations.filter((a) => Number(a.schedule_id) === state.selectedScheduleId);
  renderAllocationWorkbench();
  renderSeatingPlan();
  switchTab("allocate");
};

window.quickViewSeatingPlan = function (scheduleId) {
  state.selectedScheduleId = Number(scheduleId);
  document.getElementById("seating-schedule-select").value = String(scheduleId);
  state.allocations = state.allAllocations.filter((a) => Number(a.schedule_id) === state.selectedScheduleId);
  renderSeatingPlan();
  switchTab("seating");
};

window.editStudent = function (id) {
  const s = state.students.find((x) => x.id === id);
  if (!s) return;
  document.getElementById("student-edit-mode").value = s.id;
  document.getElementById("student-id").value = s.id;
  document.getElementById("student-id").readOnly = true;
  document.getElementById("student-name").value = s.name;
  document.getElementById("student-branch").value = s.branch;
  document.getElementById("student-form-title").textContent = `Edit Student: ${s.id}`;
  document.getElementById("btn-save-student").textContent = "Update Student";
  document.getElementById("btn-cancel-student-edit").classList.remove("hidden");
};

function resetStudentForm() {
  document.getElementById("student-edit-mode").value = "";
  document.getElementById("student-id").readOnly = false;
  document.getElementById("form-add-student").reset();
  document.getElementById("student-form-title").textContent = "Add Student Manually";
  document.getElementById("btn-save-student").textContent = "Add Student";
  document.getElementById("btn-cancel-student-edit").classList.add("hidden");
}

window.deleteStudent = async function (id) {
  if (state.useBackend) {
    await apiRequest(`/students/${encodeURIComponent(id)}`, { method: "DELETE" });
  } else {
    const store = loadLocalStore();
    store.students = store.students.filter((s) => s.id !== id);
    store.allocations = store.allocations.filter((a) => a.student_id !== id);
    saveLocalStore(store);
  }
  showAlert(`Removed student ${id}.`, "success");
  await refreshAllData();
};

window.editHall = function (id) {
  const h = state.halls.find((x) => Number(x.id) === Number(id));
  if (!h) return;
  document.getElementById("hall-edit-id").value = h.id;
  document.getElementById("hall-room").value = h.room_number;
  document.getElementById("hall-rows").value = h.rows;
  document.getElementById("hall-cols").value = h.columns;
  document.getElementById("hall-room-type").value = h.room_type || "Exam Hall";
  document.getElementById("hall-status").value = h.status || "available";
  document.getElementById("hall-capacity-preview").textContent = `${h.rows * h.columns} Seats`;
  document.getElementById("hall-form-title").textContent = `Edit Hall: ${h.room_number}`;
  document.getElementById("btn-save-hall").textContent = "Update Hall";
  document.getElementById("btn-cancel-hall-edit").classList.remove("hidden");
};

function resetHallForm() {
  document.getElementById("hall-edit-id").value = "";
  document.getElementById("form-add-hall").reset();
  document.getElementById("hall-rows").value = 4;
  document.getElementById("hall-cols").value = 5;
  document.getElementById("hall-room-type").value = "Exam Hall";
  document.getElementById("hall-capacity-preview").textContent = "20 Seats";
  document.getElementById("hall-form-title").textContent = "Add Exam Hall";
  document.getElementById("btn-save-hall").textContent = "Add Hall";
  document.getElementById("btn-cancel-hall-edit").classList.add("hidden");
}

window.deleteHall = async function (id) {
  if (state.useBackend) {
    await apiRequest(`/halls/${id}`, { method: "DELETE" });
  } else {
    const store = loadLocalStore();
    store.halls = store.halls.filter((h) => Number(h.id) !== Number(id));
    store.allocations = store.allocations.filter((a) => Number(a.hall_id) !== Number(id));
    saveLocalStore(store);
  }
  showAlert("Exam hall removed.", "success");
  await refreshAllData();
};

window.editSchedule = function (id) {
  const sc = state.schedules.find((x) => Number(x.id) === Number(id));
  if (!sc) return;
  document.getElementById("schedule-edit-id").value = sc.id;
  document.getElementById("schedule-date").value = sc.exam_date;
  document.getElementById("schedule-time").value = sc.exam_time;
  document.getElementById("schedule-subject").value = sc.subject;
  document.getElementById("schedule-exam-type").value = sc.exam_type || "Theory";
  document.getElementById("schedule-branch").value = sc.branch || "All Branches";
  document.getElementById("schedule-form-title").textContent = `Edit Exam Schedule`;
  document.getElementById("btn-save-schedule").textContent = "Update Schedule";
  document.getElementById("btn-cancel-schedule-edit").classList.remove("hidden");
};

function resetScheduleForm() {
  document.getElementById("schedule-edit-id").value = "";
  document.getElementById("form-add-schedule").reset();
  document.getElementById("schedule-exam-type").value = "Theory";
  document.getElementById("schedule-branch").value = "All Branches";
  document.getElementById("schedule-form-title").textContent = "Create Exam Schedule";
  document.getElementById("btn-save-schedule").textContent = "Create Schedule";
  document.getElementById("btn-cancel-schedule-edit").classList.add("hidden");
}

window.deleteSchedule = async function (id) {
  if (state.useBackend) {
    await apiRequest(`/schedules/${id}`, { method: "DELETE" });
  } else {
    const store = loadLocalStore();
    store.schedules = store.schedules.filter((s) => Number(s.id) !== Number(id));
    store.allocations = store.allocations.filter((a) => Number(a.schedule_id) !== Number(id));
    saveLocalStore(store);
  }
  showAlert("Exam schedule deleted.", "success");
  await refreshAllData();
};

window.changeUserRole = async function (uid, role) {
  if (state.useBackend) {
    await apiRequest(`/users/${uid}/role`, { method: "PUT", body: JSON.stringify({ role }) });
  } else {
    const store = loadLocalStore();
    const u = store.users.find((x) => Number(x.id) === Number(uid));
    if (u) u.role = role;
    saveLocalStore(store);
  }
  showAlert(`Updated user role to ${role}.`, "success");
  await refreshAllData();
};

window.deleteUser = async function (uid) {
  if (state.useBackend) {
    await apiRequest(`/users/${uid}`, { method: "DELETE" });
  } else {
    const store = loadLocalStore();
    store.users = store.users.filter((x) => Number(x.id) !== Number(uid));
    saveLocalStore(store);
  }
  showAlert("User removed.", "success");
  await refreshAllData();
};

function parseCsvText(csvText) {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const startIdx = lines[0].toLowerCase().startsWith("id,") ? 1 : 0;
  const students = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length >= 3 && cols[0] && cols[1] && cols[2]) {
      students.push({ id: cols[0], name: cols[1], branch: cols[2].toUpperCase() });
    }
  }
  return students;
}

async function seedDemoData() {
  if (state.useBackend) {
    const res = await apiRequest("/seed", { method: "POST", body: JSON.stringify({}) });
    showAlert(res.message, "success");
  } else {
    const store = loadLocalStore();
    const branches = ["CSE", "ECE", "ME", "CIVIL"];
    const names = [
      "Aarav Sharma", "Diya Patel", "Rohan Verma", "Ananya Nair",
      "Kabir Singh", "Meera Iyer", "Vikram Rao", "Sneha Reddy",
      "Aditya Joshi", "Pooja Kulkarni", "Arjun Mehta", "Neha Gupta",
      "Siddharth Das", "Kavya Menon", "Nikhil Tiwari", "Riya Kapoor",
      "Pranav Bansal", "Ishita Roy", "Karan Malhotra", "Tanvi Deshmukh",
    ];
    store.students = Array.from({ length: 100 }, (_, i) => ({
      id: `2026${branches[i % 4]}${String(i + 1).padStart(3, "0")}`,
      name: i < names.length ? names[i] : `Student ${String(i + 1).padStart(3, "0")}`,
      branch: branches[i % 4],
    }));
    store.halls = [
      ...[101, 102, 103, 104, 105].map((num, idx) => ({
        id: idx + 1,
        room_number: `Hall-${num}`,
        rows: 4,
        columns: 5,
        total_capacity: 20,
        status: "available",
        room_type: "Exam Hall",
      })),
      { id: 6, room_number: "Lab-201", rows: 5, columns: 6, total_capacity: 30, status: "available", room_type: "Lab" },
      { id: 7, room_number: "CBT-Center-202", rows: 5, columns: 6, total_capacity: 30, status: "available", room_type: "CBT Center" },
      { id: 8, room_number: "Viva-301", rows: 2, columns: 5, total_capacity: 10, status: "available", room_type: "Viva Room" },
    ];
    if (store.schedules.length === 0) {
      store.schedules.push(
        { id: store.nextId++, exam_date: "2026-12-20", exam_time: "09:30 AM", subject: "Engineering Mathematics", branch: "All Branches", exam_type: "Theory" },
        { id: store.nextId++, exam_date: "2026-12-22", exam_time: "02:00 PM", subject: "Data Structures Lab", branch: "CSE", exam_type: "Lab" },
        { id: store.nextId++, exam_date: "2026-12-24", exam_time: "10:00 AM", subject: "Major Project Viva", branch: "ECE", exam_type: "Viva" },
        { id: store.nextId++, exam_date: "2026-12-27", exam_time: "09:00 AM", subject: "National Competitive Aptitude Test (GATE / JEE)", branch: "All Branches", exam_type: "Competitive" }
      );
    }
    pushLocalNotification(store, "info", "Demo Dataset Loaded", "100 candidates, 8 venues (170 seats), and Theory/Lab/Viva/Competitive schedules loaded.", state.currentUser?.full_name);
    saveLocalStore(store);
    showAlert("Loaded 100 candidates, 8 venues (170 seats), and Theory/Lab/Viva/Competitive schedules.", "success");
  }
  state.selectedHallIds.clear();
  await refreshAllData();
}

async function runAllocation() {
  const scheduleId = Number(document.getElementById("allocate-schedule-select").value);
  if (!scheduleId) {
    showAlert("Please create and select an exam schedule first.", "error");
    return;
  }
  const hallIds = [...state.selectedHallIds];
  if (hallIds.length === 0) {
    showAlert("Select at least one available exam hall.", "error");
    return;
  }
  const antiCheating = document.getElementById("anti-cheating-toggle").checked;
  const avoidDiagonal = document.getElementById("avoid-diagonal-toggle").checked;

  let result;
  if (state.useBackend) {
    result = await apiRequest("/allocate", {
      method: "POST",
      body: JSON.stringify({
        schedule_id: scheduleId,
        hall_ids: hallIds,
        anti_cheating: antiCheating,
        avoid_diagonal: avoidDiagonal,
      }),
    });
  } else {
    const store = loadLocalStore();
    const sc = store.schedules.find((s) => Number(s.id) === scheduleId);
    const eligible = filterStudentsByBranch(store.students, sc?.branch);
    const selectedHalls = store.halls.filter((h) => hallIds.includes(Number(h.id)));
    result = allocateSeatsLocal(eligible, selectedHalls, antiCheating, avoidDiagonal);
    store.allocations = store.allocations.filter((a) => Number(a.schedule_id) !== scheduleId);
    result.allocations.forEach((a) => {
      store.allocations.push({ id: store.nextId++, schedule_id: scheduleId, ...a });
    });
    pushLocalNotification(store, result.warnings.length ? "warning" : "success", "Seating Plan Generated", `${sc?.subject || "Exam"}: seated ${result.stats.assigned}/${result.stats.total_students} students.`, state.currentUser?.full_name);
    saveLocalStore(store);
  }

  state.selectedScheduleId = scheduleId;
  await refreshAllData();

  const resultCard = document.getElementById("allocation-result-card");
  const summaryEl = document.getElementById("allocation-summary");
  resultCard.classList.remove("hidden");
  document.getElementById("btn-goto-seating-plan").classList.remove("hidden");

  const warningsHtml = (result.warnings || [])
    .map((w) => `<div style="color:#b45309;margin-top:6px;">Warning: ${escapeHtml(w)}</div>`)
    .join("");

  summaryEl.innerHTML = `
    <strong>Allocation Complete:</strong>
    Seated <strong>${result.stats.assigned}</strong> of <strong>${result.stats.total_students}</strong> eligible students
    across <strong>${result.stats.halls_used}</strong> hall(s) (${result.stats.total_capacity} total seats).
    Adjacency conflicts: <strong>${result.stats.adjacency_conflicts ?? 0}</strong>.
    ${warningsHtml}
  `;

  showAlert("Seating plan generated successfully!", result.warnings?.length ? "warning" : "success");
}

function exportCsv() {
  const scheduleId = state.selectedScheduleId;
  if (state.useBackend && scheduleId) {
    window.location.href = `${API_BASE}/allocations/csv?schedule_id=${encodeURIComponent(scheduleId)}&token=${encodeURIComponent(state.token || "")}`;
    return;
  }
  const header = ["Room Number", "Seat", "Row", "Column", "Student ID", "Student Name", "Branch"];
  const rows = state.allocations.map((a) => [a.room_number, a.seat_label, a.row_num, a.col_num, a.student_id, a.student_name, a.branch]);
  const csvContent = [header, ...rows].map((r) => r.map((v) => `"${String(v).replaceAll('"', '""')}"`).join(",")).join("\n");
  downloadBlob(csvContent, `examflow_seating_plan_${scheduleId || "demo"}.csv`, "text/csv;charset=utf-8;");
}

function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/* =========================================================
   EVENT BINDINGS
   ========================================================= */

function bindEvents() {
  // Auth Tab Switching
  document.querySelectorAll(".auth-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      clearAuthAlert();
      document.querySelectorAll(".auth-tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      const target = btn.dataset.authTab;
      document.getElementById("form-login").classList.toggle("hidden", target !== "login");
      document.getElementById("form-register").classList.toggle("hidden", target !== "register");
    });
  });

  // Show/hide password buttons
  document.querySelectorAll(".toggle-pwd").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = document.getElementById(btn.dataset.target);
      const isPwd = input.type === "password";
      input.type = isPwd ? "text" : "password";
      btn.textContent = isPwd ? "Hide" : "Show";
    });
  });

  // Show optional Student ID field when registering as Student
  document.getElementById("reg-role").addEventListener("change", (e) => {
    document.getElementById("reg-student-id-wrap").classList.toggle("hidden", e.target.value !== "student");
  });

  document.getElementById("form-login").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await loginUser(document.getElementById("login-email").value, document.getElementById("login-password").value);
    } catch (err) {
      showAuthAlert(err.message, "error");
    }
  });

  document.querySelectorAll(".demo-role-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const email = btn.dataset.email;
      const pass = btn.dataset.pass;
      document.getElementById("login-email").value = email;
      document.getElementById("login-password").value = pass;
      try {
        await loginUser(email, pass);
      } catch (err) {
        showAuthAlert(err.message, "error");
      }
    });
  });

  document.getElementById("form-register").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fullName = document.getElementById("reg-name").value;
    const email = document.getElementById("reg-email").value;
    const role = document.getElementById("reg-role").value;
    const studentId = document.getElementById("reg-student-id").value;
    const password = document.getElementById("reg-password").value;
    const confirm = document.getElementById("reg-confirm").value;
    if (password !== confirm) {
      showAuthAlert("Passwords do not match.", "error");
      return;
    }
    try {
      await registerUser(fullName, email, role, studentId, password);
    } catch (err) {
      showAuthAlert(err.message, "error");
    }
  });

  document.getElementById("btn-logout").addEventListener("click", logoutUser);

  // Mobile sidebar toggle
  document.getElementById("btn-mobile-menu").addEventListener("click", (e) => {
    e.stopPropagation();
    document.getElementById("sidebar").classList.toggle("open");
  });
  document.querySelector(".main-area").addEventListener("click", () => {
    document.getElementById("sidebar").classList.remove("open");
  });

  // Sidebar Navigation
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Workflow steps & quick links
  document.querySelectorAll(".workflow-step").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.goto));
  });
  document.querySelectorAll("[data-goto-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.gotoTab));
  });
  document.getElementById("btn-conflicts-pill").addEventListener("click", () => switchTab("reports"));
  document.getElementById("btn-quick-start").addEventListener("click", () => {
    if (state.students.length === 0) switchTab("students");
    else if (state.halls.length === 0) switchTab("halls");
    else if (state.schedules.length === 0) switchTab("schedules");
    else if (state.allAllocations.length === 0) switchTab("allocate");
    else switchTab("seating");
  });

  // Seed Demo
  document.getElementById("btn-seed-demo").addEventListener("click", async () => {
    try {
      await seedDemoData();
    } catch (err) {
      showAlert(err.message, "error");
    }
  });

  // Sample CSV download
  document.getElementById("btn-download-sample-csv").addEventListener("click", () => {
    const sample = [
      "id,name,branch",
      "2026CSE001,Aarav Sharma,CSE",
      "2026ECE002,Diya Patel,ECE",
      "2026ME003,Rohan Verma,ME",
      "2026CIVIL004,Ananya Nair,CIVIL",
      "2026CSE005,Kabir Singh,CSE",
      "2026ECE006,Meera Iyer,ECE",
      "2026ME007,Vikram Rao,ME",
      "2026CIVIL008,Sneha Reddy,CIVIL",
    ].join("\n");
    downloadBlob(sample, "sample_students.csv", "text/csv;charset=utf-8;");
  });

  // CSV Import
  document.getElementById("btn-upload-csv").addEventListener("click", async () => {
    const fileInput = document.getElementById("csv-file-input");
    const file = fileInput.files[0];
    if (!file) {
      showAlert("Choose a CSV file first.", "error");
      return;
    }
    const text = await file.text();
    const students = parseCsvText(text);
    if (students.length === 0) {
      showAlert("No valid rows found. Expected format: id,name,branch", "error");
      return;
    }
    try {
      if (state.useBackend) {
        await apiRequest("/students/bulk", { method: "POST", body: JSON.stringify({ students }) });
      } else {
        const store = loadLocalStore();
        const map = new Map(store.students.map((s) => [s.id, s]));
        students.forEach((s) => map.set(s.id, s));
        store.students = Array.from(map.values());
        pushLocalNotification(store, "success", "CSV Import Complete", `Imported ${students.length} student records.`, state.currentUser?.full_name);
        saveLocalStore(store);
      }
      fileInput.value = "";
      showAlert(`Imported ${students.length} students from CSV.`, "success");
      await refreshAllData();
    } catch (err) {
      showAlert(err.message, "error");
    }
  });

  // Add / Edit Student
  document.getElementById("form-add-student").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = document.getElementById("student-edit-mode").value;
    const id = document.getElementById("student-id").value.trim();
    const name = document.getElementById("student-name").value.trim();
    const branch = document.getElementById("student-branch").value.trim().toUpperCase();
    try {
      if (state.useBackend) {
        if (editId) {
          await apiRequest(`/students/${encodeURIComponent(editId)}`, { method: "PUT", body: JSON.stringify({ name, branch }) });
        } else {
          await apiRequest("/students", { method: "POST", body: JSON.stringify({ id, name, branch }) });
        }
      } else {
        const store = loadLocalStore();
        store.students = store.students.filter((s) => s.id !== id);
        store.students.push({ id, name, branch });
        pushLocalNotification(store, "success", editId ? "Student Updated" : "Student Added", `${id} — ${name} (${branch})`, state.currentUser?.full_name);
        saveLocalStore(store);
      }
      resetStudentForm();
      showAlert(`Saved student ${id}.`, "success");
      await refreshAllData();
    } catch (err) {
      showAlert(err.message, "error");
    }
  });
  document.getElementById("btn-cancel-student-edit").addEventListener("click", resetStudentForm);

  document.getElementById("btn-clear-students").addEventListener("click", async () => {
    if (!confirm("Clear all student records?")) return;
    if (state.useBackend) {
      await apiRequest("/students", { method: "DELETE" });
    } else {
      const store = loadLocalStore();
      store.students = [];
      store.allocations = [];
      saveLocalStore(store);
    }
    showAlert("Cleared all students.", "success");
    await refreshAllData();
  });

  document.getElementById("student-search").addEventListener("input", () => {
    state.studentsPage = 1;
    renderStudents();
  });
  document.getElementById("student-branch-filter").addEventListener("change", () => {
    state.studentsPage = 1;
    renderStudents();
  });

  // Hall rows/cols live preview
  const updateCapPreview = () => {
    const r = Number(document.getElementById("hall-rows").value) || 0;
    const c = Number(document.getElementById("hall-cols").value) || 0;
    document.getElementById("hall-capacity-preview").textContent = `${r * c} Seats`;
  };
  document.getElementById("hall-rows").addEventListener("input", updateCapPreview);
  document.getElementById("hall-cols").addEventListener("input", updateCapPreview);

  // Dashboard Remaining Seats schedule switch
  document.getElementById("dashboard-schedule-select").addEventListener("change", (e) => {
    state.selectedScheduleId = Number(e.target.value) || null;
    state.allocations = state.selectedScheduleId
      ? state.allAllocations.filter((a) => Number(a.schedule_id) === state.selectedScheduleId)
      : [];
    renderAll();
  });

  // Schedule Type filter
  document.getElementById("schedule-type-filter").addEventListener("change", renderSchedules);

  // Add / Edit Hall
  document.getElementById("form-add-hall").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = document.getElementById("hall-edit-id").value;
    const room_number = document.getElementById("hall-room").value.trim();
    const rows = Number(document.getElementById("hall-rows").value);
    const columns = Number(document.getElementById("hall-cols").value);
    const room_type = document.getElementById("hall-room-type").value;
    const status = document.getElementById("hall-status").value;
    try {
      if (state.useBackend) {
        if (editId) {
          await apiRequest(`/halls/${editId}`, { method: "PUT", body: JSON.stringify({ room_number, rows, columns, room_type, status }) });
        } else {
          await apiRequest("/halls", { method: "POST", body: JSON.stringify({ room_number, rows, columns, room_type, status }) });
        }
      } else {
        const store = loadLocalStore();
        if (editId) {
          const h = store.halls.find((x) => Number(x.id) === Number(editId));
          if (h) {
            h.room_number = room_number;
            h.rows = rows;
            h.columns = columns;
            h.total_capacity = rows * columns;
            h.room_type = room_type;
            h.status = status;
          }
        } else {
          if (store.halls.some((h) => h.room_number.toLowerCase() === room_number.toLowerCase())) {
            throw new Error(`Hall '${room_number}' already exists.`);
          }
          store.halls.push({ id: store.nextId++, room_number, rows, columns, total_capacity: rows * columns, room_type, status });
        }
        saveLocalStore(store);
      }
      resetHallForm();
      showAlert(`Saved venue ${room_number}.`, "success");
      await refreshAllData();
    } catch (err) {
      showAlert(err.message, "error");
    }
  });
  document.getElementById("btn-cancel-hall-edit").addEventListener("click", resetHallForm);

  // Add / Edit Schedule
  document.getElementById("form-add-schedule").addEventListener("submit", async (e) => {
    e.preventDefault();
    const editId = document.getElementById("schedule-edit-id").value;
    const exam_date = document.getElementById("schedule-date").value;
    const exam_time = document.getElementById("schedule-time").value.trim();
    const subject = document.getElementById("schedule-subject").value.trim();
    const exam_type = document.getElementById("schedule-exam-type").value;
    const branch = document.getElementById("schedule-branch").value.trim() || "All Branches";
    try {
      if (state.useBackend) {
        if (editId) {
          await apiRequest(`/schedules/${editId}`, { method: "PUT", body: JSON.stringify({ exam_date, exam_time, subject, exam_type, branch }) });
        } else {
          await apiRequest("/schedules", { method: "POST", body: JSON.stringify({ exam_date, exam_time, subject, exam_type, branch }) });
        }
      } else {
        const store = loadLocalStore();
        if (editId) {
          const sc = store.schedules.find((x) => Number(x.id) === Number(editId));
          if (sc) {
            sc.exam_date = exam_date;
            sc.exam_time = exam_time;
            sc.subject = subject;
            sc.exam_type = exam_type;
            sc.branch = branch;
          }
        } else {
          store.schedules.push({ id: store.nextId++, exam_date, exam_time, subject, exam_type, branch });
        }
        saveLocalStore(store);
      }
      resetScheduleForm();
      showAlert(`Saved ${exam_type} schedule: ${subject}.`, "success");
      await refreshAllData();
    } catch (err) {
      showAlert(err.message, "error");
    }
  });
  document.getElementById("btn-cancel-schedule-edit").addEventListener("click", resetScheduleForm);

  // Seat Allocation events
  document.getElementById("allocate-schedule-select").addEventListener("change", (e) => {
    state.selectedScheduleId = Number(e.target.value);
    document.getElementById("seating-schedule-select").value = e.target.value;
    state.allocations = state.allAllocations.filter((a) => Number(a.schedule_id) === state.selectedScheduleId);
    renderAllocationWorkbench();
    renderSeatingPlan();
  });

  document.getElementById("btn-match-venue-type").addEventListener("click", () => {
    const scId = Number(document.getElementById("allocate-schedule-select").value || state.selectedScheduleId);
    const sc = state.schedules.find((s) => Number(s.id) === scId);
    const examType = sc?.exam_type || "Theory";
    const targetTypes = examType === "Lab"
      ? ["Lab"]
      : examType === "Viva"
      ? ["Viva Room"]
      : examType === "Competitive"
      ? ["CBT Center", "Exam Hall"]
      : ["Exam Hall"];
    const matching = state.halls.filter(
      (h) => (h.status || "available") !== "maintenance" && targetTypes.includes(h.room_type || "Exam Hall")
    );
    if (matching.length === 0) {
      showAlert(`No available venues matching '${targetTypes.join(" / ")}' found.`, "warning");
      return;
    }
    state.selectedHallIds = new Set(matching.map((h) => Number(h.id)));
    renderAllocationWorkbench();
    showAlert(`Selected ${matching.length} matching venue(s) for ${examType} exam.`, "success");
  });

  document.getElementById("btn-select-all-halls").addEventListener("click", () => {
    state.halls
      .filter((h) => (h.status || "available") !== "maintenance")
      .forEach((h) => state.selectedHallIds.add(Number(h.id)));
    renderAllocationWorkbench();
  });

  document.getElementById("btn-run-allocate").addEventListener("click", () => {
    runAllocation().catch((err) => showAlert(err.message, "error"));
  });
  document.getElementById("btn-goto-seating-plan").addEventListener("click", () => switchTab("seating"));
  document.getElementById("btn-open-plan-from-result").addEventListener("click", () => switchTab("seating"));

  // Seating Plan events
  document.getElementById("seating-schedule-select").addEventListener("change", (e) => {
    state.selectedScheduleId = Number(e.target.value);
    state.roomsPage = 1;
    state.allocationsPage = 1;
    document.getElementById("allocate-schedule-select").value = e.target.value;
    state.allocations = state.allAllocations.filter((a) => Number(a.schedule_id) === state.selectedScheduleId);
    renderAllocationWorkbench();
    renderSeatingPlan();
  });

  document.getElementById("allocation-search").addEventListener("input", () => {
    state.roomsPage = 1;
    state.allocationsPage = 1;
    renderSeatingPlan();
  });
  document.getElementById("btn-export-csv").addEventListener("click", exportCsv);
  document.getElementById("btn-print-pdf").addEventListener("click", () => window.print());

  // Reports, Conflicts & Backup
  document.getElementById("btn-refresh-conflicts").addEventListener("click", async () => {
    await refreshAllData();
    showAlert("Conflict check refreshed.", "success");
  });

  document.getElementById("btn-clear-notifications").addEventListener("click", async () => {
    if (state.useBackend) {
      await apiRequest("/notifications", { method: "DELETE" });
    } else {
      const store = loadLocalStore();
      store.notifications = [];
      saveLocalStore(store);
    }
    await refreshAllData();
  });

  document.getElementById("btn-download-backup").addEventListener("click", async () => {
    let backup;
    if (state.useBackend) {
      backup = await apiRequest("/backup");
    } else {
      const store = loadLocalStore();
      backup = {
        exported_at: new Date().toISOString(),
        app: "ExamFlow",
        students: store.students,
        halls: store.halls,
        schedules: store.schedules,
        allocations: store.allocations,
      };
    }
    downloadBlob(JSON.stringify(backup, null, 2), "examflow_backup.json", "application/json");
    showAlert("Downloaded database backup.", "success");
  });

  document.getElementById("backup-file-input").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (state.useBackend) {
        await apiRequest("/restore", { method: "POST", body: JSON.stringify(parsed) });
      } else {
        const store = loadLocalStore();
        store.students = parsed.students || [];
        store.halls = parsed.halls || [];
        store.schedules = parsed.schedules || [];
        store.allocations = parsed.allocations || [];
        saveLocalStore(store);
      }
      e.target.value = "";
      showAlert("Backup restored successfully.", "success");
      await refreshAllData();
    } catch (err) {
      showAlert(`Invalid backup file: ${err.message}`, "error");
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  bindEvents();
  await detectBackend();
  await restoreSession();
});
