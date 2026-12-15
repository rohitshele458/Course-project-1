"""Core seat allocation and conflict checking algorithms for ExamFlow.

Assigns students to rooms and seats while preventing students from the same
branch/class from sitting next to each other (left/right/front/back, and
optionally diagonal) whenever branch counts allow it. Can also be run
directly from the CLI as a standalone demo.
"""

from collections import defaultdict, deque


def _seat_label(row_num, col_num):
    """Format a 1-based row and column into a readable seat label."""
    return f"R{row_num}-C{col_num}"


def filter_students_by_branch(students, schedule_branch):
    """Return students matching the schedule's branch ('All Branches' or comma-separated)."""
    if not schedule_branch:
        return list(students)
    raw = str(schedule_branch).strip()
    if not raw or raw.lower() in ("all", "all branches", "all branch"):
        return list(students)
    allowed = {b.strip().upper() for b in raw.split(",") if b.strip()}
    if not allowed or "ALL" in allowed or "ALL BRANCHES" in allowed:
        return list(students)
    return [s for s in students if str(s.get("branch", "")).strip().upper() in allowed]


def allocate_seats(students, halls, anti_cheating=True, avoid_diagonal=False):
    """Assign students into halls and return allocation result dictionary."""
    usable_halls = [h for h in halls if str(h.get("status", "available")).lower() != "maintenance"]
    total_capacity = sum(int(h["rows"]) * int(h["columns"]) for h in usable_halls)

    if not students:
        return {
            "allocations": [],
            "unassigned": [],
            "warnings": ["No eligible students found for this exam branch."],
            "stats": {
                "total_students": 0,
                "total_capacity": total_capacity,
                "assigned": 0,
                "unassigned": 0,
                "adjacency_conflicts": 0,
                "halls_used": 0,
            },
        }

    if not usable_halls:
        return {
            "allocations": [],
            "unassigned": list(students),
            "warnings": ["No available exam halls selected or configured."],
            "stats": {
                "total_students": len(students),
                "total_capacity": 0,
                "assigned": 0,
                "unassigned": len(students),
                "adjacency_conflicts": 0,
                "halls_used": 0,
            },
        }

    sorted_halls = sorted(usable_halls, key=lambda h: str(h["room_number"]))

    branch_groups = defaultdict(list)
    for student in sorted(students, key=lambda s: (str(s["branch"]).upper(), str(s["id"]))):
        branch_groups[str(student["branch"]).strip().upper()].append(student)

    branch_queues = {
        branch: deque(group)
        for branch, group in sorted(branch_groups.items(), key=lambda item: -len(item[1]))
    }

    allocations = []
    warnings = []
    adjacency_conflicts = 0
    halls_used = set()

    for hall in sorted_halls:
        rows = int(hall["rows"])
        cols = int(hall["columns"])
        grid = [[None for _ in range(cols)] for _ in range(rows)]

        for r in range(rows):
            for c in range(cols):
                available_branches = [b for b, q in branch_queues.items() if q]
                if not available_branches:
                    break

                forbidden = set()
                if anti_cheating:
                    if c > 0 and grid[r][c - 1] is not None:
                        forbidden.add(grid[r][c - 1]["branch_key"])
                    if r > 0 and grid[r - 1][c] is not None:
                        forbidden.add(grid[r - 1][c]["branch_key"])
                    if avoid_diagonal and r > 0:
                        if c > 0 and grid[r - 1][c - 1] is not None:
                            forbidden.add(grid[r - 1][c - 1]["branch_key"])
                        if c + 1 < cols and grid[r - 1][c + 1] is not None:
                            forbidden.add(grid[r - 1][c + 1]["branch_key"])

                valid_branches = [b for b in available_branches if b not in forbidden]
                if valid_branches:
                    chosen_branch = max(valid_branches, key=lambda b: len(branch_queues[b]))
                else:
                    chosen_branch = max(available_branches, key=lambda b: len(branch_queues[b]))
                    if anti_cheating:
                        adjacency_conflicts += 1

                student = branch_queues[chosen_branch].popleft()
                grid[r][c] = {"branch_key": chosen_branch, "student": student}
                halls_used.add(hall["room_number"])

                allocations.append(
                    {
                        "student_id": student["id"],
                        "student_name": student["name"],
                        "branch": student["branch"],
                        "hall_id": hall["id"],
                        "room_number": hall["room_number"],
                        "rows": rows,
                        "columns": cols,
                        "row_num": r + 1,
                        "col_num": c + 1,
                        "seat_label": _seat_label(r + 1, c + 1),
                    }
                )

    unassigned = []
    for q in branch_queues.values():
        unassigned.extend(list(q))

    if unassigned:
        warnings.append(
            f"Insufficient capacity: {len(unassigned)} student(s) could not be seated "
            f"(Eligible students: {len(students)}, Available seats: {total_capacity})."
        )
    if adjacency_conflicts > 0:
        warnings.append(
            f"{adjacency_conflicts} seat(s) had unavoidable same-branch neighbors because one branch "
            f"had significantly more students than others."
        )

    return {
        "allocations": allocations,
        "unassigned": unassigned,
        "warnings": warnings,
        "stats": {
            "total_students": len(students),
            "total_capacity": total_capacity,
            "assigned": len(allocations),
            "unassigned": len(unassigned),
            "adjacency_conflicts": adjacency_conflicts,
            "halls_used": len(halls_used),
        },
    }


