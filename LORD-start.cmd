@echo off
rem Start LORD (non-production normal use) and open the browser. If already running, only opens the page.
rem On a startup error the window stays open so the message can be read.
cd /d "%~dp0"
start "LORD" /min cmd /c "node g6a\start-normal-operation.mjs || pause"
