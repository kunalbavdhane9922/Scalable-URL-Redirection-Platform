@echo off
setlocal enabledelayedexpansion

cd /d "%~dp0"

echo ============================================
echo   Shortly - Docker Compose Launcher
echo ============================================
echo.

:: Check for .env
if not exist ".env" (
    if exist ".env.production.example" (
        echo [INFO] .env not found. Copying .env.production.example to .env...
        copy ".env.production.example" ".env" >nul
        echo [WARN] Please review .env and set your secrets before running in production.
        echo.
    ) else (
        echo [ERROR] .env file is missing.
        pause
        exit /b 1
    )
)

:: Check if Docker CLI is available
where docker >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Docker CLI not found. Please install Docker Desktop first.
    pause
    exit /b 1
)

:: Check if Docker daemon is running; try starting Docker Desktop if not
docker info >nul 2>&1
if errorlevel 1 (
    set "DOCKER_DESKTOP=C:\Program Files\Docker\Docker\Docker Desktop.exe"
    if exist "!DOCKER_DESKTOP!" (
        echo [INFO] Docker daemon is not running. Starting Docker Desktop...
        start "" "!DOCKER_DESKTOP!"
        echo [INFO] Waiting for Docker daemon to become ready...
        set /a TRIES=0
        :wait_docker
        timeout /t 3 /nobreak >nul
        docker info >nul 2>&1
        if not errorlevel 1 goto docker_ready
        set /a TRIES+=1
        if !TRIES! GEQ 30 (
            echo [ERROR] Timed out waiting for Docker Desktop to start.
            echo        Please wait until Docker Desktop is ready and run this script again.
            pause
            exit /b 1
        )
        goto wait_docker
    ) else (
        echo [ERROR] Docker daemon is not running and Docker Desktop was not found at:
        echo        !DOCKER_DESKTOP!
        echo        Please start Docker manually and try again.
        pause
        exit /b 1
    )
)

:docker_ready
:: Stop any already-running Compose containers (and any stray local Node processes on 3000/5173)
echo [INFO] Stopping any already-running Shortly services...
docker compose down --remove-orphans >nul 2>&1
taskkill /FI "WINDOWTITLE eq Shortly - *" /T /F >nul 2>&1

echo [INFO] Building and starting services with Docker Compose...
echo.

docker compose up -d --build
if errorlevel 1 (
    echo.
    echo [WARN] Standard build failed. Retrying with legacy builder ^(DOCKER_BUILDKIT=0^)...
    set DOCKER_BUILDKIT=0
    set COMPOSE_BAKE=false
    docker compose build
    if errorlevel 1 (
        echo [ERROR] Docker Compose build failed.
        pause
        exit /b 1
    )
    docker compose up -d
    if errorlevel 1 (
        echo [ERROR] Docker Compose failed to start services.
        pause
        exit /b 1
    )
)

echo.
echo [INFO] Current service status:
docker compose ps

echo.
echo ============================================
echo   Application is running at:
echo     Landing page : http://localhost:8080
echo     Dashboard    : http://localhost:8080/dashboard
echo     Health check : http://localhost:8080/health
echo ============================================
echo.
pause
