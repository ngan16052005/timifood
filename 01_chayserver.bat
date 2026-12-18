@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".env" if exist ".env.example" copy /y ".env.example" ".env" >nul
if not exist "node_modules" (
    echo [INFO] Chua co thu vien Node.js, dang chay npm install...
    call npm install
)
echo TiMiFood - Node.js + Express
echo Website: http://localhost:3500
echo Nhan Ctrl+C de dung server.
call npm start
pause