def analyze_conflicts(students, halls, schedules, allocations):
    """Run automatic conflict checks across schedules, halls, capacities, and allocations."""
    conflicts = []
    available_halls = [h for h in halls if str(h.get("status", "available")).lower() != "maintenance"]
    total_capacity = sum(int(h["rows"]) * int(h["columns"]) for h in available_halls)

    # 1. Check capacity per schedule
    for sc in schedules:
        eligible = filter_students_by_branch(students, sc.get("branch", "All Branches"))
        if len(eligible) > total_capacity:
            conflicts.append(
                {
                    "severity": "error",
                    "category": "Capacity Deficit",
                    "title": f"{sc['subject']} ({sc['exam_date']})",
                    "detail": f"{len(eligible)} eligible students exceed total available hall capacity ({total_capacity} seats).",
                }
            )

    # 2. Check overlapping schedule branches at same date & time
    by_slot = defaultdict(list)
    for sc in schedules:
        slot = f"{sc['exam_date']} {sc['exam_time']}".strip()
        by_slot[slot].append(sc)

    for slot, slot_schedules in by_slot.items():
        if len(slot_schedules) > 1:
            # Check if branches overlap
            for i in range(len(slot_schedules)):
                for j in range(i + 1, len(slot_schedules)):
                    s1 = slot_schedules[i]
                    s2 = slot_schedules[j]
                    e1 = {st["id"] for st in filter_students_by_branch(students, s1.get("branch"))}
                    e2 = {st["id"] for st in filter_students_by_branch(students, s2.get("branch"))}
                    overlap = e1 & e2
                    if overlap:
                        conflicts.append(
                            {
                                "severity": "error",
                                "category": "Student Timetable Clash",
                                "title": f"{slot}: {s1['subject']} vs {s2['subject']}",
                                "detail": f"{len(overlap)} student(s) are scheduled for two exams at the exact same date & time.",
                            }
                        )

    # 3. Check hall double-booking across schedules at the same date & time
    alloc_by_schedule = defaultdict(list)
    for a in allocations:
        alloc_by_schedule[a["schedule_id"]].append(a)

    schedule_map = {sc["id"]: sc for sc in schedules}
    for slot, slot_schedules in by_slot.items():
        if len(slot_schedules) > 1:
            hall_usage = defaultdict(list)
            for sc in slot_schedules:
                used_rooms = {a["room_number"] for a in alloc_by_schedule.get(sc["id"], [])}
                for room in used_rooms:
                    hall_usage[room].append(sc["subject"])
            for room, subjects in hall_usage.items():
                if len(subjects) > 1:
                    conflicts.append(
                        {
                            "severity": "error",
                            "category": "Hall Double-Booking",
                            "title": f"{room} at {slot}",
                            "detail": f"Hall {room} is allocated simultaneously to: {', '.join(subjects)}.",
                        }
                    )

    # 4. Check unassigned schedules or unallocated eligible students
    for sc in schedules:
        eligible = filter_students_by_branch(students, sc.get("branch", "All Branches"))
        sc_allocs = alloc_by_schedule.get(sc["id"], [])
        if eligible and not sc_allocs:
            conflicts.append(
                {
                    "severity": "warning",
                    "category": "Pending Allocation",
                    "title": f"{sc['subject']} ({sc['exam_date']})",
                    "detail": f"Seating plan has not been generated yet for {len(eligible)} eligible student(s).",
                }
            )
        elif eligible and len(sc_allocs) < len(eligible):
            conflicts.append(
                {
                    "severity": "warning",
                    "category": "Unassigned Students",
                    "title": f"{sc['subject']} ({sc['exam_date']})",
                    "detail": f"{len(eligible) - len(sc_allocs)} of {len(eligible)} eligible student(s) do not have seats.",
                }
            )

    return conflicts


def _cli_demo():
    """Run a 5-room, 100-student CLI demo for quick verification and presentations."""
    branches = ["CSE", "ECE", "ME", "CIVIL"]
    sample_students = [
        {"id": f"2026{branches[i % 4]}{i + 1:03d}", "name": f"Student {i + 1}", "branch": branches[i % 4]}
        for i in range(100)
    ]
    sample_halls = [
        {"id": idx + 1, "room_number": f"Hall-{101 + idx}", "rows": 4, "columns": 5, "total_capacity": 20, "status": "available"}
        for idx in range(5)
    ]

    result = allocate_seats(sample_students, sample_halls, anti_cheating=True)
    print("=== ExamFlow Exam Hall Allocator CLI Demo (5 Rooms, 100 Students) ===")
    print(f"Assigned: {result['stats']['assigned']} / {result['stats']['total_students']}")
    print(f"Adjacency conflicts: {result['stats']['adjacency_conflicts']}")
    for room in sorted({a["room_number"] for a in result["allocations"]}):
        room_seats = [a for a in result["allocations"] if a["room_number"] == room]
        print(f"\n[{room}] ({len(room_seats)} students)")
        for row in room_seats[:6]:
            print(f"  {row['seat_label']}: {row['student_id']} ({row['branch']})")
        if len(room_seats) > 6:
            print(f"  ... and {len(room_seats) - 6} more seats")


if __name__ == "__main__":
    _cli_demo()
