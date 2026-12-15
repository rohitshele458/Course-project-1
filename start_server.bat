@echo off
cd /d "%~dp0"
echo Starting ExamFlow - Exam Hall Allocator Server on http://127.0.0.1:5000 ...
if exist "backend\ExamFlowServer.exe" (
    backend\ExamFlowServer.exe 5000
) else (
    python backend\server.py
)
pause
