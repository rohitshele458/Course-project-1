"""HTTP REST API and static frontend server for ExamFlow — Exam Hall Allocator.

Run with:
    python backend/server.py
Then open http://127.0.0.1:5000 in your browser.
"""

import csv
import io
import json
import mimetypes
import os
import secrets
import sqlite3
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

from allocator import allocate_seats, analyze_conflicts, filter_students_by_branch
from database import add_notification, get_connection, hash_password, init_db, verify_password

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND_DIR = os.path.join(BASE_DIR, "frontend")


def _row_to_dict(row):
    return dict(row) if row is not None else None


class ExamAllocatorHandler(BaseHTTPRequestHandler):
    """Handles /api/auth/*, protected /api/* endpoints, and static frontend files."""

    def _send_json(self, status_code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length == 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def _extract_token(self, query=None):
        auth_header = self.headers.get("Authorization", "")
        if auth_header.startswith("Bearer "):
            return auth_header[7:].strip()
        if query and "token" in query:
            return query["token"][0]
        return None

    def _authenticate(self, conn, query=None):
        token = self._extract_token(query=query)
        if not token:
            self._send_json(401, {"error": "Authentication required. Please log in."})
            return None
        row = conn.execute(
            """
            SELECT u.id, u.full_name, u.email, u.role, u.student_id
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.token = ?
            """,
            (token,),
        ).fetchone()
        if not row:
            self._send_json(401, {"error": "Session expired or invalid. Please log in again."})
            return None
        return dict(row)

    def _require_role(self, user, allowed_roles):
        if user["role"] not in allowed_roles:
            self._send_json(403, {"error": "Permission denied for your role."})
            return False
        return True

    def _create_session(self, conn, user_id):
        token = secrets.token_urlsafe(32)
        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
            (token, user_id, now),
        )
        conn.commit()
        return token

    def _serve_static(self, req_path):
        rel_path = "index.html" if req_path in ("/", "") else req_path.lstrip("/")
        safe_path = os.path.normpath(os.path.join(FRONTEND_DIR, rel_path))
        if not safe_path.startswith(FRONTEND_DIR) or not os.path.isfile(safe_path):
            self.send_error(404, "File not found")
            return

        mime_type, _ = mimetypes.guess_type(safe_path)
        with open(safe_path, "rb") as f:
            content = f.read()
        self.send_response(200)
        self.send_header("Content-Type", mime_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if not path.startswith("/api/"):
            self._serve_static(path)
            return

        conn = get_connection()
        try:
            if path == "/api/health":
                self._send_json(200, {"status": "ok", "backend": "python-sqlite", "app": "ExamFlow"})
                return

            user = self._authenticate(conn, query=query)
            if not user:
                return

            if path == "/api/auth/me":
                self._send_json(200, {"user": user})

            elif path == "/api/students":
                if user["role"] == "student":
                    sid = (user.get("student_id") or "").strip()
                    rows = (
                        conn.execute("SELECT id, name, branch FROM students WHERE UPPER(id) = UPPER(?)", (sid,)).fetchall()
                        if sid
                        else []
                    )
                else:
                    rows = conn.execute("SELECT id, name, branch FROM students ORDER BY branch, id").fetchall()
                self._send_json(200, {"students": [_row_to_dict(r) for r in rows]})

            elif path == "/api/halls":
                if user["role"] == "student":
                    sid = (user.get("student_id") or "").strip()
                    rows = (
                        conn.execute(
                            """
                            SELECT DISTINCT h.id, h.room_number, h.rows, h.columns, h.total_capacity, h.status, h.room_type
                            FROM halls h
                            JOIN allocations a ON a.hall_id = h.id
                            WHERE UPPER(a.student_id) = UPPER(?)
                            ORDER BY h.room_number
                            """,
                            (sid,),
                        ).fetchall()
                        if sid
                        else []
                    )
                else:
                    rows = conn.execute(
                        "SELECT id, room_number, rows, columns, total_capacity, status, room_type FROM halls ORDER BY room_number"
                    ).fetchall()
                self._send_json(200, {"halls": [_row_to_dict(r) for r in rows]})

            elif path == "/api/schedules":
                rows = conn.execute(
                    "SELECT id, exam_date, exam_time, subject, branch, exam_type FROM schedules ORDER BY exam_date, exam_time"
                ).fetchall()
                self._send_json(200, {"schedules": [_row_to_dict(r) for r in rows]})

            elif path == "/api/allocations":
                schedule_id = query.get("schedule_id", [None])[0]
                if user["role"] == "student":
                    sid = (user.get("student_id") or "").strip()
                    if not sid:
                        self._send_json(200, {"allocations": []})
                        return
                    if schedule_id:
                        rows = conn.execute(
                            """
                            SELECT a.id, a.schedule_id, a.student_id, s.name AS student_name, s.branch,
                                   a.hall_id, h.room_number, h.rows, h.columns,
                                   a.row_num, a.col_num, a.seat_label
                            FROM allocations a
                            JOIN students s ON s.id = a.student_id
                            JOIN halls h ON h.id = a.hall_id
                            WHERE a.schedule_id = ? AND UPPER(a.student_id) = UPPER(?)
                            """,
                            (schedule_id, sid),
                        ).fetchall()
                    else:
                        rows = conn.execute(
                            """
                            SELECT a.id, a.schedule_id, a.student_id, s.name AS student_name, s.branch,
                                   a.hall_id, h.room_number, h.rows, h.columns,
                                   a.row_num, a.col_num, a.seat_label
                            FROM allocations a
                            JOIN students s ON s.id = a.student_id
                            JOIN halls h ON h.id = a.hall_id
                            WHERE UPPER(a.student_id) = UPPER(?)
                            ORDER BY a.schedule_id
                            """,
                            (sid,),
                        ).fetchall()
                elif schedule_id:
                    rows = conn.execute(
                        """
                        SELECT a.id, a.schedule_id, a.student_id, s.name AS student_name, s.branch,
                               a.hall_id, h.room_number, h.rows, h.columns,
                               a.row_num, a.col_num, a.seat_label
                        FROM allocations a
                        JOIN students s ON s.id = a.student_id
                        JOIN halls h ON h.id = a.hall_id
                        WHERE a.schedule_id = ?
                        ORDER BY h.room_number, a.row_num, a.col_num
                        """,
                        (schedule_id,),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT a.id, a.schedule_id, a.student_id, s.name AS student_name, s.branch,
                               a.hall_id, h.room_number, h.rows, h.columns,
                               a.row_num, a.col_num, a.seat_label
                        FROM allocations a
                        JOIN students s ON s.id = a.student_id
                        JOIN halls h ON h.id = a.hall_id
                        ORDER BY a.schedule_id, h.room_number, a.row_num, a.col_num
                        """
                    ).fetchall()
                self._send_json(200, {"allocations": [_row_to_dict(r) for r in rows]})

            elif path == "/api/allocations/csv":
                schedule_id = query.get("schedule_id", [None])[0]
                if not schedule_id:
                    self._send_json(400, {"error": "schedule_id query parameter is required."})
                    return
                if user["role"] == "student":
                    sid = (user.get("student_id") or "").strip()
                    rows = (
                        conn.execute(
                            """
                            SELECT h.room_number, a.seat_label, a.row_num, a.col_num,
                                   a.student_id, s.name AS student_name, s.branch
                            FROM allocations a
                            JOIN students s ON s.id = a.student_id
                            JOIN halls h ON h.id = a.hall_id
                            WHERE a.schedule_id = ? AND UPPER(a.student_id) = UPPER(?)
                            """,
                            (schedule_id, sid),
                        ).fetchall()
                        if sid
                        else []
                    )
                else:
                    rows = conn.execute(
                        """
                        SELECT h.room_number, a.seat_label, a.row_num, a.col_num,
                               a.student_id, s.name AS student_name, s.branch
                        FROM allocations a
                        JOIN students s ON s.id = a.student_id
                        JOIN halls h ON h.id = a.hall_id
                        WHERE a.schedule_id = ?
                        ORDER BY h.room_number, a.row_num, a.col_num
                        """,
                        (schedule_id,),
                    ).fetchall()

                buffer = io.StringIO()
                writer = csv.writer(buffer)
                writer.writerow(["Room Number", "Seat", "Row", "Column", "Student ID", "Student Name", "Branch"])
                for r in rows:
                    writer.writerow([r["room_number"], r["seat_label"], r["row_num"], r["col_num"], r["student_id"], r["student_name"], r["branch"]])

                csv_bytes = buffer.getvalue().encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/csv; charset=utf-8")
                self.send_header("Content-Disposition", f'attachment; filename="examflow_seating_plan_{schedule_id}.csv"')
                self.send_header("Content-Length", str(len(csv_bytes)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(csv_bytes)

            elif path == "/api/conflicts":
                if user["role"] == "student":
                    self._send_json(200, {"conflicts": []})
                    return
                students = [_row_to_dict(r) for r in conn.execute("SELECT id, name, branch FROM students").fetchall()]
                halls = [_row_to_dict(r) for r in conn.execute("SELECT id, room_number, rows, columns, total_capacity, status FROM halls").fetchall()]
                schedules = [_row_to_dict(r) for r in conn.execute("SELECT id, exam_date, exam_time, subject, branch FROM schedules").fetchall()]
                allocs = [
                    _row_to_dict(r)
                    for r in conn.execute(
                        """
                        SELECT a.schedule_id, a.student_id, h.room_number
                        FROM allocations a
                        JOIN halls h ON h.id = a.hall_id
                        """
                    ).fetchall()
                ]
                conflicts = analyze_conflicts(students, halls, schedules, allocs)
                self._send_json(200, {"conflicts": conflicts})

            elif path == "/api/notifications":
                if user["role"] == "student":
                    self._send_json(200, {"notifications": []})
                    return
                rows = conn.execute(
                    "SELECT id, type, title, message, actor, created_at FROM notifications ORDER BY id DESC LIMIT 50"
                ).fetchall()
                self._send_json(200, {"notifications": [_row_to_dict(r) for r in rows]})

            elif path == "/api/users":
                if not self._require_role(user, ("admin",)):
                    return
                rows = conn.execute(
                    "SELECT id, full_name, email, role, student_id, created_at FROM users ORDER BY id"
                ).fetchall()
                self._send_json(200, {"users": [_row_to_dict(r) for r in rows]})

            elif path == "/api/backup":
                if not self._require_role(user, ("admin",)):
                    return
                backup = {
                    "exported_at": datetime.now(timezone.utc).isoformat(),
                    "app": "ExamFlow",
                    "students": [_row_to_dict(r) for r in conn.execute("SELECT * FROM students").fetchall()],
                    "halls": [_row_to_dict(r) for r in conn.execute("SELECT * FROM halls").fetchall()],
                    "schedules": [_row_to_dict(r) for r in conn.execute("SELECT * FROM schedules").fetchall()],
                    "allocations": [_row_to_dict(r) for r in conn.execute("SELECT * FROM allocations").fetchall()],
                }
                self._send_json(200, backup)

            else:
                self._send_json(404, {"error": "Endpoint not found"})
        finally:
            conn.close()

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            data = self._read_json_body()
        except json.JSONDecodeError:
            self._send_json(400, {"error": "Invalid JSON body"})
            return

        conn = get_connection()
        try:
            if path == "/api/auth/register":
                full_name = str(data.get("full_name", "")).strip()
                email = str(data.get("email", "")).strip().lower()
                password = str(data.get("password", ""))
                role = str(data.get("role", "admin")).strip().lower() or "admin"
                student_id = str(data.get("student_id", "")).strip()
                if role not in ("admin", "staff", "student"):
                    role = "staff"

                if not full_name or not email or "@" not in email:
                    self._send_json(400, {"error": "Valid full name and email are required."})
                    return
                if len(password) < 6:
                    self._send_json(400, {"error": "Password must be at least 6 characters."})
                    return
                if role == "student" and not student_id:
                    self._send_json(400, {"error": "Student Roll / ID is required for student accounts."})
                    return

                now = datetime.now(timezone.utc).isoformat()
                try:
                    cur = conn.execute(
                        "INSERT INTO users (full_name, email, role, student_id, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                        (full_name, email, role, student_id, hash_password(password), now),
                    )
                    add_notification(conn, "info", "New User Registered", f"{full_name} ({role}) joined ExamFlow.", email)
                    conn.commit()
                except sqlite3.IntegrityError:
                    self._send_json(409, {"error": "An account with this email already exists."})
                    return

                user = {"id": cur.lastrowid, "full_name": full_name, "email": email, "role": role, "student_id": student_id}
                token = self._create_session(conn, cur.lastrowid)
                self._send_json(201, {"token": token, "user": user})
                return

            if path == "/api/auth/login":
                email = str(data.get("email", "")).strip().lower()
                password = str(data.get("password", ""))
                row = conn.execute(
                    "SELECT id, full_name, email, role, student_id, password_hash FROM users WHERE email = ?",
                    (email,),
                ).fetchone()
                if not row or not verify_password(password, row["password_hash"]):
                    self._send_json(401, {"error": "Invalid email or password."})
                    return

                token = self._create_session(conn, row["id"])
                user = {
                    "id": row["id"],
                    "full_name": row["full_name"],
                    "email": row["email"],
                    "role": row["role"],
                    "student_id": row["student_id"] or "",
                }
                self._send_json(200, {"token": token, "user": user})
                return

            if path == "/api/auth/logout":
                token = self._extract_token()
                if token:
                    conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
                    conn.commit()
                self._send_json(200, {"logged_out": True})
                return

            user = self._authenticate(conn)
            if not user:
                return

            if path == "/api/students":
                if not self._require_role(user, ("admin",)):
                    return
                sid = str(data.get("id", "")).strip()
                name = str(data.get("name", "")).strip()
                branch = str(data.get("branch", "")).strip().upper()
                if not sid or not name or not branch:
                    self._send_json(400, {"error": "Fields 'id', 'name', and 'branch' are required."})
                    return
                existing = conn.execute("SELECT id FROM students WHERE id = ?", (sid,)).fetchone()
                conn.execute(
                    "INSERT OR REPLACE INTO students (id, name, branch) VALUES (?, ?, ?)",
                    (sid, name, branch),
                )
                action_label = "Updated" if existing else "Added"
                add_notification(conn, "success", f"Student {action_label}", f"{sid} — {name} ({branch})", user["full_name"])
                conn.commit()
                self._send_json(201, {"student": {"id": sid, "name": name, "branch": branch}, "updated": bool(existing)})

            elif path == "/api/students/bulk":
                if not self._require_role(user, ("admin",)):
                    return
                students = data.get("students", [])
                if not isinstance(students, list) or not students:
                    self._send_json(400, {"error": "Provide a non-empty 'students' list."})
                    return
                cleaned = []
                for item in students:
                    sid = str(item.get("id", "")).strip()
                    name = str(item.get("name", "")).strip()
                    branch = str(item.get("branch", "")).strip().upper()
                    if sid and name and branch:
                        cleaned.append((sid, name, branch))
                conn.executemany(
                    "INSERT OR REPLACE INTO students (id, name, branch) VALUES (?, ?, ?)",
                    cleaned,
                )
                add_notification(conn, "success", "CSV Import Complete", f"Imported/updated {len(cleaned)} student records.", user["full_name"])
                conn.commit()
                self._send_json(201, {"inserted": len(cleaned)})

            elif path == "/api/halls":
                if not self._require_role(user, ("admin",)):
                    return
                room_number = str(data.get("room_number", "")).strip()
                status = str(data.get("status", "available")).strip().lower()
                if status not in ("available", "maintenance"):
                    status = "available"
                room_type = str(data.get("room_type", "Exam Hall")).strip() or "Exam Hall"
                try:
                    rows = int(data.get("rows", 0))
                    columns = int(data.get("columns", 0))
                except (TypeError, ValueError):
                    self._send_json(400, {"error": "'rows' and 'columns' must be integers."})
                    return
                if not room_number or rows <= 0 or columns <= 0:
                    self._send_json(400, {"error": "Provide 'room_number' and positive 'rows'/'columns'."})
                    return
                capacity = rows * columns
                try:
                    cur = conn.execute(
                        "INSERT INTO halls (room_number, rows, columns, total_capacity, status, room_type) VALUES (?, ?, ?, ?, ?, ?)",
                        (room_number, rows, columns, capacity, status, room_type),
                    )
                    add_notification(conn, "success", "Exam Venue Added", f"{room_number} ({room_type}, {rows}x{columns} = {capacity} seats)", user["full_name"])
                    conn.commit()
                    self._send_json(
                        201,
                        {"hall": {"id": cur.lastrowid, "room_number": room_number, "rows": rows, "columns": columns, "total_capacity": capacity, "status": status, "room_type": room_type}},
                    )
                except sqlite3.IntegrityError:
                    self._send_json(409, {"error": f"Hall '{room_number}' already exists."})

            elif path == "/api/schedules":
                if not self._require_role(user, ("admin",)):
                    return
                exam_date = str(data.get("exam_date", "")).strip()
                exam_time = str(data.get("exam_time", "")).strip()
                subject = str(data.get("subject", "")).strip()
                branch = str(data.get("branch", "All Branches")).strip() or "All Branches"
                exam_type = str(data.get("exam_type", "Theory")).strip() or "Theory"
                if exam_type not in ("Theory", "Lab", "Viva", "Competitive"):
                    exam_type = "Theory"
                if not exam_date or not exam_time or not subject:
                    self._send_json(400, {"error": "Fields 'exam_date', 'exam_time', and 'subject' are required."})
                    return
                cur = conn.execute(
                    "INSERT INTO schedules (exam_date, exam_time, subject, branch, exam_type) VALUES (?, ?, ?, ?, ?)",
                    (exam_date, exam_time, subject, branch, exam_type),
                )
                add_notification(conn, "success", "Exam Scheduled", f"[{exam_type}] {subject} ({branch}) on {exam_date} at {exam_time}", user["full_name"])
                conn.commit()
                self._send_json(
                    201,
                    {"schedule": {"id": cur.lastrowid, "exam_date": exam_date, "exam_time": exam_time, "subject": subject, "branch": branch, "exam_type": exam_type}},
                )

            elif path == "/api/seed":
                if not self._require_role(user, ("admin",)):
                    return
                branches = ["CSE", "ECE", "ME", "CIVIL"]
                names = [
                    "Aarav Sharma", "Diya Patel", "Rohan Verma", "Ananya Nair",
                    "Kabir Singh", "Meera Iyer", "Vikram Rao", "Sneha Reddy",
                    "Aditya Joshi", "Pooja Kulkarni", "Arjun Mehta", "Neha Gupta",
                    "Siddharth Das", "Kavya Menon", "Nikhil Tiwari", "Riya Kapoor",
                    "Pranav Bansal", "Ishita Roy", "Karan Malhotra", "Tanvi Deshmukh",
                ]
                sample_students = [
                    (
                        f"2026{branches[i % 4]}{i + 1:03d}",
                        names[i] if i < len(names) else f"Student {i + 1:03d}",
                        branches[i % 4],
                    )
                    for i in range(100)
                ]
                conn.executemany(
                    "INSERT OR REPLACE INTO students (id, name, branch) VALUES (?, ?, ?)",
                    sample_students,
                )
                sample_halls = [
                    ("Hall-101", 4, 5, 20, "available", "Exam Hall"),
                    ("Hall-102", 4, 5, 20, "available", "Exam Hall"),
                    ("Hall-103", 4, 5, 20, "available", "Exam Hall"),
                    ("Hall-104", 4, 5, 20, "available", "Exam Hall"),
                    ("Hall-105", 4, 5, 20, "available", "Exam Hall"),
                    ("Lab-201", 5, 6, 30, "available", "Lab"),
                    ("CBT-Center-202", 5, 6, 30, "available", "CBT Center"),
                    ("Viva-301", 2, 5, 10, "available", "Viva Room"),
                ]
                for room, r, c, cap, st, rtype in sample_halls:
                    conn.execute(
                        "INSERT OR IGNORE INTO halls (room_number, rows, columns, total_capacity, status, room_type) VALUES (?, ?, ?, ?, ?, ?)",
                        (room, r, c, cap, st, rtype),
                    )
                existing_schedule = conn.execute("SELECT id FROM schedules LIMIT 1").fetchone()
                if not existing_schedule:
                    conn.execute(
                        "INSERT INTO schedules (exam_date, exam_time, subject, branch, exam_type) VALUES (?, ?, ?, ?, ?)",
                        ("2026-12-20", "09:30 AM", "Engineering Mathematics", "All Branches", "Theory"),
                    )
                    conn.execute(
                        "INSERT INTO schedules (exam_date, exam_time, subject, branch, exam_type) VALUES (?, ?, ?, ?, ?)",
                        ("2026-12-22", "02:00 PM", "Data Structures Lab", "CSE", "Lab"),
                    )
                    conn.execute(
                        "INSERT INTO schedules (exam_date, exam_time, subject, branch, exam_type) VALUES (?, ?, ?, ?, ?)",
                        ("2026-12-24", "10:00 AM", "Major Project Viva", "ECE", "Viva"),
                    )
                    conn.execute(
                        "INSERT INTO schedules (exam_date, exam_time, subject, branch, exam_type) VALUES (?, ?, ?, ?, ?)",
                        ("2026-12-27", "09:00 AM", "National Competitive Aptitude Test (GATE / JEE)", "All Branches", "Competitive"),
                    )
                add_notification(conn, "info", "Demo Dataset Loaded", "100 candidates, 8 exam venues (170 seats), and Theory/Lab/Viva/Competitive schedules loaded.", user["full_name"])
                conn.commit()
                self._send_json(200, {"message": "Loaded 100 candidates, 8 venues (170 seats), and Theory/Lab/Viva/Competitive schedules."})

            elif path == "/api/allocate":
                if not self._require_role(user, ("admin", "staff")):
                    return
                schedule_id = data.get("schedule_id")
                anti_cheating = bool(data.get("anti_cheating", True))
                avoid_diagonal = bool(data.get("avoid_diagonal", False))
                hall_ids = data.get("hall_ids")
                if not schedule_id:
                    self._send_json(400, {"error": "'schedule_id' is required."})
                    return

                schedule = _row_to_dict(conn.execute("SELECT * FROM schedules WHERE id = ?", (schedule_id,)).fetchone())
                if not schedule:
                    self._send_json(404, {"error": "Schedule not found."})
                    return

                all_students = [_row_to_dict(r) for r in conn.execute("SELECT id, name, branch FROM students").fetchall()]
                eligible_students = filter_students_by_branch(all_students, schedule.get("branch", "All Branches"))

                all_halls = [_row_to_dict(r) for r in conn.execute("SELECT id, room_number, rows, columns, total_capacity, status FROM halls").fetchall()]
                if isinstance(hall_ids, list) and len(hall_ids) > 0:
                    allowed_ids = {int(hid) for hid in hall_ids}
                    selected_halls = [h for h in all_halls if int(h["id"]) in allowed_ids]
                else:
                    selected_halls = all_halls

                # Check hall double-booking for same date + time
                slot_conflicts = conn.execute(
                    """
                    SELECT DISTINCT h.room_number, s.subject
                    FROM allocations a
                    JOIN schedules s ON s.id = a.schedule_id
                    JOIN halls h ON h.id = a.hall_id
                    WHERE s.id != ? AND s.exam_date = ? AND s.exam_time = ?
                    """,
                    (schedule_id, schedule["exam_date"], schedule["exam_time"]),
                ).fetchall()
                selected_rooms = {h["room_number"] for h in selected_halls}
                double_booked = [f"{r['room_number']} (used by {r['subject']})" for r in slot_conflicts if r["room_number"] in selected_rooms]

                result = allocate_seats(eligible_students, selected_halls, anti_cheating=anti_cheating, avoid_diagonal=avoid_diagonal)
                if double_booked:
                    result["warnings"].append("Hall conflict at same date/time: " + ", ".join(double_booked))

                conn.execute("DELETE FROM allocations WHERE schedule_id = ?", (schedule_id,))
                conn.executemany(
                    """
                    INSERT INTO allocations (schedule_id, student_id, hall_id, row_num, col_num, seat_label)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    [
                        (schedule_id, a["student_id"], a["hall_id"], a["row_num"], a["col_num"], a["seat_label"])
                        for a in result["allocations"]
                    ],
                )
                add_notification(
                    conn,
                    "warning" if result["warnings"] else "success",
                    "Seating Plan Generated",
                    f"{schedule['subject']}: seated {result['stats']['assigned']}/{result['stats']['total_students']} students ({result['stats']['adjacency_conflicts']} adjacency conflicts).",
                    user["full_name"],
                )
                conn.commit()
                self._send_json(200, result)

            elif path == "/api/restore":
                if not self._require_role(user, ("admin",)):
                    return
                students = data.get("students", [])
                halls = data.get("halls", [])
                schedules = data.get("schedules", [])
                conn.execute("DELETE FROM allocations")
                conn.execute("DELETE FROM schedules")
                conn.execute("DELETE FROM halls")
                conn.execute("DELETE FROM students")
                for s in students:
                    conn.execute("INSERT OR REPLACE INTO students (id, name, branch) VALUES (?, ?, ?)", (s["id"], s["name"], s["branch"]))
                for h in halls:
                    conn.execute(
                        "INSERT INTO halls (id, room_number, rows, columns, total_capacity, status) VALUES (?, ?, ?, ?, ?, ?)",
                        (h["id"], h["room_number"], h["rows"], h["columns"], h["total_capacity"], h.get("status", "available")),
                    )
                for sc in schedules:
                    conn.execute(
                        "INSERT INTO schedules (id, exam_date, exam_time, subject, branch) VALUES (?, ?, ?, ?, ?)",
                        (sc["id"], sc["exam_date"], sc["exam_time"], sc["subject"], sc.get("branch", "All Branches")),
                    )
                add_notification(conn, "info", "Database Backup Restored", f"Restored {len(students)} students, {len(halls)} halls, {len(schedules)} schedules.", user["full_name"])
                conn.commit()
                self._send_json(200, {"restored": True})

            else:
                self._send_json(404, {"error": "Endpoint not found"})
        finally:
            conn.close()

    def do_PUT(self):
        path = urlparse(self.path).path
        parts = [unquote(p) for p in path.split("/") if p]
        try:
            data = self._read_json_body()
        except json.JSONDecodeError:
            self._send_json(400, {"error": "Invalid JSON body"})
            return

        conn = get_connection()
        try:
            user = self._authenticate(conn)
            if not user:
                return
            if not self._require_role(user, ("admin",)):
                return

            if len(parts) == 3 and parts[:2] == ["api", "students"]:
                sid = parts[2]
                name = str(data.get("name", "")).strip()
                branch = str(data.get("branch", "")).strip().upper()
                if not name or not branch:
                    self._send_json(400, {"error": "'name' and 'branch' are required."})
                    return
                conn.execute("UPDATE students SET name = ?, branch = ? WHERE id = ?", (name, branch, sid))
                conn.commit()
                self._send_json(200, {"student": {"id": sid, "name": name, "branch": branch}})

            elif len(parts) == 3 and parts[:2] == ["api", "halls"]:
                hid = parts[2]
                room_number = str(data.get("room_number", "")).strip()
                rows = int(data.get("rows", 0))
                columns = int(data.get("columns", 0))
                status = str(data.get("status", "available")).strip().lower()
                room_type = str(data.get("room_type", "Exam Hall")).strip() or "Exam Hall"
                if status not in ("available", "maintenance"):
                    status = "available"
                if not room_number or rows <= 0 or columns <= 0:
                    self._send_json(400, {"error": "Valid room_number, rows, columns required."})
                    return
                cap = rows * columns
                conn.execute(
                    "UPDATE halls SET room_number = ?, rows = ?, columns = ?, total_capacity = ?, status = ?, room_type = ? WHERE id = ?",
                    (room_number, rows, columns, cap, status, room_type, hid),
                )
                conn.commit()
                self._send_json(200, {"hall": {"id": int(hid), "room_number": room_number, "rows": rows, "columns": columns, "total_capacity": cap, "status": status, "room_type": room_type}})

            elif len(parts) == 3 and parts[:2] == ["api", "schedules"]:
                sc_id = parts[2]
                exam_date = str(data.get("exam_date", "")).strip()
                exam_time = str(data.get("exam_time", "")).strip()
                subject = str(data.get("subject", "")).strip()
                branch = str(data.get("branch", "All Branches")).strip() or "All Branches"
                exam_type = str(data.get("exam_type", "Theory")).strip() or "Theory"
                if exam_type not in ("Theory", "Lab", "Viva", "Competitive"):
                    exam_type = "Theory"
                conn.execute(
                    "UPDATE schedules SET exam_date = ?, exam_time = ?, subject = ?, branch = ?, exam_type = ? WHERE id = ?",
                    (exam_date, exam_time, subject, branch, exam_type, sc_id),
                )
                conn.commit()
                self._send_json(200, {"schedule": {"id": int(sc_id), "exam_date": exam_date, "exam_time": exam_time, "subject": subject, "branch": branch, "exam_type": exam_type}})

            elif len(parts) == 4 and parts[:2] == ["api", "users"] and parts[3] == "role":
                uid = int(parts[2])
                role = str(data.get("role", "")).strip().lower()
                if role not in ("admin", "staff", "student"):
                    self._send_json(400, {"error": "Role must be admin, staff, or student."})
                    return
                conn.execute("UPDATE users SET role = ? WHERE id = ?", (role, uid))
                add_notification(conn, "info", "User Role Updated", f"User #{uid} role changed to {role}.", user["full_name"])
                conn.commit()
                self._send_json(200, {"updated": True})

            else:
                self._send_json(404, {"error": "Endpoint not found"})
        finally:
            conn.close()

    def do_DELETE(self):
        path = urlparse(self.path).path
        parts = [unquote(p) for p in path.split("/") if p]
        conn = get_connection()
        try:
            user = self._authenticate(conn)
            if not user:
                return
            if not self._require_role(user, ("admin",)):
                return

            if parts == ["api", "students"]:
                conn.execute("DELETE FROM students")
                add_notification(conn, "warning", "All Students Cleared", "Student directory was cleared.", user["full_name"])
                conn.commit()
                self._send_json(200, {"deleted": "all"})
            elif len(parts) == 3 and parts[:2] == ["api", "students"]:
                conn.execute("DELETE FROM students WHERE id = ?", (parts[2],))
                conn.commit()
                self._send_json(200, {"deleted": parts[2]})
            elif len(parts) == 3 and parts[:2] == ["api", "halls"]:
                conn.execute("DELETE FROM halls WHERE id = ?", (parts[2],))
                conn.commit()
                self._send_json(200, {"deleted": parts[2]})
            elif len(parts) == 3 and parts[:2] == ["api", "schedules"]:
                conn.execute("DELETE FROM schedules WHERE id = ?", (parts[2],))
                conn.commit()
                self._send_json(200, {"deleted": parts[2]})
            elif parts == ["api", "notifications"]:
                conn.execute("DELETE FROM notifications")
                conn.commit()
                self._send_json(200, {"cleared": True})
            elif len(parts) == 3 and parts[:2] == ["api", "users"]:
                uid = int(parts[2])
                if uid == user["id"]:
                    self._send_json(400, {"error": "Cannot delete your own active account."})
                    return
                conn.execute("DELETE FROM users WHERE id = ?", (uid,))
                conn.commit()
                self._send_json(200, {"deleted": uid})
            else:
                self._send_json(404, {"error": "Endpoint not found"})
        finally:
            conn.close()


def run_server(host=None, port=None):
    if port is None:
        port = int(os.environ.get("PORT", "5000"))
    if host is None:
        host = os.environ.get("HOST", "0.0.0.0" if "PORT" in os.environ else "127.0.0.1")
    init_db()
    server = ThreadingHTTPServer((host, port), ExamAllocatorHandler)
    print(f"ExamFlow Exam Hall Allocator running at http://{host}:{port}")
    print("Default demo login: admin@examflow.edu / admin123")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
        server.server_close()


if __name__ == "__main__":
    run_server()
