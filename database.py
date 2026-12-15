"""Database setup, password hashing, migrations, and default account seeding for ExamFlow."""

import hashlib
import hmac
import os
import secrets
import sqlite3
from datetime import datetime, timezone

DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "exam_allocator.db")


def get_connection():
    """Return a SQLite connection with dictionary-like Row access."""
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def hash_password(password, salt=None):
    """Hash a password using PBKDF2-HMAC-SHA256 with a random 16-byte salt."""
    if salt is None:
        salt = secrets.token_hex(16)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 100_000)
    return f"{salt}${derived.hex()}"


def verify_password(password, stored_hash):
    """Verify a plaintext password against a stored 'salt$hex' PBKDF2 hash."""
    if "$" not in stored_hash:
        return False
    salt, expected_hex = stored_hash.split("$", 1)
    candidate = hash_password(password, salt=salt).split("$", 1)[1]
    return hmac.compare_digest(candidate, expected_hex)


def _ensure_column(conn, table_name, column_name, column_def):
    """Add a column to an existing SQLite table if it is missing."""
    cols = [r["name"] for r in conn.execute(f"PRAGMA table_info({table_name})").fetchall()]
    if column_name not in cols:
        conn.execute(f"ALTER TABLE {table_name} ADD COLUMN {column_name} {column_def}")


def add_notification(conn, notif_type, title, message, actor="System"):
    """Insert an activity/notification entry into the database."""
    now = datetime.now(timezone.utc).isoformat()
    conn.execute(
        "INSERT INTO notifications (type, title, message, actor, created_at) VALUES (?, ?, ?, ?, ?)",
        (notif_type, title, message, actor, now),
    )


def init_db():
    """Create database tables, apply lightweight migrations, and seed default accounts."""
    conn = get_connection()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                full_name TEXT NOT NULL,
                email TEXT UNIQUE NOT NULL,
                role TEXT NOT NULL DEFAULT 'admin',
                student_id TEXT DEFAULT '',
                password_hash TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS students (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                branch TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS halls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                room_number TEXT UNIQUE NOT NULL,
                rows INTEGER NOT NULL CHECK (rows > 0),
                columns INTEGER NOT NULL CHECK (columns > 0),
                total_capacity INTEGER NOT NULL CHECK (total_capacity > 0),
                status TEXT NOT NULL DEFAULT 'available',
                room_type TEXT NOT NULL DEFAULT 'Exam Hall'
            );

            CREATE TABLE IF NOT EXISTS schedules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                exam_date TEXT NOT NULL,
                exam_time TEXT NOT NULL,
                subject TEXT NOT NULL,
                branch TEXT NOT NULL DEFAULT 'All Branches',
                exam_type TEXT NOT NULL DEFAULT 'Theory'
            );

            CREATE TABLE IF NOT EXISTS allocations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                schedule_id INTEGER NOT NULL,
                student_id TEXT NOT NULL,
                hall_id INTEGER NOT NULL,
                row_num INTEGER NOT NULL,
                col_num INTEGER NOT NULL,
                seat_label TEXT NOT NULL,
                FOREIGN KEY (schedule_id) REFERENCES schedules(id) ON DELETE CASCADE,
                FOREIGN KEY (student_id) REFERENCES students(id) ON DELETE CASCADE,
                FOREIGN KEY (hall_id) REFERENCES halls(id) ON DELETE CASCADE,
                UNIQUE (schedule_id, student_id),
                UNIQUE (schedule_id, hall_id, row_num, col_num)
            );

            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL DEFAULT 'info',
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                actor TEXT NOT NULL DEFAULT 'System',
                created_at TEXT NOT NULL
            );
            """
        )

        # Ensure migrations for databases created by earlier versions.
        _ensure_column(conn, "users", "student_id", "TEXT DEFAULT ''")
        _ensure_column(conn, "halls", "status", "TEXT NOT NULL DEFAULT 'available'")
        _ensure_column(conn, "halls", "room_type", "TEXT NOT NULL DEFAULT 'Exam Hall'")
        _ensure_column(conn, "schedules", "branch", "TEXT NOT NULL DEFAULT 'All Branches'")
        _ensure_column(conn, "schedules", "exam_type", "TEXT NOT NULL DEFAULT 'Theory'")

        default_users = [
            ("Exam Administrator", "admin@examflow.edu", "admin", "", "admin123"),
            ("Exam Administrator", "admin@examhall.edu", "admin", "", "admin123"),
            ("Prof. Meera Nair", "staff@examflow.edu", "staff", "", "staff123"),
            ("Aarav Sharma", "student@examflow.edu", "student", "2026CSE001", "student123"),
        ]
        now = datetime.now(timezone.utc).isoformat()
        for full_name, email, role, student_id, pwd in default_users:
            existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
            if not existing:
                conn.execute(
                    "INSERT INTO users (full_name, email, role, student_id, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                    (full_name, email, role, student_id, hash_password(pwd), now),
                )

        notif_count = conn.execute("SELECT COUNT(*) AS c FROM notifications").fetchone()["c"]
        if notif_count == 0:
            add_notification(
                conn,
                "info",
                "ExamFlow System Ready",
                "Central SQLite database initialized with role-based access control.",
                "System",
            )
        conn.commit()
    finally:
        conn.close()
