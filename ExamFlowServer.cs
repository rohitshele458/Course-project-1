using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace ExamFlowServer
{
    public class UserRecord
    {
        public int id { get; set; }
        public string full_name { get; set; }
        public string email { get; set; }
        public string role { get; set; }
        public string student_id { get; set; }
        public string password_hash { get; set; }
        public string created_at { get; set; }
    }

    public class SessionRecord
    {
        public string token { get; set; }
        public int user_id { get; set; }
        public string created_at { get; set; }
    }

    public class StudentRecord
    {
        public string id { get; set; }
        public string name { get; set; }
        public string branch { get; set; }
    }

    public class HallRecord
    {
        public int id { get; set; }
        public string room_number { get; set; }
        public int rows { get; set; }
        public int columns { get; set; }
        public int total_capacity { get; set; }
        public string status { get; set; }
        public string room_type { get; set; }
    }

    public class ScheduleRecord
    {
        public int id { get; set; }
        public string exam_date { get; set; }
        public string exam_time { get; set; }
        public string subject { get; set; }
        public string branch { get; set; }
        public string exam_type { get; set; }
    }

    public class AllocationRecord
    {
        public int id { get; set; }
        public int schedule_id { get; set; }
        public string student_id { get; set; }
        public string student_name { get; set; }
        public string branch { get; set; }
        public int hall_id { get; set; }
        public string room_number { get; set; }
        public int rows { get; set; }
        public int columns { get; set; }
        public int row_num { get; set; }
        public int col_num { get; set; }
        public string seat_label { get; set; }
    }

    public class NotificationRecord
    {
        public int id { get; set; }
        public string type { get; set; }
        public string title { get; set; }
        public string message { get; set; }
        public string actor { get; set; }
        public string created_at { get; set; }
    }

    public class DatabaseStore
    {
        public List<UserRecord> users { get; set; }
        public List<SessionRecord> sessions { get; set; }
        public List<StudentRecord> students { get; set; }
        public List<HallRecord> halls { get; set; }
        public List<ScheduleRecord> schedules { get; set; }
        public List<AllocationRecord> allocations { get; set; }
        public List<NotificationRecord> notifications { get; set; }
        public int nextUserId { get; set; }
        public int nextHallId { get; set; }
        public int nextScheduleId { get; set; }
        public int nextAllocationId { get; set; }
        public int nextNotificationId { get; set; }

        public DatabaseStore()
        {
            users = new List<UserRecord>();
            sessions = new List<SessionRecord>();
            students = new List<StudentRecord>();
            halls = new List<HallRecord>();
            schedules = new List<ScheduleRecord>();
            allocations = new List<AllocationRecord>();
            notifications = new List<NotificationRecord>();
            nextUserId = 1;
            nextHallId = 1;
            nextScheduleId = 1;
            nextAllocationId = 1;
            nextNotificationId = 1;
        }
    }

    public class SimpleRequest
    {
        public string HttpMethod { get; set; }
        public string Path { get; set; }
        public Dictionary<string, string> Query { get; set; }
        public Dictionary<string, string> Headers { get; set; }
        public string Body { get; set; }
    }

    public class SimpleResponse
    {
        public NetworkStream Stream { get; set; }
        public bool Sent { get; set; }
    }

    class Program
    {
        private static readonly object DbLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 67108864 };
        private static string BaseDir;
        private static string FrontendDir;
        private static string DbFile;
        private static DatabaseStore Store;

        static void Main(string[] args)
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            BaseDir = Directory.GetParent(exeDir).FullName;
            if (!Directory.Exists(Path.Combine(BaseDir, "frontend")))
            {
                BaseDir = Directory.GetCurrentDirectory();
            }
            FrontendDir = Path.Combine(BaseDir, "frontend");
            DbFile = Path.Combine(BaseDir, "backend", "examflow_db.json");

            int port = 5000;
            if (args.Length > 0)
            {
                int parsed;
                if (int.TryParse(args[0], out parsed)) port = parsed;
            }

            InitDb();

            TcpListener listener = new TcpListener(IPAddress.Loopback, port);
            listener.Start();

            Console.WriteLine(string.Format("ExamFlow Exam Hall Allocator running at http://127.0.0.1:{0}/", port));
            Console.WriteLine("Default demo login: admin@examflow.edu / admin123");
            Console.WriteLine("Frontend directory: " + FrontendDir);
            Console.WriteLine("Central database: " + DbFile);

            while (true)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(HandleClient, client);
                }
                catch (Exception ex)
                {
                    Console.WriteLine("Listener error: " + ex.Message);
                    break;
                }
            }
        }

        private static string HashPassword(string password, string saltHex)
        {
            if (string.IsNullOrEmpty(saltHex))
            {
                byte[] saltBytes = new byte[16];
                using (var rng = new RNGCryptoServiceProvider())
                {
                    rng.GetBytes(saltBytes);
                }
                saltHex = BitConverter.ToString(saltBytes).Replace("-", "").ToLowerInvariant();
            }
            byte[] salt = Encoding.UTF8.GetBytes(saltHex);
            using (var pbkdf2 = new Rfc2898DeriveBytes(password, salt, 50000))
            {
                byte[] derived = pbkdf2.GetBytes(32);
                string hex = BitConverter.ToString(derived).Replace("-", "").ToLowerInvariant();
                return saltHex + "$" + hex;
            }
        }

        private static bool VerifyPassword(string password, string stored)
        {
            if (string.IsNullOrEmpty(stored) || !stored.Contains("$")) return false;
            string[] parts = stored.Split(new[] { '$' }, 2);
            string candidate = HashPassword(password, parts[0]);
            return string.Equals(candidate, stored, StringComparison.OrdinalIgnoreCase);
        }

        private static string NewToken()
        {
            byte[] bytes = new byte[24];
            using (var rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(bytes);
            }
            return Convert.ToBase64String(bytes).Replace("+", "-").Replace("/", "_").TrimEnd('=');
        }

        private static void SaveDb()
        {
            string dir = Path.GetDirectoryName(DbFile);
            if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(DbFile, Json.Serialize(Store), Encoding.UTF8);
        }

        private static void AddNotification(string type, string title, string message, string actor)
        {
            Store.notifications.Add(new NotificationRecord
            {
                id = Store.nextNotificationId++,
                type = type ?? "info",
                title = title ?? "",
                message = message ?? "",
                actor = actor ?? "System",
                created_at = DateTime.UtcNow.ToString("o")
            });
            if (Store.notifications.Count > 200)
            {
                Store.notifications.RemoveRange(0, Store.notifications.Count - 200);
            }
        }

        private static void InitDb()
        {
            lock (DbLock)
            {
                if (File.Exists(DbFile))
                {
                    try
                    {
                        string raw = File.ReadAllText(DbFile, Encoding.UTF8);
                        Store = Json.Deserialize<DatabaseStore>(raw) ?? new DatabaseStore();
                    }
                    catch
                    {
                        Store = new DatabaseStore();
                    }
                }
                else
                {
                    Store = new DatabaseStore();
                }

                if (Store.users == null) Store.users = new List<UserRecord>();
                if (Store.sessions == null) Store.sessions = new List<SessionRecord>();
                if (Store.students == null) Store.students = new List<StudentRecord>();
                if (Store.halls == null) Store.halls = new List<HallRecord>();
                if (Store.schedules == null) Store.schedules = new List<ScheduleRecord>();
                if (Store.allocations == null) Store.allocations = new List<AllocationRecord>();
                if (Store.notifications == null) Store.notifications = new List<NotificationRecord>();
                foreach (var h in Store.halls) { if (string.IsNullOrEmpty(h.room_type)) h.room_type = "Exam Hall"; }
                foreach (var s in Store.schedules) { if (string.IsNullOrEmpty(s.exam_type)) s.exam_type = "Theory"; }

                SeedUserIfMissing("Exam Administrator", "admin@examflow.edu", "admin", "", "admin123");
                SeedUserIfMissing("Exam Administrator", "admin@examhall.edu", "admin", "", "admin123");
                SeedUserIfMissing("Prof. Meera Nair", "staff@examflow.edu", "staff", "", "staff123");
                SeedUserIfMissing("Aarav Sharma", "student@examflow.edu", "student", "2026CSE001", "student123");

                if (Store.notifications.Count == 0)
                {
                    AddNotification("info", "ExamFlow System Ready", "Central database initialized with role-based access control.", "System");
                }
                SaveDb();
            }
        }

        private static void SeedUserIfMissing(string fullName, string email, string role, string studentId, string password)
        {
            if (!Store.users.Any(u => string.Equals(u.email, email, StringComparison.OrdinalIgnoreCase)))
            {
                Store.users.Add(new UserRecord
                {
                    id = Store.nextUserId++,
                    full_name = fullName,
                    email = email,
                    role = role,
                    student_id = studentId ?? "",
                    password_hash = HashPassword(password, null),
                    created_at = DateTime.UtcNow.ToString("o")
                });
            }
        }

        private static string ReasonPhrase(int code)
        {
            if (code == 200) return "OK";
            if (code == 201) return "Created";
            if (code == 204) return "No Content";
            if (code == 400) return "Bad Request";
            if (code == 401) return "Unauthorized";
            if (code == 403) return "Forbidden";
            if (code == 404) return "Not Found";
            if (code == 405) return "Method Not Allowed";
            if (code == 409) return "Conflict";
            return "Internal Server Error";
        }

        private static void WriteHttpResponse(SimpleResponse resp, int statusCode, string contentType, byte[] body, string extraHeaders)
        {
            if (resp.Sent) return;
            resp.Sent = true;
            byte[] data = body ?? new byte[0];
            var sb = new StringBuilder();
            sb.AppendFormat("HTTP/1.1 {0} {1}\r\n", statusCode, ReasonPhrase(statusCode));
            sb.AppendFormat("Content-Type: {0}\r\n", contentType);
            sb.AppendFormat("Content-Length: {0}\r\n", data.Length);
            sb.Append("Access-Control-Allow-Origin: *\r\n");
            sb.Append("Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n");
            sb.Append("Access-Control-Allow-Headers: Content-Type, Authorization\r\n");
            sb.Append("Connection: close\r\n");
            if (!string.IsNullOrEmpty(extraHeaders)) sb.Append(extraHeaders);
            sb.Append("\r\n");
            byte[] headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
            resp.Stream.Write(headerBytes, 0, headerBytes.Length);
            if (data.Length > 0) resp.Stream.Write(data, 0, data.Length);
            resp.Stream.Flush();
        }

        private static void SendJson(SimpleResponse resp, int statusCode, object payload)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(Json.Serialize(payload));
            WriteHttpResponse(resp, statusCode, "application/json; charset=utf-8", bytes, null);
        }

        private static Dictionary<string, object> ReadJsonBody(SimpleRequest req)
        {
            if (string.IsNullOrWhiteSpace(req.Body)) return new Dictionary<string, object>();
            return Json.Deserialize<Dictionary<string, object>>(req.Body) ?? new Dictionary<string, object>();
        }

        private static string GetString(Dictionary<string, object> dict, string key, string fallback)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToString(val);
            }
            return fallback;
        }

        private static int GetInt(Dictionary<string, object> dict, string key, int fallback)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                int parsed;
                if (int.TryParse(Convert.ToString(val), out parsed)) return parsed;
            }
            return fallback;
        }

        private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                bool parsed;
                if (bool.TryParse(Convert.ToString(val), out parsed)) return parsed;
            }
            return fallback;
        }

        private static string ExtractToken(SimpleRequest req)
        {
            string auth;
            if (req.Headers.TryGetValue("authorization", out auth) && !string.IsNullOrEmpty(auth) && auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                return auth.Substring(7).Trim();
            }
            string qToken;
            if (req.Query.TryGetValue("token", out qToken) && !string.IsNullOrEmpty(qToken)) return qToken;
            return null;
        }

        private static UserRecord Authenticate(SimpleRequest req, SimpleResponse resp)
        {
            string token = ExtractToken(req);
            if (string.IsNullOrEmpty(token))
            {
                SendJson(resp, 401, new { error = "Authentication required. Please log in." });
                return null;
            }
            SessionRecord sess = Store.sessions.FirstOrDefault(s => s.token == token);
            if (sess == null)
            {
                SendJson(resp, 401, new { error = "Session expired or invalid. Please log in again." });
                return null;
            }
            UserRecord user = Store.users.FirstOrDefault(u => u.id == sess.user_id);
            if (user == null)
            {
                SendJson(resp, 401, new { error = "User not found." });
                return null;
            }
            return user;
        }

        private static object SanitizeUser(UserRecord u)
        {
            return new
            {
                id = u.id,
                full_name = u.full_name,
                email = u.email,
                role = u.role,
                student_id = u.student_id ?? "",
                created_at = u.created_at
            };
        }

        private static List<StudentRecord> FilterStudentsByBranch(List<StudentRecord> students, string scheduleBranch)
        {
            if (string.IsNullOrWhiteSpace(scheduleBranch)) return new List<StudentRecord>(students);
            string raw = scheduleBranch.Trim();
            if (string.Equals(raw, "all", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(raw, "all branches", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(raw, "all branch", StringComparison.OrdinalIgnoreCase))
            {
                return new List<StudentRecord>(students);
            }
            var allowed = new HashSet<string>(
                raw.Split(',').Select(b => b.Trim().ToUpperInvariant()).Where(b => b.Length > 0)
            );
            if (allowed.Count == 0 || allowed.Contains("ALL") || allowed.Contains("ALL BRANCHES"))
            {
                return new List<StudentRecord>(students);
            }
            return students.Where(s => allowed.Contains((s.branch ?? "").Trim().ToUpperInvariant())).ToList();
        }

        private static Dictionary<string, object> AllocateSeats(List<StudentRecord> students, List<HallRecord> halls, bool antiCheating, bool avoidDiagonal)
        {
            var usableHalls = halls.Where(h => !string.Equals(h.status ?? "available", "maintenance", StringComparison.OrdinalIgnoreCase))
                .OrderBy(h => h.room_number, StringComparer.OrdinalIgnoreCase)
                .ToList();
            int totalCapacity = usableHalls.Sum(h => h.rows * h.columns);
            var warnings = new List<string>();
            var allocations = new List<AllocationRecord>();

            if (students.Count == 0)
            {
                warnings.Add("No eligible students found for this exam branch.");
                return new Dictionary<string, object>
                {
                    { "allocations", allocations },
                    { "unassigned", new List<StudentRecord>() },
                    { "warnings", warnings },
                    { "stats", new { total_students = 0, total_capacity = totalCapacity, assigned = 0, unassigned = 0, adjacency_conflicts = 0, halls_used = 0 } }
                };
            }

            if (usableHalls.Count == 0)
            {
                warnings.Add("No available exam halls selected or configured.");
                return new Dictionary<string, object>
                {
                    { "allocations", allocations },
                    { "unassigned", students },
                    { "warnings", warnings },
                    { "stats", new { total_students = students.Count, total_capacity = 0, assigned = 0, unassigned = students.Count, adjacency_conflicts = 0, halls_used = 0 } }
                };
            }

            var branchQueues = new Dictionary<string, Queue<StudentRecord>>();
            foreach (var st in students.OrderBy(s => (s.branch ?? "").ToUpperInvariant()).ThenBy(s => s.id))
            {
                string key = (st.branch ?? "").Trim().ToUpperInvariant();
                if (!branchQueues.ContainsKey(key)) branchQueues[key] = new Queue<StudentRecord>();
                branchQueues[key].Enqueue(st);
            }

            int adjacencyConflicts = 0;
            var hallsUsed = new HashSet<string>();

            foreach (var hall in usableHalls)
            {
                string[,] grid = new string[hall.rows, hall.columns];
                for (int r = 0; r < hall.rows; r++)
                {
                    for (int c = 0; c < hall.columns; c++)
                    {
                        var available = branchQueues.Where(kv => kv.Value.Count > 0).Select(kv => kv.Key).ToList();
                        if (available.Count == 0) break;

                        var forbidden = new HashSet<string>();
                        if (antiCheating)
                        {
                            if (c > 0 && grid[r, c - 1] != null) forbidden.Add(grid[r, c - 1]);
                            if (r > 0 && grid[r - 1, c] != null) forbidden.Add(grid[r - 1, c]);
                            if (avoidDiagonal && r > 0)
                            {
                                if (c > 0 && grid[r - 1, c - 1] != null) forbidden.Add(grid[r - 1, c - 1]);
                                if (c + 1 < hall.columns && grid[r - 1, c + 1] != null) forbidden.Add(grid[r - 1, c + 1]);
                            }
                        }

                        var valid = available.Where(b => !forbidden.Contains(b)).ToList();
                        var pool = valid.Count > 0 ? valid : available;
                        if (valid.Count == 0 && antiCheating) adjacencyConflicts++;

                        string chosen = pool.OrderByDescending(b => branchQueues[b].Count).First();
                        StudentRecord student = branchQueues[chosen].Dequeue();
                        grid[r, c] = chosen;
                        hallsUsed.Add(hall.room_number);

                        allocations.Add(new AllocationRecord
                        {
                            id = 0,
                            schedule_id = 0,
                            student_id = student.id,
                            student_name = student.name,
                            branch = student.branch,
                            hall_id = hall.id,
                            room_number = hall.room_number,
                            rows = hall.rows,
                            columns = hall.columns,
                            row_num = r + 1,
                            col_num = c + 1,
                            seat_label = string.Format("R{0}-C{1}", r + 1, c + 1)
                        });
                    }
                }
            }

            var unassigned = new List<StudentRecord>();
            foreach (var q in branchQueues.Values)
            {
                while (q.Count > 0) unassigned.Add(q.Dequeue());
            }

            if (unassigned.Count > 0)
            {
                warnings.Add(string.Format("Insufficient capacity: {0} student(s) could not be seated (Eligible students: {1}, Available seats: {2}).", unassigned.Count, students.Count, totalCapacity));
            }
            if (adjacencyConflicts > 0)
            {
                warnings.Add(string.Format("{0} seat(s) had unavoidable same-branch neighbors because one branch had significantly more students than others.", adjacencyConflicts));
            }

            return new Dictionary<string, object>
            {
                { "allocations", allocations },
                { "unassigned", unassigned },
                { "warnings", warnings },
                { "stats", new { total_students = students.Count, total_capacity = totalCapacity, assigned = allocations.Count, unassigned = unassigned.Count, adjacency_conflicts = adjacencyConflicts, halls_used = hallsUsed.Count } }
            };
        }

        private static List<object> AnalyzeConflicts()
        {
            var conflicts = new List<object>();
            var availableHalls = Store.halls.Where(h => !string.Equals(h.status ?? "available", "maintenance", StringComparison.OrdinalIgnoreCase)).ToList();
            int totalCapacity = availableHalls.Sum(h => h.rows * h.columns);

            foreach (var sc in Store.schedules)
            {
                var eligible = FilterStudentsByBranch(Store.students, sc.branch);
                if (eligible.Count > totalCapacity)
                {
                    conflicts.Add(new
                    {
                        severity = "error",
                        category = "Capacity Deficit",
                        title = string.Format("{0} ({1})", sc.subject, sc.exam_date),
                        detail = string.Format("{0} eligible students exceed total available hall capacity ({1} seats).", eligible.Count, totalCapacity)
                    });
                }
            }

            var bySlot = Store.schedules.GroupBy(s => (s.exam_date + " " + s.exam_time).Trim()).ToList();
            foreach (var group in bySlot)
            {
                var list = group.ToList();
                if (list.Count > 1)
                {
                    for (int i = 0; i < list.Count; i++)
                    {
                        for (int j = i + 1; j < list.Count; j++)
                        {
                            var e1 = new HashSet<string>(FilterStudentsByBranch(Store.students, list[i].branch).Select(s => s.id));
                            var e2 = FilterStudentsByBranch(Store.students, list[j].branch).Select(s => s.id);
                            int overlap = e2.Count(id => e1.Contains(id));
                            if (overlap > 0)
                            {
                                conflicts.Add(new
                                {
                                    severity = "error",
                                    category = "Student Timetable Clash",
                                    title = string.Format("{0}: {1} vs {2}", group.Key, list[i].subject, list[j].subject),
                                    detail = string.Format("{0} student(s) are scheduled for two exams at the exact same date & time.", overlap)
                                });
                            }
                        }
                    }

                    var hallUsage = new Dictionary<string, List<string>>();
                    foreach (var sc in list)
                    {
                        var rooms = Store.allocations.Where(a => a.schedule_id == sc.id).Select(a => a.room_number).Distinct();
                        foreach (var room in rooms)
                        {
                            if (!hallUsage.ContainsKey(room)) hallUsage[room] = new List<string>();
                            hallUsage[room].Add(sc.subject);
                        }
                    }
                    foreach (var kv in hallUsage)
                    {
                        if (kv.Value.Count > 1)
                        {
                            conflicts.Add(new
                            {
                                severity = "error",
                                category = "Hall Double-Booking",
                                title = string.Format("{0} at {1}", kv.Key, group.Key),
                                detail = string.Format("Hall {0} is allocated simultaneously to: {1}.", kv.Key, string.Join(", ", kv.Value))
                            });
                        }
                    }
                }
            }

            foreach (var sc in Store.schedules)
            {
                var eligible = FilterStudentsByBranch(Store.students, sc.branch);
                int assignedCount = Store.allocations.Count(a => a.schedule_id == sc.id);
                if (eligible.Count > 0 && assignedCount == 0)
                {
                    conflicts.Add(new
                    {
                        severity = "warning",
                        category = "Pending Allocation",
                        title = string.Format("{0} ({1})", sc.subject, sc.exam_date),
                        detail = string.Format("Seating plan has not been generated yet for {0} eligible student(s).", eligible.Count)
                    });
                }
                else if (eligible.Count > 0 && assignedCount < eligible.Count)
                {
                    conflicts.Add(new
                    {
                        severity = "warning",
                        category = "Unassigned Students",
                        title = string.Format("{0} ({1})", sc.subject, sc.exam_date),
                        detail = string.Format("{0} of {1} eligible student(s) do not have seats.", eligible.Count - assignedCount, eligible.Count)
                    });
                }
            }

            return conflicts;
        }

        private static string CsvEscape(string s)
        {
            string val = s ?? "";
            if (val.Contains(",") || val.Contains("\"") || val.Contains("\n"))
            {
                return "\"" + val.Replace("\"", "\"\"") + "\"";
            }
            return val;
        }

        private static void ServeStatic(string path, SimpleResponse resp)
        {
            string rel = (path == "/" || string.IsNullOrEmpty(path)) ? "index.html" : path.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
            string fullPath = Path.GetFullPath(Path.Combine(FrontendDir, rel));
            if (!fullPath.StartsWith(Path.GetFullPath(FrontendDir), StringComparison.OrdinalIgnoreCase) || !File.Exists(fullPath))
            {
                WriteHttpResponse(resp, 404, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("File not found"), null);
                return;
            }

            string ext = Path.GetExtension(fullPath).ToLowerInvariant();
            string mime = "application/octet-stream";
            if (ext == ".html") mime = "text/html; charset=utf-8";
            else if (ext == ".css") mime = "text/css; charset=utf-8";
            else if (ext == ".js") mime = "application/javascript; charset=utf-8";
            else if (ext == ".csv") mime = "text/csv; charset=utf-8";
            else if (ext == ".svg") mime = "image/svg+xml";
            else if (ext == ".png") mime = "image/png";

            byte[] content = File.ReadAllBytes(fullPath);
            WriteHttpResponse(resp, 200, mime, content, "Cache-Control: no-store\r\n");
        }

        private static SimpleRequest ParseHttpRequest(NetworkStream stream)
        {
            var ms = new MemoryStream();
            byte[] buf = new byte[4096];
            int headerEnd = -1;
            byte[] raw = null;
            while (true)
            {
                int read = stream.Read(buf, 0, buf.Length);
                if (read <= 0) break;
                ms.Write(buf, 0, read);
                raw = ms.ToArray();
                headerEnd = FindHeaderEnd(raw);
                if (headerEnd >= 0) break;
                if (raw.Length > 65536) break;
            }
            if (raw == null || headerEnd < 0) return null;

            string headerText = Encoding.ASCII.GetString(raw, 0, headerEnd);
            string[] lines = headerText.Split(new[] { "\r\n" }, StringSplitOptions.None);
            if (lines.Length == 0) return null;
            string[] firstLine = lines[0].Split(' ');
            if (firstLine.Length < 2) return null;

            string method = firstLine[0].ToUpperInvariant();
            string rawTarget = firstLine[1];
            string path = rawTarget;
            var query = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            int qIdx = rawTarget.IndexOf('?');
            if (qIdx >= 0)
            {
                path = rawTarget.Substring(0, qIdx);
                string qs = rawTarget.Substring(qIdx + 1);
                foreach (var pair in qs.Split('&'))
                {
                    if (string.IsNullOrEmpty(pair)) continue;
                    string[] kv = pair.Split(new[] { '=' }, 2);
                    string k = Uri.UnescapeDataString(kv[0].Replace('+', ' '));
                    string v = kv.Length > 1 ? Uri.UnescapeDataString(kv[1].Replace('+', ' ')) : "";
                    query[k] = v;
                }
            }

            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < lines.Length; i++)
            {
                int colon = lines[i].IndexOf(':');
                if (colon > 0)
                {
                    headers[lines[i].Substring(0, colon).Trim().ToLowerInvariant()] = lines[i].Substring(colon + 1).Trim();
                }
            }

            int contentLength = 0;
            string clStr;
            if (headers.TryGetValue("content-length", out clStr)) int.TryParse(clStr, out contentLength);

            int bodyOffset = headerEnd + 4;
            int alreadyHave = raw.Length - bodyOffset;
            while (alreadyHave < contentLength)
            {
                int read = stream.Read(buf, 0, Math.Min(buf.Length, contentLength - alreadyHave));
                if (read <= 0) break;
                ms.Write(buf, 0, read);
                alreadyHave += read;
            }

            byte[] allBytes = ms.ToArray();
            string body = "";
            if (contentLength > 0 && allBytes.Length >= bodyOffset)
            {
                int len = Math.Min(contentLength, allBytes.Length - bodyOffset);
                body = Encoding.UTF8.GetString(allBytes, bodyOffset, len);
            }

            return new SimpleRequest { HttpMethod = method, Path = path, Query = query, Headers = headers, Body = body };
        }

        private static int FindHeaderEnd(byte[] data)
        {
            for (int i = 0; i <= data.Length - 4; i++)
            {
                if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10) return i;
            }
            return -1;
        }

        private static void HandleClient(object state)
        {
            var client = (TcpClient)state;
            try
            {
                client.ReceiveTimeout = 15000;
                client.SendTimeout = 15000;
                using (client)
                using (NetworkStream stream = client.GetStream())
                {
                    var req = ParseHttpRequest(stream);
                    if (req == null) return;
                    var resp = new SimpleResponse { Stream = stream };
                    HandleRequest(req, resp);
                }
            }
            catch { }
        }

        private static void HandleRequest(SimpleRequest req, SimpleResponse resp)
        {
            string path = req.Path;
            string method = req.HttpMethod;

            try
            {
                if (method == "OPTIONS")
                {
                    WriteHttpResponse(resp, 204, "text/plain", new byte[0], null);
                    return;
                }

                if (!path.StartsWith("/api/"))
                {
                    ServeStatic(path, resp);
                    return;
                }

                lock (DbLock)
                {
                    if (method == "GET" && path == "/api/health")
                    {
                        SendJson(resp, 200, new { status = "ok", backend = "dotnet-central-db", app = "ExamFlow" });
                        return;
                    }

                    if (method == "POST" && path == "/api/auth/login")
                    {
                        var body = ReadJsonBody(req);
                        string email = GetString(body, "email", "").Trim().ToLowerInvariant();
                        string password = GetString(body, "password", "");
                        var user = Store.users.FirstOrDefault(u => string.Equals(u.email, email, StringComparison.OrdinalIgnoreCase));
                        if (user == null || !VerifyPassword(password, user.password_hash))
                        {
                            SendJson(resp, 401, new { error = "Invalid email or password." });
                            return;
                        }
                        string token = NewToken();
                        Store.sessions.Add(new SessionRecord { token = token, user_id = user.id, created_at = DateTime.UtcNow.ToString("o") });
                        SaveDb();
                        SendJson(resp, 200, new { token = token, user = SanitizeUser(user) });
                        return;
                    }

                    if (method == "POST" && path == "/api/auth/register")
                    {
                        var body = ReadJsonBody(req);
                        string fullName = GetString(body, "full_name", "").Trim();
                        string email = GetString(body, "email", "").Trim().ToLowerInvariant();
                        string password = GetString(body, "password", "");
                        string role = GetString(body, "role", "staff").Trim().ToLowerInvariant();
                        string studentId = GetString(body, "student_id", "").Trim();
                        if (role != "admin" && role != "staff" && role != "student") role = "staff";

                        if (string.IsNullOrEmpty(fullName) || string.IsNullOrEmpty(email) || !email.Contains("@"))
                        {
                            SendJson(resp, 400, new { error = "Valid full name and email are required." });
                            return;
                        }
                        if (password.Length < 6)
                        {
                            SendJson(resp, 400, new { error = "Password must be at least 6 characters." });
                            return;
                        }
                        if (role == "student" && string.IsNullOrEmpty(studentId))
                        {
                            SendJson(resp, 400, new { error = "Student Roll / ID is required for student accounts." });
                            return;
                        }
                        if (Store.users.Any(u => string.Equals(u.email, email, StringComparison.OrdinalIgnoreCase)))
                        {
                            SendJson(resp, 409, new { error = "An account with this email already exists." });
                            return;
                        }

                        var newUser = new UserRecord
                        {
                            id = Store.nextUserId++,
                            full_name = fullName,
                            email = email,
                            role = role,
                            student_id = studentId,
                            password_hash = HashPassword(password, null),
                            created_at = DateTime.UtcNow.ToString("o")
                        };
                        Store.users.Add(newUser);
                        string token = NewToken();
                        Store.sessions.Add(new SessionRecord { token = token, user_id = newUser.id, created_at = DateTime.UtcNow.ToString("o") });
                        AddNotification("info", "New User Registered", string.Format("{0} ({1}) joined ExamFlow.", fullName, role), email);
                        SaveDb();
                        SendJson(resp, 201, new { token = token, user = SanitizeUser(newUser) });
                        return;
                    }

                    if (method == "POST" && path == "/api/auth/logout")
                    {
                        string token = ExtractToken(req);
                        if (!string.IsNullOrEmpty(token))
                        {
                            Store.sessions.RemoveAll(s => s.token == token);
                            SaveDb();
                        }
                        SendJson(resp, 200, new { logged_out = true });
                        return;
                    }

                    // Authenticated endpoints
                    var authUser = Authenticate(req, resp);
                    if (authUser == null) return;

                    if (method == "GET")
                    {
                        if (path == "/api/auth/me")
                        {
                            SendJson(resp, 200, new { user = SanitizeUser(authUser) });
                        }
                        else if (path == "/api/students")
                        {
                            if (authUser.role == "student")
                            {
                                string mySid = (authUser.student_id ?? "").Trim();
                                var mine = string.IsNullOrEmpty(mySid)
                                    ? new List<StudentRecord>()
                                    : Store.students.Where(s => string.Equals(s.id, mySid, StringComparison.OrdinalIgnoreCase)).ToList();
                                SendJson(resp, 200, new { students = mine });
                            }
                            else
                            {
                                var list = Store.students.OrderBy(s => s.branch).ThenBy(s => s.id).ToList();
                                SendJson(resp, 200, new { students = list });
                            }
                        }
                        else if (path == "/api/halls")
                        {
                            if (authUser.role == "student")
                            {
                                string mySid = (authUser.student_id ?? "").Trim();
                                var myHallIds = string.IsNullOrEmpty(mySid)
                                    ? new HashSet<int>()
                                    : new HashSet<int>(Store.allocations
                                        .Where(a => string.Equals(a.student_id, mySid, StringComparison.OrdinalIgnoreCase))
                                        .Select(a => a.hall_id));
                                var mine = Store.halls.Where(h => myHallIds.Contains(h.id)).OrderBy(h => h.room_number).ToList();
                                SendJson(resp, 200, new { halls = mine });
                            }
                            else
                            {
                                var list = Store.halls.OrderBy(h => h.room_number).ToList();
                                SendJson(resp, 200, new { halls = list });
                            }
                        }
                        else if (path == "/api/schedules")
                        {
                            var list = Store.schedules.OrderBy(s => s.exam_date).ThenBy(s => s.exam_time).ToList();
                            SendJson(resp, 200, new { schedules = list });
                        }
                        else if (path == "/api/allocations")
                        {
                            string sidStr;
                            req.Query.TryGetValue("schedule_id", out sidStr);
                            IEnumerable<AllocationRecord> query = Store.allocations;
                            if (authUser.role == "student")
                            {
                                string mySid = (authUser.student_id ?? "").Trim();
                                query = string.IsNullOrEmpty(mySid)
                                    ? Enumerable.Empty<AllocationRecord>()
                                    : query.Where(a => string.Equals(a.student_id, mySid, StringComparison.OrdinalIgnoreCase));
                            }
                            int sid;
                            if (!string.IsNullOrEmpty(sidStr) && int.TryParse(sidStr, out sid))
                            {
                                query = query.Where(a => a.schedule_id == sid);
                            }
                            var list = query.OrderBy(a => a.room_number).ThenBy(a => a.row_num).ThenBy(a => a.col_num).ToList();
                            SendJson(resp, 200, new { allocations = list });
                        }
                        else if (path == "/api/allocations/csv")
                        {
                            string sidStr;
                            req.Query.TryGetValue("schedule_id", out sidStr);
                            int sid;
                            if (string.IsNullOrEmpty(sidStr) || !int.TryParse(sidStr, out sid))
                            {
                                SendJson(resp, 400, new { error = "schedule_id query parameter is required." });
                                return;
                            }
                            IEnumerable<AllocationRecord> query = Store.allocations.Where(a => a.schedule_id == sid);
                            if (authUser.role == "student")
                            {
                                string mySid = (authUser.student_id ?? "").Trim();
                                query = string.IsNullOrEmpty(mySid)
                                    ? Enumerable.Empty<AllocationRecord>()
                                    : query.Where(a => string.Equals(a.student_id, mySid, StringComparison.OrdinalIgnoreCase));
                            }
                            var rows = query.OrderBy(a => a.room_number).ThenBy(a => a.row_num).ThenBy(a => a.col_num).ToList();
                            var sb = new StringBuilder();
                            sb.AppendLine("Room Number,Seat,Row,Column,Student ID,Student Name,Branch");
                            foreach (var r in rows)
                            {
                                sb.AppendLine(string.Format("{0},{1},{2},{3},{4},{5},{6}",
                                    CsvEscape(r.room_number), CsvEscape(r.seat_label), r.row_num, r.col_num,
                                    CsvEscape(r.student_id), CsvEscape(r.student_name), CsvEscape(r.branch)));
                            }
                            byte[] csvBytes = Encoding.UTF8.GetBytes(sb.ToString());
                            WriteHttpResponse(resp, 200, "text/csv; charset=utf-8", csvBytes,
                                string.Format("Content-Disposition: attachment; filename=\"examflow_seating_plan_{0}.csv\"\r\n", sid));
                        }
                        else if (path == "/api/conflicts")
                        {
                            if (authUser.role == "student") { SendJson(resp, 200, new { conflicts = new List<object>() }); }
                            else { SendJson(resp, 200, new { conflicts = AnalyzeConflicts() }); }
                        }
                        else if (path == "/api/notifications")
                        {
                            if (authUser.role == "student") { SendJson(resp, 200, new { notifications = new List<object>() }); }
                            else
                            {
                                var list = Store.notifications.OrderByDescending(n => n.id).Take(50).ToList();
                                SendJson(resp, 200, new { notifications = list });
                            }
                        }
                        else if (path == "/api/users")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Permission denied." }); return; }
                            SendJson(resp, 200, new { users = Store.users.Select(SanitizeUser).ToList() });
                        }
                        else if (path == "/api/backup")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Permission denied." }); return; }
                            SendJson(resp, 200, new
                            {
                                exported_at = DateTime.UtcNow.ToString("o"),
                                app = "ExamFlow",
                                students = Store.students,
                                halls = Store.halls,
                                schedules = Store.schedules,
                                allocations = Store.allocations
                            });
                        }
                        else
                        {
                            SendJson(resp, 404, new { error = "Endpoint not found" });
                        }
                    }
                    else if (method == "POST")
                    {
                        var body = ReadJsonBody(req);
                        if (path == "/api/students")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            string sid = GetString(body, "id", "").Trim();
                            string name = GetString(body, "name", "").Trim();
                            string branch = GetString(body, "branch", "").Trim().ToUpperInvariant();
                            if (string.IsNullOrEmpty(sid) || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(branch))
                            {
                                SendJson(resp, 400, new { error = "Fields 'id', 'name', and 'branch' are required." });
                                return;
                            }
                            var existing = Store.students.FirstOrDefault(s => s.id == sid);
                            if (existing != null)
                            {
                                existing.name = name;
                                existing.branch = branch;
                            }
                            else
                            {
                                Store.students.Add(new StudentRecord { id = sid, name = name, branch = branch });
                            }
                            AddNotification("success", existing != null ? "Student Updated" : "Student Added", string.Format("{0} — {1} ({2})", sid, name, branch), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 201, new { student = new { id = sid, name = name, branch = branch }, updated = existing != null });
                        }
                        else if (path == "/api/students/bulk")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            object rawList;
                            if (!body.TryGetValue("students", out rawList) || !(rawList is System.Collections.IEnumerable))
                            {
                                SendJson(resp, 400, new { error = "Provide a non-empty 'students' list." });
                                return;
                            }
                            int count = 0;
                            foreach (var itemObj in (System.Collections.IEnumerable)rawList)
                            {
                                var item = itemObj as Dictionary<string, object>;
                                if (item == null) continue;
                                string sid = GetString(item, "id", "").Trim();
                                string name = GetString(item, "name", "").Trim();
                                string branch = GetString(item, "branch", "").Trim().ToUpperInvariant();
                                if (string.IsNullOrEmpty(sid) || string.IsNullOrEmpty(name) || string.IsNullOrEmpty(branch)) continue;
                                var existing = Store.students.FirstOrDefault(s => s.id == sid);
                                if (existing != null) { existing.name = name; existing.branch = branch; }
                                else { Store.students.Add(new StudentRecord { id = sid, name = name, branch = branch }); }
                                count++;
                            }
                            AddNotification("success", "CSV Import Complete", string.Format("Imported/updated {0} student records.", count), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 201, new { inserted = count });
                        }
                        else if (path == "/api/halls")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            string room = GetString(body, "room_number", "").Trim();
                            int rows = GetInt(body, "rows", 0);
                            int cols = GetInt(body, "columns", 0);
                            string status = GetString(body, "status", "available").Trim().ToLowerInvariant();
                            if (status != "available" && status != "maintenance") status = "available";
                            string roomType = GetString(body, "room_type", "Exam Hall").Trim();
                            if (string.IsNullOrEmpty(roomType)) roomType = "Exam Hall";
                            if (string.IsNullOrEmpty(room) || rows <= 0 || cols <= 0)
                            {
                                SendJson(resp, 400, new { error = "Provide 'room_number' and positive 'rows'/'columns'." });
                                return;
                            }
                            if (Store.halls.Any(h => string.Equals(h.room_number, room, StringComparison.OrdinalIgnoreCase)))
                            {
                                SendJson(resp, 409, new { error = string.Format("Hall '{0}' already exists.", room) });
                                return;
                            }
                            var hall = new HallRecord
                            {
                                id = Store.nextHallId++,
                                room_number = room,
                                rows = rows,
                                columns = cols,
                                total_capacity = rows * cols,
                                status = status,
                                room_type = roomType
                            };
                            Store.halls.Add(hall);
                            AddNotification("success", "Exam Venue Added", string.Format("{0} ({1}, {2}x{3} = {4} seats)", room, roomType, rows, cols, hall.total_capacity), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 201, new { hall = hall });
                        }
                        else if (path == "/api/schedules")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            string examDate = GetString(body, "exam_date", "").Trim();
                            string examTime = GetString(body, "exam_time", "").Trim();
                            string subject = GetString(body, "subject", "").Trim();
                            string branch = GetString(body, "branch", "All Branches").Trim();
                            if (string.IsNullOrEmpty(branch)) branch = "All Branches";
                            string examType = GetString(body, "exam_type", "Theory").Trim();
                            if (examType != "Theory" && examType != "Lab" && examType != "Viva" && examType != "Competitive") examType = "Theory";
                            if (string.IsNullOrEmpty(examDate) || string.IsNullOrEmpty(examTime) || string.IsNullOrEmpty(subject))
                            {
                                SendJson(resp, 400, new { error = "Fields 'exam_date', 'exam_time', and 'subject' are required." });
                                return;
                            }
                            var sc = new ScheduleRecord
                            {
                                id = Store.nextScheduleId++,
                                exam_date = examDate,
                                exam_time = examTime,
                                subject = subject,
                                branch = branch,
                                exam_type = examType
                            };
                            Store.schedules.Add(sc);
                            AddNotification("success", "Exam Scheduled", string.Format("[{0}] {1} ({2}) on {3} at {4}", examType, subject, branch, examDate, examTime), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 201, new { schedule = sc });
                        }
                        else if (path == "/api/seed")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            string[] branches = { "CSE", "ECE", "ME", "CIVIL" };
                            string[] names = {
                                "Aarav Sharma", "Diya Patel", "Rohan Verma", "Ananya Nair",
                                "Kabir Singh", "Meera Iyer", "Vikram Rao", "Sneha Reddy",
                                "Aditya Joshi", "Pooja Kulkarni", "Arjun Mehta", "Neha Gupta",
                                "Siddharth Das", "Kavya Menon", "Nikhil Tiwari", "Riya Kapoor",
                                "Pranav Bansal", "Ishita Roy", "Karan Malhotra", "Tanvi Deshmukh"
                            };
                            for (int i = 0; i < 100; i++)
                            {
                                string br = branches[i % 4];
                                string sid = string.Format("2026{0}{1:000}", br, i + 1);
                                string sname = i < names.Length ? names[i] : string.Format("Student {0:000}", i + 1);
                                var ex = Store.students.FirstOrDefault(s => s.id == sid);
                                if (ex != null) { ex.name = sname; ex.branch = br; }
                                else Store.students.Add(new StudentRecord { id = sid, name = sname, branch = br });
                            }
                            for (int h = 1; h <= 5; h++)
                            {
                                string rn = string.Format("Hall-{0}", 100 + h);
                                if (!Store.halls.Any(x => x.room_number == rn))
                                {
                                    Store.halls.Add(new HallRecord { id = Store.nextHallId++, room_number = rn, rows = 4, columns = 5, total_capacity = 20, status = "available", room_type = "Exam Hall" });
                                }
                            }
                            if (!Store.halls.Any(x => x.room_number == "Lab-201"))
                            {
                                Store.halls.Add(new HallRecord { id = Store.nextHallId++, room_number = "Lab-201", rows = 5, columns = 6, total_capacity = 30, status = "available", room_type = "Lab" });
                            }
                            if (!Store.halls.Any(x => x.room_number == "CBT-Center-202"))
                            {
                                Store.halls.Add(new HallRecord { id = Store.nextHallId++, room_number = "CBT-Center-202", rows = 5, columns = 6, total_capacity = 30, status = "available", room_type = "CBT Center" });
                            }
                            if (!Store.halls.Any(x => x.room_number == "Viva-301"))
                            {
                                Store.halls.Add(new HallRecord { id = Store.nextHallId++, room_number = "Viva-301", rows = 2, columns = 5, total_capacity = 10, status = "available", room_type = "Viva Room" });
                            }
                            if (Store.schedules.Count == 0)
                            {
                                Store.schedules.Add(new ScheduleRecord
                                {
                                    id = Store.nextScheduleId++,
                                    exam_date = "2026-12-20",
                                    exam_time = "09:30 AM",
                                    subject = "Engineering Mathematics",
                                    branch = "All Branches",
                                    exam_type = "Theory"
                                });
                                Store.schedules.Add(new ScheduleRecord
                                {
                                    id = Store.nextScheduleId++,
                                    exam_date = "2026-12-22",
                                    exam_time = "02:00 PM",
                                    subject = "Data Structures Lab",
                                    branch = "CSE",
                                    exam_type = "Lab"
                                });
                                Store.schedules.Add(new ScheduleRecord
                                {
                                    id = Store.nextScheduleId++,
                                    exam_date = "2026-12-24",
                                    exam_time = "10:00 AM",
                                    subject = "Major Project Viva",
                                    branch = "ECE",
                                    exam_type = "Viva"
                                });
                                Store.schedules.Add(new ScheduleRecord
                                {
                                    id = Store.nextScheduleId++,
                                    exam_date = "2026-12-27",
                                    exam_time = "09:00 AM",
                                    subject = "National Competitive Aptitude Test (GATE / JEE)",
                                    branch = "All Branches",
                                    exam_type = "Competitive"
                                });
                            }
                            AddNotification("info", "Demo Dataset Loaded", "100 candidates, 8 exam venues (170 seats), and Theory/Lab/Viva/Competitive schedules loaded.", authUser.full_name);
                            SaveDb();
                            SendJson(resp, 200, new { message = "Loaded 100 candidates, 8 venues (170 seats), and Theory/Lab/Viva/Competitive schedules." });
                        }
                        else if (path == "/api/allocate")
                        {
                            if (authUser.role != "admin" && authUser.role != "staff")
                            {
                                SendJson(resp, 403, new { error = "Admin or Staff role required." });
                                return;
                            }
                            int scheduleId = GetInt(body, "schedule_id", 0);
                            bool antiCheating = GetBool(body, "anti_cheating", true);
                            bool avoidDiagonal = GetBool(body, "avoid_diagonal", false);
                            var sc = Store.schedules.FirstOrDefault(s => s.id == scheduleId);
                            if (sc == null)
                            {
                                SendJson(resp, 404, new { error = "Schedule not found." });
                                return;
                            }

                            var eligible = FilterStudentsByBranch(Store.students, sc.branch);
                            var selectedHalls = Store.halls;
                            object rawHallIds;
                            if (body.TryGetValue("hall_ids", out rawHallIds) && rawHallIds is System.Collections.IEnumerable)
                            {
                                var allowedIds = new HashSet<int>();
                                foreach (var hidObj in (System.Collections.IEnumerable)rawHallIds)
                                {
                                    int hid;
                                    if (int.TryParse(Convert.ToString(hidObj), out hid)) allowedIds.Add(hid);
                                }
                                if (allowedIds.Count > 0)
                                {
                                    selectedHalls = Store.halls.Where(h => allowedIds.Contains(h.id)).ToList();
                                }
                            }

                            var result = AllocateSeats(eligible, selectedHalls, antiCheating, avoidDiagonal);
                            var allocs = (List<AllocationRecord>)result["allocations"];
                            var warnings = (List<string>)result["warnings"];

                            // Check hall double-booking for same date + time
                            var slotSchedules = Store.schedules.Where(x => x.id != scheduleId && x.exam_date == sc.exam_date && x.exam_time == sc.exam_time).ToList();
                            var selectedRoomSet = new HashSet<string>(selectedHalls.Select(h => h.room_number));
                            var doubleBooked = new List<string>();
                            foreach (var other in slotSchedules)
                            {
                                var otherRooms = Store.allocations.Where(a => a.schedule_id == other.id).Select(a => a.room_number).Distinct();
                                foreach (var r in otherRooms)
                                {
                                    if (selectedRoomSet.Contains(r))
                                    {
                                        doubleBooked.Add(string.Format("{0} (used by {1})", r, other.subject));
                                    }
                                }
                            }
                            if (doubleBooked.Count > 0)
                            {
                                warnings.Add("Hall conflict at same date/time: " + string.Join(", ", doubleBooked));
                            }

                            Store.allocations.RemoveAll(a => a.schedule_id == scheduleId);
                            foreach (var a in allocs)
                            {
                                a.id = Store.nextAllocationId++;
                                a.schedule_id = scheduleId;
                                Store.allocations.Add(a);
                            }

                            AddNotification(
                                warnings.Count > 0 ? "warning" : "success",
                                "Seating Plan Generated",
                                string.Format("{0}: seated {1}/{2} students.", sc.subject, allocs.Count, eligible.Count),
                                authUser.full_name
                            );
                            SaveDb();
                            SendJson(resp, 200, result);
                        }
                        else if (path == "/api/restore")
                        {
                            if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                            string raw = Json.Serialize(body);
                            var restored = Json.Deserialize<DatabaseStore>(raw);
                            Store.students = restored.students ?? new List<StudentRecord>();
                            Store.halls = restored.halls ?? new List<HallRecord>();
                            Store.schedules = restored.schedules ?? new List<ScheduleRecord>();
                            Store.allocations = restored.allocations ?? new List<AllocationRecord>();
                            Store.nextHallId = Store.halls.Any() ? Store.halls.Max(h => h.id) + 1 : 1;
                            Store.nextScheduleId = Store.schedules.Any() ? Store.schedules.Max(s => s.id) + 1 : 1;
                            Store.nextAllocationId = Store.allocations.Any() ? Store.allocations.Max(a => a.id) + 1 : 1;
                            AddNotification("info", "Database Backup Restored", string.Format("Restored {0} students, {1} halls, {2} schedules.", Store.students.Count, Store.halls.Count, Store.schedules.Count), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 200, new { restored = true });
                        }
                        else
                        {
                            SendJson(resp, 404, new { error = "Endpoint not found" });
                        }
                    }
                    else if (method == "PUT")
                    {
                        if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                        var body = ReadJsonBody(req);
                        string[] parts = path.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);

                        if (parts.Length == 3 && parts[0] == "api" && parts[1] == "students")
                        {
                            string sid = Uri.UnescapeDataString(parts[2]);
                            var st = Store.students.FirstOrDefault(s => s.id == sid);
                            if (st == null) { SendJson(resp, 404, new { error = "Student not found." }); return; }
                            st.name = GetString(body, "name", st.name).Trim();
                            st.branch = GetString(body, "branch", st.branch).Trim().ToUpperInvariant();
                            SaveDb();
                            SendJson(resp, 200, new { student = st });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "halls")
                        {
                            int hid = int.Parse(parts[2]);
                            var hall = Store.halls.FirstOrDefault(h => h.id == hid);
                            if (hall == null) { SendJson(resp, 404, new { error = "Hall not found." }); return; }
                            hall.room_number = GetString(body, "room_number", hall.room_number).Trim();
                            hall.rows = GetInt(body, "rows", hall.rows);
                            hall.columns = GetInt(body, "columns", hall.columns);
                            hall.total_capacity = hall.rows * hall.columns;
                            string st = GetString(body, "status", hall.status).Trim().ToLowerInvariant();
                            if (st == "available" || st == "maintenance") hall.status = st;
                            string rt = GetString(body, "room_type", hall.room_type ?? "Exam Hall").Trim();
                            if (!string.IsNullOrEmpty(rt)) hall.room_type = rt;
                            SaveDb();
                            SendJson(resp, 200, new { hall = hall });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "schedules")
                        {
                            int scId = int.Parse(parts[2]);
                            var sc = Store.schedules.FirstOrDefault(s => s.id == scId);
                            if (sc == null) { SendJson(resp, 404, new { error = "Schedule not found." }); return; }
                            sc.exam_date = GetString(body, "exam_date", sc.exam_date).Trim();
                            sc.exam_time = GetString(body, "exam_time", sc.exam_time).Trim();
                            sc.subject = GetString(body, "subject", sc.subject).Trim();
                            sc.branch = GetString(body, "branch", sc.branch).Trim();
                            string et = GetString(body, "exam_type", sc.exam_type ?? "Theory").Trim();
                            if (et == "Theory" || et == "Lab" || et == "Viva" || et == "Competitive") sc.exam_type = et;
                            SaveDb();
                            SendJson(resp, 200, new { schedule = sc });
                        }
                        else if (parts.Length == 4 && parts[0] == "api" && parts[1] == "users" && parts[3] == "role")
                        {
                            int uid = int.Parse(parts[2]);
                            var target = Store.users.FirstOrDefault(u => u.id == uid);
                            if (target == null) { SendJson(resp, 404, new { error = "User not found." }); return; }
                            string role = GetString(body, "role", "").Trim().ToLowerInvariant();
                            if (role != "admin" && role != "staff" && role != "student")
                            {
                                SendJson(resp, 400, new { error = "Role must be admin, staff, or student." });
                                return;
                            }
                            target.role = role;
                            AddNotification("info", "User Role Updated", string.Format("{0} role changed to {1}.", target.email, role), authUser.full_name);
                            SaveDb();
                            SendJson(resp, 200, new { updated = true });
                        }
                        else
                        {
                            SendJson(resp, 404, new { error = "Endpoint not found" });
                        }
                    }
                    else if (method == "DELETE")
                    {
                        if (authUser.role != "admin") { SendJson(resp, 403, new { error = "Admin role required." }); return; }
                        string[] parts = path.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);

                        if (parts.Length == 2 && parts[0] == "api" && parts[1] == "students")
                        {
                            Store.students.Clear();
                            Store.allocations.Clear();
                            AddNotification("warning", "All Students Cleared", "Student directory was cleared.", authUser.full_name);
                            SaveDb();
                            SendJson(resp, 200, new { deleted = "all" });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "students")
                        {
                            string sid = Uri.UnescapeDataString(parts[2]);
                            Store.students.RemoveAll(s => s.id == sid);
                            Store.allocations.RemoveAll(a => a.student_id == sid);
                            SaveDb();
                            SendJson(resp, 200, new { deleted = sid });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "halls")
                        {
                            int hid = int.Parse(parts[2]);
                            Store.halls.RemoveAll(h => h.id == hid);
                            Store.allocations.RemoveAll(a => a.hall_id == hid);
                            SaveDb();
                            SendJson(resp, 200, new { deleted = hid });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "schedules")
                        {
                            int scId = int.Parse(parts[2]);
                            Store.schedules.RemoveAll(s => s.id == scId);
                            Store.allocations.RemoveAll(a => a.schedule_id == scId);
                            SaveDb();
                            SendJson(resp, 200, new { deleted = scId });
                        }
                        else if (parts.Length == 2 && parts[0] == "api" && parts[1] == "notifications")
                        {
                            Store.notifications.Clear();
                            SaveDb();
                            SendJson(resp, 200, new { cleared = true });
                        }
                        else if (parts.Length == 3 && parts[0] == "api" && parts[1] == "users")
                        {
                            int uid = int.Parse(parts[2]);
                            if (uid == authUser.id) { SendJson(resp, 400, new { error = "Cannot delete your own active account." }); return; }
                            Store.users.RemoveAll(u => u.id == uid);
                            Store.sessions.RemoveAll(s => s.user_id == uid);
                            SaveDb();
                            SendJson(resp, 200, new { deleted = uid });
                        }
                        else
                        {
                            SendJson(resp, 404, new { error = "Endpoint not found" });
                        }
                    }
                    else
                    {
                        SendJson(resp, 405, new { error = "Method not allowed" });
                    }
                }
            }
            catch (Exception ex)
            {
                try { SendJson(resp, 500, new { error = ex.Message }); } catch { }
            }
        }
    }
}
