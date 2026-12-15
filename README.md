# ExamFlow — Exam Hall Allocator (Final Full-Stack Website)

A complete full-stack **Exam Hall Allocator** web application built for **both College / University Examinations (Theory, Lab, Viva)** and **Competitive / Entrance Examinations (GATE, JEE, NEET, UPSC, SSC, CBT & OMR Centers)**.

## Main System Modules

1. **Login & Registration (First Screen)** — Role-Based Access Control (`Admin`, `Staff / Invigilator`, `Student`), PBKDF2 password hashing, Create Account, and Quick Demo Logins.
2. **Dashboard** — Live KPIs (`Total Students`, `Exam Venues`, `Total Seat Capacity`, **`Remaining Seats`**, `Exam Schedules`), **Remaining Seats Overview** with per-venue availability bars, the **4-Step Working Process** (`Upload student data → Add available halls → Enter exam schedule → Generate seating plan`), Branch/Stream distribution, and Recent Notifications.
3. **Student Management** — Add, edit, and remove candidates (`ID`, `Name`, `Branch / Exam Stream / Paper Code`), CSV import (`id,name,branch`), downloadable sample CSV, search, and stream filter.
4. **Exam Halls** — Configure rooms and venues (`Exam Hall`, `Lab`, `CBT Center`, `Viva Room`) with automatic `Rows × Columns` capacity calculation, availability status (`Available` / `Maintenance`), and mini layout previews.
5. **Exam Schedule** — Create, edit, and filter schedules by Exam Type (`Theory`, `Lab`, `Viva`, `Competitive`) with `Exam Date`, `Exam Time`, `Subject`, and `Branch / Stream`.
6. **Seat Allocation** — Select schedule, choose or auto-match venues (`Match Exam Type`), run pre-allocation capacity checks, and execute anti-cheating / automatic jumbling allocation (with optional diagonal separation) and hall double-booking checks.
7. **Seating Plan** — Interactive room-by-room visual seat grids, Room-Wise Door Notice summary (with remaining seats per room), Student/Room/Stream search highlighting, Master Seating Plan table, **Export CSV**, and **Print / Save PDF**.
8. **Reports & Conflicts** — Automatic Conflict Checker (capacity deficits, timetable clashes, hall double-bookings, pending allocations), Activity Notifications log, Central Database JSON Backup & Restore, and User Role Management.

## Demo Accounts

- **Admin:** `admin@examflow.edu` / `admin123` (or `admin@examhall.edu` / `admin123`)
- **Staff / Invigilator:** `staff@examflow.edu` / `staff123`
- **Student:** `student@examflow.edu` / `student123`

## How to Run

### Windows (Instant One-Click / Zero Extra Dependencies)
Double-click `start_server.bat` or run:
```powershell
.\backend\ExamFlowServer.exe 5000
```
Then open `http://127.0.0.1:5000` in your browser.

### Python + SQLite Mode (if Python 3 is installed)
```powershell
python backend/server.py
```
Then open `http://127.0.0.1:5000` in your browser.
