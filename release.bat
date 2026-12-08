@echo off
REM ===========================================================================
REM  Stockfolio (ACCUBOOK) - release
REM  bump -> verify (tests) -> local Electron build -> commit + tag + push
REM  CI publishes the installers from the tag (v<version>).
REM
REM  Usage:  release.bat [--yes] [--build-only] [--check]
REM ===========================================================================
setlocal EnableExtensions
pushd "%~dp0" >nul
title Stockfolio (ACCUBOOK) - release
set "NAME=Stockfolio (ACCUBOOK)"
set "BRANCH=master"
set "YES=0"
set "BUILDONLY=0"
set "PUBLISH=1"
set "CHECK=0"
if "%~1"=="" goto :args_done
:args
if /i "%~1"=="--yes"        set "YES=1"
if /i "%~1"=="-y"           set "YES=1"
if /i "%~1"=="--build-only" set "BUILDONLY=1"
if /i "%~1"=="--no-publish" set "PUBLISH=0"
if /i "%~1"=="--check"      set "CHECK=1"
if /i "%~1"=="--help"       goto :help
shift
if not "%~1"=="" goto :args
:args_done

for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version" 2^>nul`) do set "VER=%%v"
if not defined VER set "VER=(unknown)"

echo ===============================================================
echo   %NAME%  -  release
echo ===============================================================
echo   version: %VER%
echo   branch : %BRANCH%   public repo - the tag drives the CI build
echo.

where node >nul 2>nul || goto :no_node
where git  >nul 2>nul || goto :no_git
if "%PUBLISH%"=="1" (
  where gh >nul 2>nul || goto :no_gh
  gh auth status >nul 2>nul || goto :no_gh_auth
)
node -e "const s=require('./package.json').scripts||{};const need=['test','build','build:electron'];const miss=need.filter(k=>!s[k]);if(miss.length){console.error('missing npm scripts: '+miss.join(', '));process.exit(1)}"
if errorlevel 1 goto :fail

if "%CHECK%"=="1" (
  echo [check] scripts present: test, build, build:electron
  echo [check] outputs: release\*.exe from a local build; CI artifacts come from tag v^<version^>
  echo [check] nothing was built, committed or pushed.
  goto :built
)

if "%BUILDONLY%"=="1" goto :no_bump
call npm version patch --no-git-tag-version >nul
for /f "usebackq delims=" %%v in (`node -p "require('./package.json').version"`) do set "VER=%%v"
echo      bumped to %VER%
:no_bump

echo.
echo [1/3] verify (full test suite)
call npm test
if errorlevel 1 goto :fail

echo.
echo [2/3] Electron build (release\)
REM Empty the artifact folder first: the release must carry this build only.
if exist "release\*.exe" del /q "release\*.exe"
if exist "release\*.blockmap" del /q "release\*.blockmap"
if exist "release\latest.yml" del /q "release\latest.yml"
call npm run build:electron
if errorlevel 1 goto :fail

if "%BUILDONLY%"=="1" goto :built

echo.
echo [3/3] commit + tag + push
git rev-parse --is-inside-work-tree >nul 2>nul || goto :no_repo
git status --short
git status --porcelain | findstr /I /C:"/data/" /C:"ud-" /C:"opera-profile" /C:".env" >nul 2>nul
if not errorlevel 1 goto :secret_guard
if "%YES%"=="1" goto :do_push
echo.
set /p OK="Commit, tag v%VER% and push to origin %BRANCH%? [y/N] "
if /i not "%OK%"=="y" goto :built
:do_push
git add -A
git commit -m "chore(release): %VER%"
if errorlevel 1 echo      (nothing to commit - tagging the current tree)
git tag -a "v%VER%" -m "Stockfolio %VER%"
if errorlevel 1 echo      (tag v%VER% already exists - pushing without a new one)
git push origin %BRANCH%
if errorlevel 1 goto :fail
git push origin "v%VER%"
if errorlevel 1 echo [!] Tag push failed (CI will not build this release yet).

REM ---- GitHub release (build artifacts) -------------------------------------
if "%PUBLISH%"=="0" (
  echo     skipped GitHub release. Run:  gh release create v%VER% --target %BRANCH% --generate-notes
  goto :built
)
echo.
echo     GitHub release v%VER% - uploading build artifacts
gh release view "v%VER%" >nul 2>nul || gh release create "v%VER%" --target %BRANCH% --title "%NAME% %VER%" --generate-notes
if errorlevel 1 goto :fail
for %%f in (release\*.exe) do (
  echo        uploading %%~nxf
  gh release upload "v%VER%" "%%f" --clobber
  if errorlevel 1 goto :fail
)
if exist "release\latest.yml" (
  echo        uploading latest.yml
  gh release upload "v%VER%" "release\latest.yml" --clobber
  if errorlevel 1 goto :fail
)
echo      release: https://github.com/Richardnajem/ACCUBOOK/releases/tag/v%VER%

:built
echo.
echo ===============================================================
echo   DONE - %NAME% %VER%
if "%BUILDONLY%"=="1" echo   (build only: nothing was committed or pushed)
echo ===============================================================
popd >nul
if "%CHECK%"=="1" exit /b 0
if "%YES%"=="1" exit /b 0
pause
exit /b 0

:help
echo Usage: release.bat [--yes] [--build-only] [--check]
popd >nul
exit /b 0
:no_node
echo [x] Node.js is not on PATH.
goto :fail
:no_git
echo [x] git is not on PATH.
goto :fail
:no_repo
echo [x] This folder is not a git repository - cannot push.
goto :fail
:secret_guard
echo [x] Refusing to commit: client data, a browser profile or an .env is staged.
goto :fail
:no_gh
echo [x] gh (GitHub CLI) is not on PATH - install it, or run with --no-publish.
goto :fail
:no_gh_auth
echo [x] gh is not signed in - run:  gh auth login   (or run with --no-publish)
goto :fail
:fail
echo.
echo [x] RELEASE STOPPED. Fix the error above and re-run.
popd >nul
if "%YES%"=="1" exit /b 1
pause
exit /b 1
